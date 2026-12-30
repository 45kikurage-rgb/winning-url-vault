import { balanceRecheckKind } from "../public/analysis-amount.js";
import { VaultLedgerError } from "./ledger.js";

// Balance recheck for assigned winning cards: eraberu Pay and QUOカードPay.
// Only a confirmed positive balance restores an exported item to unexported;
// zero, unknown, mismatched or ambiguous answers never change state, and
// amounts, revenue, assignment and product name are never touched.

async function requireRecheckable(env, productId) {
  const product = await env.DB.prepare(`SELECT pm.required_conditions FROM ledger_products p
    JOIN cards c ON c.id=p.card_id JOIN product_master pm ON pm.id=c.product_id
    WHERE p.product_id=? AND p.is_archived=0`).bind(productId).first();
  const kind = balanceRecheckKind(product);
  if (!kind) {
    throw new VaultLedgerError("えらべるPay・QUOカードPayのカードだけ再解析できます", 400, "NOT_BALANCE_RECHECKABLE");
  }
  const pending = await env.DB.prepare("SELECT id FROM export_batches WHERE product_id=? AND status='pending'")
    .bind(productId).first();
  if (pending) throw new VaultLedgerError("このカードの一括抽出を完了または中断してから再解析してください", 409, "EXPORT_BATCH_PENDING");
  return kind;
}

// QUO items exist in both shapes: value_type='quocardpay' (code card) and
// value_type='url' (analyzer-judged). Either way the stored value must be a
// QUO card-page URL; anything else on the card is unsupported, not sent.
const QUO_VALUE = /^https:\/\/br\.quocardpay\.jp\/card\/[A-Za-z0-9_-]+\/?$/i;
export function isRecheckableItem(kind, item) {
  if (!item || typeof item.value !== "string") return false;
  if (kind === "quocardpay") {
    return (item.value_type === "quocardpay" || item.value_type === "url") && QUO_VALUE.test(item.value);
  }
  return item.value_type === "url" && /^https:\/\//i.test(item.value);
}

export async function balanceRecheckOverview(env, productId) {
  const kind = await requireRecheckable(env, productId);
  const rows = await env.DB.prepare(`SELECT i.id,i.value_type,i.value FROM item_campaign_assignments a
    JOIN items i ON i.id=a.item_id WHERE a.product_id=? AND i.status='active' ORDER BY i.received_at,i.id`)
    .bind(productId).all();
  const items = rows.results || [];
  const urls = items.filter(item => isRecheckableItem(kind, item));
  return { ids: urls.map(item => item.id), unsupported: items.length - urls.length, kind };
}

function positiveAmount(value) {
  if (!((typeof value === "number") || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())))
    || !Number.isFinite(Number(value)) || Number(value) < 0) return null;
  return Number(value);
}

export function balanceVerdict(result, url, kind = "eraberu_pay") {
  if (!result || result.url !== url) return "unknown";
  if (kind === "quocardpay") {
    if (result.site !== "quocardpay") return "unknown";
    // status 'ok' is the analyzer's confirmed readable balance with expiry.
    // 'needs_review' may still carry giftValueYen (balance read, expiry not),
    // but restoring an export on a not-fully-confirmed page is the risky
    // direction, so only 'ok' with a positive giftValueYen counts as
    // positive. 'used' (0円) is zero; everything else is unknown.
    if (result.status === "used") return "zero";
    if (result.status !== "ok") return "unknown";
    const amount = positiveAmount(result.giftValueYen);
    if (amount === null || amount === 0) return "unknown";
    return "positive";
  }
  if (result.status !== "ok" || result.site !== "giftee_box"
    || result.kind !== "box" || result.boxCategory !== "eraberu_pay") return "unknown";
  const balance = positiveAmount(result.balance);
  if (balance === null) return "unknown";
  return balance > 0 ? "positive" : "zero";
}

function verdictBalance(result, kind) {
  return kind === "quocardpay" ? positiveAmount(result?.giftValueYen) : positiveAmount(result?.balance);
}

export async function recheckBalances(env, productId, ids, analyze) {
  const kind = await requireRecheckable(env, productId);
  if (!Array.isArray(ids) || !ids.length || ids.length > 5
    || ids.some(id => typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id))) {
    throw new VaultLedgerError("再解析対象は1〜5件のURLを指定してください", 400, "INVALID_RECHECK_IDS");
  }
  const unique = [...new Set(ids)];
  const rows = await env.DB.prepare(`SELECT i.id,i.value,i.value_type,a.exported_at,a.export_method,a.export_batch_id
    FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
    WHERE a.product_id=? AND i.id IN (${unique.map(() => "?").join(",")})
      AND i.status='active'`)
    .bind(productId, ...unique).all();
  const items = (rows.results || []).filter(item => isRecheckableItem(kind, item));
  let results = [];
  let error = "";
  try { results = await analyze(env, items.map(item => item.value), { includeProductImage: false }); }
  catch { error = "残高を取得できませんでした。時間をおいて再解析してください。"; }
  const counts = { checked: items.length, restored: 0, positive: 0, zero: 0, unknown: 0, skipped: unique.length - items.length };
  for (const item of items) {
    // Ambiguous, missing and different-URL responses must never restore an export.
    const matching = results.filter(result => result?.url === item.value);
    const result = matching.length === 1 ? matching[0] : null;
    let verdict = balanceVerdict(result, item.value, kind);
    if (verdict === "positive") {
      // Compare the pre-analysis export state atomically. A new export, reassignment,
      // removal or pending bulk export while the request was in flight wins.
      const update = await env.DB.prepare(`UPDATE item_campaign_assignments
        SET exported_at=NULL,export_method=NULL,export_batch_id=NULL
        WHERE item_id=? AND product_id=? AND exported_at IS ? AND export_method IS ? AND export_batch_id IS ?
          AND EXISTS (SELECT 1 FROM items i WHERE i.id=item_id AND i.status='active')
          AND EXISTS (SELECT 1 FROM ledger_products p WHERE p.product_id=? AND p.is_archived=0)
          AND NOT EXISTS (SELECT 1 FROM export_batches b WHERE b.product_id=? AND b.status='pending')`)
        .bind(item.id, productId, item.exported_at, item.export_method, item.export_batch_id, productId, productId).run();
      if (Number(update.meta?.changes || 0)) {
        counts.positive++;
        if (item.exported_at !== null) counts.restored++;
      } else { counts.skipped++; verdict = "skipped"; }
    } else { counts[verdict]++; }
    // Keep the original classification and revenue data intact.
    const check = { verdict, kind, checkedAt: new Date().toISOString(),
      balance: verdict === "positive" ? verdictBalance(result, kind)
        : verdict === "zero" && kind !== "quocardpay" ? verdictBalance(result, kind)
        : verdict === "zero" ? 0 : null };
    await env.DB.prepare(`UPDATE items SET analysis_json=json_set(
      CASE WHEN json_valid(analysis_json) THEN analysis_json ELSE '{}' END,'$.balanceRecheck',json(?))
      WHERE id=? AND EXISTS (SELECT 1 FROM item_campaign_assignments a WHERE a.item_id=items.id AND a.product_id=?)`)
      .bind(JSON.stringify(check), item.id, productId).run();
  }
  return { ...counts, kind, ...(error ? { error } : {}) };
}
