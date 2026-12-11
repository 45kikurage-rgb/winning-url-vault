// Closed-campaign auto-cleanup (approved 2026-12-11).
//
// * Revenue finalization: a revenue month (JST, by received date) is
//   finalized at the end of the following month, i.e. once the current JST
//   month is at least two months past it. Finalized rows are never
//   rewritten by the revenue refresh (existing finalized_at guard), and
//   corrections after finalization do not change past months and are not
//   adjusted into the current month either; the frozen amount stands.
//   Unpriced rows finalize unpriced, as approved.
// * Data deletion: 60 days after a campaign closed, and only once every
//   revenue row of the campaign is finalized and no unexported active item
//   remains, the campaign's items and assignments are physically deleted
//   in small chunks from the scheduled handler. Revenue rows and product
//   rows stay (revenue rows are finalized; products anchor their foreign
//   key). No totals/product/revenue sync is enqueued for the deletion, so
//   the central ledger never receives reduced counts. Only a hash of each
//   deleted item's canonical value (plus its Coke ON code) is kept in
//   item_tombstones so duplicate detection keeps working.

export const DISPLAY_HIDE_DAYS = 40;
export const DATA_DELETE_DAYS = 60;
const DELETE_CHUNK_ITEMS = 500;
const DELETE_CAMPAIGNS_PER_RUN = 5;

// JST year/month for a timestamp, matching ledger.js jstPeriod.
function jstYearMonth(at = Date.now()) {
  const shifted = new Date(Number(at) + 9 * 60 * 60 * 1000);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1 };
}

function monthString(year, month) {
  return `${year}-${String(month).padStart(2, "0")}`;
}

// Last revenue month that must already be finalized at `at`: the month two
// months before the current JST month (its following month has ended).
export function revenueFinalizeCutoffMonth(at = Date.now()) {
  const { year, month } = jstYearMonth(at);
  const total = year * 12 + (month - 1) - 2;
  return monthString(Math.floor(total / 12), (total % 12) + 1);
}

export async function finalizeRevenueMonths(env, at = Date.now()) {
  const cutoff = revenueFinalizeCutoffMonth(at);
  const result = await env.DB.prepare(
    `UPDATE product_monthly_revenue SET finalized_at=?
     WHERE finalized_at IS NULL AND month<=?`
  ).bind(new Date(at).toISOString(), cutoff).run();
  return { cutoff, finalized: Number(result.meta?.changes || 0) };
}

