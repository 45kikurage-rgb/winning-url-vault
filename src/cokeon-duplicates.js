import { classifyValue } from './core.js';

// Rows written before the cokeon_code column existed match the ticket only
// through their stored URL (or a value_type stamped by an older flow).
const LEGACY_FILTER = `value_type='cokeon'
    OR instr(lower(value),'https://c.cocacola.co.jp/spn/app/cp/linegift.html?')=1
    OR instr(lower(value),'https://c.cocacola.co.jp/spn/app/cp/couponcode.html?')=1`;

// Duplicate lookup for one intake. Stamped codes resolve through
// idx_items_cokeon_code, so the cost follows the intake size. Unstamped
// legacy rows are the safety net and are only scanned inside the 45-day
// window by received date: older rows are not duplicate-checked (decided
// 2026-12-05), and the gradual backfill below stamps them for the index.
export async function legacyCokeOnDuplicates(env, values) {
  const wanted = new Set(values.map(value => classifyValue(value)).filter(value => value?.type === 'cokeon').map(value => value.code));
  const found = new Map();
  if (!wanted.size) return found;
  const codes = [...wanted];
  for (let start = 0; start < codes.length; start += 50) {
    const chunk = codes.slice(start, start + 50);
    const rows = await env.DB.prepare(
      `SELECT id,cokeon_code FROM items WHERE cokeon_code IN (${chunk.map(() => '?').join(',')})`
    ).bind(...chunk).all();
    for (const row of rows.results || []) {
      if (!found.has(row.cokeon_code)) found.set(row.cokeon_code, row.id);
    }
  }
  // Tickets deleted by the closed-campaign cleanup leave their code in
  // item_tombstones, so they stay duplicate-detected past the 45-day
  // legacy window.
  const unstamped = codes.filter(code => !found.has(code));
  for (let start = 0; start < unstamped.length; start += 50) {
    const chunk = unstamped.slice(start, start + 50);
    const rows = await env.DB.prepare(
      `SELECT cokeon_code FROM item_tombstones WHERE cokeon_code IN (${chunk.map(() => '?').join(',')})`
    ).bind(...chunk).all();
    for (const row of rows.results || []) {
      if (!found.has(row.cokeon_code)) found.set(row.cokeon_code, 'tombstone');
    }
  }
  const missing = new Set(codes.filter(code => !found.has(code)));
  if (missing.size) {
    const rows = await env.DB.prepare(
      `SELECT id,value FROM items WHERE cokeon_code IS NULL
        AND datetime(received_at) >= datetime('now','-45 days')
        AND (${LEGACY_FILTER})`
    ).all();
    for (const row of rows.results || []) {
      const classified = classifyValue(row.value);
      if (classified?.type === 'cokeon' && missing.has(classified.code) && !found.has(classified.code)) found.set(classified.code, row.id);
    }
  }
  return found;
}

// Gradual backfill of cokeon_code for legacy rows, oldest first, in small
// chunks from the scheduled handler (same pattern as analysis-cleanup).
// Rows the legacy filter matches but that no longer classify as Coke ON
// get an empty-string sentinel so they leave the unstamped set; once no
// unstamped rows remain the selection is empty and this is a cheap no-op.
export async function backfillCokeOnCodes(env, limit = 200) {
  const rows = await env.DB.prepare(
    `SELECT id,value FROM items WHERE cokeon_code IS NULL AND (${LEGACY_FILTER})
     ORDER BY datetime(received_at),id LIMIT ?`
  ).bind(limit).all();
  const list = rows.results || [];
  if (!list.length) return { stamped: 0 };
  let stamped = 0;
  for (let start = 0; start < list.length; start += 80) {
    const chunk = list.slice(start, start + 80);
    const cases = chunk.map(() => 'WHEN ? THEN ?').join(' ');
    const binds = [];
    for (const row of chunk) {
      const classified = classifyValue(row.value);
      binds.push(row.id, classified?.type === 'cokeon' ? classified.code : '');
    }
    const result = await env.DB.prepare(
      `UPDATE items SET cokeon_code = CASE id ${cases} END
       WHERE cokeon_code IS NULL AND id IN (${chunk.map(() => '?').join(',')})`
    ).bind(...binds, ...chunk.map(row => row.id)).run();
    stamped += Number(result.meta?.changes || 0);
  }
  return { stamped };
}