export async function canonicalHash(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// Hashes of tombstoned canonical values among `values`, for intake
// duplicate detection after the original items were deleted.
export async function tombstonedCanonicals(env, values) {
  const found = new Set();
  if (!values.length) return found;
  const hashes = new Map();
  for (const value of values) hashes.set(await canonicalHash(value), value);
  const list = [...hashes.keys()];
  for (let start = 0; start < list.length; start += 50) {
    const chunk = list.slice(start, start + 50);
    const rows = await env.DB.prepare(
      `SELECT canonical_hash FROM item_tombstones
       WHERE canonical_hash IN (${chunk.map(() => "?").join(",")})`
    ).bind(...chunk).all();
    for (const row of rows.results || []) found.add(hashes.get(row.canonical_hash));
  }
  return found;
}

async function deletionBlocker(env, campaignId) {
  const unexported = await env.DB.prepare(
    `SELECT COUNT(*) count FROM item_campaign_assignments a
     JOIN items i ON i.id=a.item_id
     WHERE a.campaign_id=? AND a.exported_at IS NULL AND i.status='active'`
  ).bind(campaignId).first();
  if (Number(unexported?.count || 0) > 0) return "unexported_items";
  const unfinalized = await env.DB.prepare(
    `SELECT COUNT(*) count FROM product_monthly_revenue
     WHERE campaign_id=? AND finalized_at IS NULL`
  ).bind(campaignId).first();
  if (Number(unfinalized?.count || 0) > 0) return "revenue_not_finalized";
  const pendingBatch = await env.DB.prepare(
    `SELECT b.id FROM export_batches b
     JOIN ledger_products p ON p.product_id=b.product_id
     WHERE p.campaign_id=? AND b.status='pending' LIMIT 1`
  ).bind(campaignId).first();
  if (pendingBatch) return "export_batch_pending";
  return null;
}

async function deleteCampaignChunk(env, campaignId, atIso) {
  const rows = await env.DB.prepare(
    `SELECT i.id,i.canonical_value,i.cokeon_code
     FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
     WHERE a.campaign_id=? ORDER BY a.item_id LIMIT ?`
  ).bind(campaignId, DELETE_CHUNK_ITEMS).all();
  const items = rows.results || [];
  if (!items.length) return 0;
  const ids = items.map(item => item.id);
  const placeholders = ids.map(() => "?").join(",");
  const statements = [];
  for (const item of items) {
    statements.push(env.DB.prepare(
      `INSERT OR IGNORE INTO item_tombstones(canonical_hash,cokeon_code,deleted_at)
       VALUES (?,?,?)`
    ).bind(await canonicalHash(item.canonical_value), item.cokeon_code || null, atIso));
  }
  // Rows that reference items without ON DELETE CASCADE go first.
  for (const table of ["tiktok_video_links", "provisional_entries", "unresolved_items"]) {
    statements.push(env.DB.prepare(
      `DELETE FROM ${table} WHERE item_id IN (${placeholders})`
    ).bind(...ids));
  }
  // Re-check the closed state inside the write: if a correction reopened
  // the campaign after candidate selection, assignments stay, and the item
  // delete below then finds them still assigned and removes nothing.
  statements.push(env.DB.prepare(
    `DELETE FROM item_campaign_assignments
     WHERE campaign_id=? AND item_id IN (${placeholders})
       AND EXISTS(SELECT 1 FROM vault_campaigns c
         WHERE c.campaign_id=? AND c.status='closed' AND c.data_deleted_at IS NULL)`
  ).bind(campaignId, ...ids, campaignId));
  statements.push(env.DB.prepare(
    `DELETE FROM items WHERE id IN (${placeholders})
       AND NOT EXISTS(SELECT 1 FROM item_campaign_assignments a WHERE a.item_id=items.id)`
  ).bind(...ids));
  const results = await env.DB.batch(statements);
  return Number(results[results.length - 1]?.meta?.changes || 0);
}

export async function deleteClosedCampaignData(env, at = Date.now()) {
  const atIso = new Date(at).toISOString();
  const candidates = await env.DB.prepare(
    `SELECT campaign_id FROM vault_campaigns
     WHERE status='closed' AND closed_at IS NOT NULL
       AND datetime(closed_at)<=datetime(?,'-${DATA_DELETE_DAYS} days')
       AND data_deleted_at IS NULL
     ORDER BY closed_at,campaign_id LIMIT ?`
  ).bind(atIso, DELETE_CAMPAIGNS_PER_RUN).all();
  const summary = { candidates: 0, deleted_items: 0, completed: [], skipped: [] };
  for (const row of candidates.results || []) {
    summary.candidates += 1;
    const campaignId = row.campaign_id;
    const blocker = await deletionBlocker(env, campaignId);
    if (blocker) { summary.skipped.push({ campaign_id: campaignId, reason: blocker }); continue; }
    summary.deleted_items += await deleteCampaignChunk(env, campaignId, atIso);
    const remaining = await env.DB.prepare(
      "SELECT COUNT(*) count FROM item_campaign_assignments WHERE campaign_id=?"
    ).bind(campaignId).first();
    if (Number(remaining?.count || 0) === 0) {
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE vault_campaigns SET data_deleted_at=?
           WHERE campaign_id=? AND status='closed' AND data_deleted_at IS NULL`
        ).bind(atIso, campaignId),
        // Products stay as the revenue rows' anchor, archived so they are
        // never reused. No sync is enqueued: the central ledger keeps the
        // final counts it already received at close time.
        env.DB.prepare(
          "UPDATE ledger_products SET is_archived=1,updated_at=? WHERE campaign_id=?"
        ).bind(atIso, campaignId),
        env.DB.prepare(
          "INSERT INTO audit_log(id,item_id,action,detail) VALUES (?,NULL,'closed_campaign_data_deleted',?)"
        ).bind(crypto.randomUUID(), JSON.stringify({ campaign_id: campaignId, deleted_at: atIso }))
      ]);
      summary.completed.push(campaignId);
    }
  }
  return summary;
}
