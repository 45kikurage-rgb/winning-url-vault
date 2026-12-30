import { VaultLedgerError, applyOutputMethodPricing } from "./ledger.js";
import { lawsonLoginUrl } from "./lawson-url.js";
import { gifteeBoxKey, gifteeBoxUrl } from "./giftee-box-url.js";

const METHODS = new Set(["unset", "normal", "cokeon", "wallet", "paypay", "text_single"]);
const PAYPAY_KINDS = new Set(["url", "code"]);
const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();

// Values handed out for copying: Lawson login route and the canonical
// giftee Box form (trailing /home etc. removed) where they apply.
function outputValue(value) {
  return lawsonLoginUrl(value) || gifteeBoxUrl(value) || value;
}

// The same giftee Box can be stored twice (plain URL and /home form). Keep
// the first row per UUID and remember the duplicate rows so completing the
// export also marks them exported instead of letting them reappear.
function dedupeGifteeItems(items) {
  const seen = new Map();
  const kept = [];
  const duplicateIds = new Map();
  for (const item of items) {
    const key = gifteeBoxKey(item.value);
    if (key && seen.has(key)) {
      const keptId = seen.get(key);
      if (!duplicateIds.has(keptId)) duplicateIds.set(keptId, []);
      duplicateIds.get(keptId).push(item.id);
      continue;
    }
    if (key) seen.set(key, item.id);
    kept.push(item);
  }
  return { kept, duplicateIds };
}

function chunks(values, size = 80) {
  const result = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function compatibleWhere(method, alias = "i") {
  if (method === "normal") return `${alias}.value_type IN ('url','quocardpay')`;
  if (method === "wallet") return `${alias}.value LIKE 'https://%'`;
  if (method === "cokeon") return `${alias}.value_type='cokeon'`;
  if (method === "paypay") return `${alias}.value_type='paypay'`;
  if (method === "text_single") return `${alias}.value<>''`;
  return "0=1";
}

function paypayWhere(kind, alias = "i") {
  if (kind === "url") return `${alias}.value LIKE 'https://%'`;
  if (kind === "code") return `${alias}.value NOT LIKE 'https://%'`;
  return "1=1";
}

function inferPaypayKind(items) {
  if (!items.length || items.some(item => item.value_type !== "paypay")) return null;
  const hasUrl = items.some(item => /^https:\/\//i.test(item.value));
  const hasCode = items.some(item => !/^https:\/\//i.test(item.value));
  if (hasUrl && hasCode) return "mixed";
  return hasUrl ? "url" : "code";
}

async function product(env, productId) {
  const row = await env.DB.prepare(`SELECT p.*,c.campaign_name,c.lottery_start_date,c.status campaign_status
    FROM ledger_products p LEFT JOIN vault_campaigns c ON c.campaign_id=p.campaign_id WHERE p.product_id=?`)
    .bind(productId).first();
  if (!row) throw new VaultLedgerError("当選カードが見つかりません", 404, "PRODUCT_NOT_FOUND");
  return row;
}

// Mutually exclusive value patterns for the unexported breakdown. Unknown
// value_types fall into 'other' so the pattern counts always sum to the
// raw unexported total.
export const UNEXPORTED_PATTERNS = [
  ["url", "URL形式"],
  ["quocardpay", "QUOカードPay形式"],
  ["cokeon", "Coke ON形式"],
  ["paypay_url", "PayPay URL形式"],
  ["paypay_code", "PayPayコード形式"],
  ["amazon", "Amazon形式"],
  ["other", "文字列・その他"]
];
const PATTERN_CASE = `CASE
  WHEN i.value_type='url' THEN 'url'
  WHEN i.value_type='quocardpay' THEN 'quocardpay'
  WHEN i.value_type='cokeon' THEN 'cokeon'
  WHEN i.value_type='paypay' AND i.value LIKE 'https://%' THEN 'paypay_url'
  WHEN i.value_type='paypay' THEN 'paypay_code'
  WHEN i.value_type='amazon' THEN 'amazon'
  ELSE 'other' END`;
// Same compatibility rule as unexported_count below, as one expression.
const COMPATIBLE_CASE = `(
  p.output_method='text_single' OR
  (p.output_method='normal' AND i.value_type IN ('url','quocardpay')) OR
  (p.output_method='wallet' AND i.value LIKE 'https://%') OR
  (p.output_method='cokeon' AND i.value_type='cokeon') OR
  (p.output_method='paypay' AND i.value_type='paypay'))`;

export async function listWinningLists(env) {
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const currentMonth = `${jst.getUTCFullYear()}-${String(jst.getUTCMonth() + 1).padStart(2, "0")}`;
  const rows = await env.DB.prepare(`SELECT p.product_id,p.campaign_id,p.product_name,p.redemption_place,p.product_spec,
    COALESCE(NULLIF(TRIM(pm.display_name),''),p.product_name) display_name,pm.required_conditions,
    p.valid_until,p.output_method,p.show_in_permanent,p.unit_price,p.pricing_mode,p.assigned_at,COALESCE(us.manual_finished,0) manual_finished,c.campaign_name,c.lottery_start_date,c.status campaign_status,
    r.month revenue_month,r.winner_count revenue_winner_count,r.amount current_month_revenue,r.sync_status revenue_sync_status,
    COALESCE(SUM(a.assigned_amount),0) balance_total_amount,
    COALESCE(SUM(CASE WHEN a.assigned_amount IS NULL THEN 1 ELSE 0 END),0) balance_unknown_count,
    COUNT(a.item_id) total_count,
    COALESCE(SUM(CASE WHEN a.exported_at IS NULL THEN 1 ELSE 0 END),0) raw_unexported_count,
    COALESCE(SUM(CASE WHEN a.exported_at IS NOT NULL THEN 1 ELSE 0 END),0) exported_count,
    COALESCE(SUM(CASE WHEN a.exported_at IS NULL AND ${COMPATIBLE_CASE} THEN 1 ELSE 0 END),0) unexported_count,
    ${UNEXPORTED_PATTERNS.map(([key]) => `COALESCE(SUM(CASE WHEN a.exported_at IS NULL AND (${PATTERN_CASE})='${key}' THEN 1 ELSE 0 END),0) unexported_pattern_${key},
    COALESCE(SUM(CASE WHEN a.exported_at IS NULL AND (${PATTERN_CASE})='${key}' AND ${COMPATIBLE_CASE} THEN 1 ELSE 0 END),0) unexported_pattern_${key}_compatible`).join(",\n    ")},
    COALESCE(SUM(CASE WHEN p.output_method<>'unset' AND NOT ${COMPATIBLE_CASE} THEN 1 ELSE 0 END),0) unmatched_count,
    COALESCE(SUM(CASE WHEN a.exported_at IS NULL AND p.output_method='paypay' AND i.value_type='paypay'
      AND i.value LIKE 'https://%' THEN 1 ELSE 0 END),0) paypay_url_unexported_count,
    COALESCE(SUM(CASE WHEN a.exported_at IS NULL AND p.output_method='paypay' AND i.value_type='paypay'
      AND i.value NOT LIKE 'https://%' THEN 1 ELSE 0 END),0) paypay_code_unexported_count
    FROM ledger_products p
    LEFT JOIN cards card ON card.id=p.card_id
    LEFT JOIN product_master pm ON pm.id=card.product_id
    LEFT JOIN ui_product_settings us ON us.product_id=p.product_id
    JOIN item_campaign_assignments a ON a.product_id=p.product_id
    JOIN items i ON i.id=a.item_id AND i.status='active'
    LEFT JOIN vault_campaigns c ON c.campaign_id=p.campaign_id
    LEFT JOIN product_monthly_revenue r ON r.product_id=p.product_id AND r.month=?
    WHERE p.is_archived=0
    GROUP BY p.product_id
    ORDER BY CASE c.status WHEN 'active' THEN 0 WHEN 'closing' THEN 1 WHEN 'correcting' THEN 2 ELSE 3 END,
      c.lottery_start_date DESC,p.assigned_at DESC`).bind(currentMonth).all();
  return (rows.results || []).map(row => {
    const patterns = UNEXPORTED_PATTERNS.map(([key, label]) => ({
      key, label,
      count: Number(row[`unexported_pattern_${key}`] || 0),
      compatible_count: Number(row[`unexported_pattern_${key}_compatible`] || 0)
    })).filter(pattern => pattern.count > 0);
    for (const [key] of UNEXPORTED_PATTERNS) {
      delete row[`unexported_pattern_${key}`];
      delete row[`unexported_pattern_${key}_compatible`];
    }
    return { ...row,
      other_unexported_count: Math.max(0, Number(row.raw_unexported_count || 0) - Number(row.unexported_count || 0)),
      unexported_patterns: patterns };
  });
}

// Read-only inspection includes unset/unsupported records, never an export.
export async function inspectUnexportedItems(env, productId, cursor = null) {
  const model = await product(env,productId);
  if (model.is_archived) throw new VaultLedgerError('商品が見つかりません',404,'PRODUCT_NOT_FOUND');
  const compatible = compatibleWhere(model.output_method);
  const counts = await env.DB.prepare(`SELECT COUNT(*) total,
    COALESCE(SUM(CASE WHEN ${compatible} THEN 1 ELSE 0 END),0) compatible_count
    FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
    WHERE a.product_id=? AND a.exported_at IS NULL AND i.status='active'`).bind(productId).first();
  if (cursor && (typeof cursor.t !== 'string' || typeof cursor.id !== 'string'))
    throw new VaultLedgerError('続きを読み込めません。最初から再読み込みしてください',400,'INVALID_CURSOR');
  const rows = await env.DB.prepare(`SELECT i.id,i.value,i.value_type,i.received_at,
    CASE WHEN ${compatible} THEN 1 ELSE 0 END compatible
    FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
    WHERE a.product_id=? AND a.exported_at IS NULL AND i.status='active'
    ${cursor ? 'AND (i.received_at>? OR (i.received_at=? AND i.id>?))' : ''}
    ORDER BY i.received_at,i.id LIMIT 51`)
    .bind(...(cursor ? [productId,cursor.t,cursor.t,cursor.id] : [productId])).all();
  const items = (rows.results || []).slice(0,50).map(row=>({...row,value:outputValue(row.value)}));
  const last = items.at(-1);
  return {product_id:productId,total:Number(counts.total),compatible_count:Number(counts.compatible_count),
    output_method:model.output_method,items,
    nextCursor:rows.results.length>50 && last ? btoa(JSON.stringify({t:last.received_at,id:last.id})) : null};
}

// Copy-only access to retained values. Never mark an item exported or create a batch.
export async function listAllProductItems(env, productId, order = "received", cursor = null) {
  const model = await product(env, productId);
  if (model.is_archived) throw new VaultLedgerError("商品が見つかりません",404,"PRODUCT_NOT_FOUND");
  if (!["received","reverse"].includes(order))
    throw new VaultLedgerError("並び順が不正です",400,"INVALID_COPY_ORDER");
  if (cursor && (typeof cursor.t !== "string" || typeof cursor.id !== "string"))
    throw new VaultLedgerError("続きを読み込めません。最初から再読み込みしてください",400,"INVALID_CURSOR");
  const reverse = order === "reverse";
  const direction = reverse ? "DESC" : "ASC";
  const operator = reverse ? "<" : ">";
  const condition = cursor
    ? `AND (i.received_at ${operator} ? OR (i.received_at = ? AND i.id ${operator} ?))` : "";
  const params = cursor ? [productId,cursor.t,cursor.t,cursor.id] : [productId];
  const rows = (await env.DB.prepare(`SELECT i.id,i.value,i.received_at,a.exported_at
      FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
      WHERE a.product_id=? AND i.status='active' ${condition}
      ORDER BY i.received_at ${direction},i.id ${direction} LIMIT 201`)
    .bind(...params).all()).results || [];
  const items = rows.slice(0,200).map(row => ({ ...row, value: outputValue(row.value) }));
  const last = items.at(-1);
  return {product_id:productId,order,items,
    nextCursor:rows.length>200 && last ? btoa(JSON.stringify({t:last.received_at,id:last.id})) : null};
}

export async function setManualFinished(env,productId,finished) {
  if (typeof finished !== 'boolean') throw new VaultLedgerError('移動先が不正です',400,'INVALID_LIST_STATE');
  const model = await product(env,productId);
  if (model.is_archived) throw new VaultLedgerError('商品が見つかりません',404,'PRODUCT_NOT_FOUND');
  if (!finished && model.campaign_status === 'closed')
    throw new VaultLedgerError('CPが終了済みです。CP連携の訂正手続きから変更してください',409,'CAMPAIGN_CLOSED');
  await env.DB.prepare(`INSERT INTO ui_product_settings(product_id,manual_finished,updated_at) VALUES (?,?,?)
    ON CONFLICT(product_id) DO UPDATE SET manual_finished=excluded.manual_finished,updated_at=excluded.updated_at`)
    .bind(productId,finished?1:0,new Date().toISOString()).run();
  return {product_id:productId,manual_finished:finished};
}

export async function setFolderVisibility(env, productId, enabled) {
  if (typeof enabled !== "boolean") throw new VaultLedgerError("常設フォルダの設定が不正です", 400, "INVALID_FOLDER_VISIBILITY");
  await product(env, productId);
  await env.DB.prepare("UPDATE ledger_products SET show_in_permanent=?,updated_at=? WHERE product_id=?")
    .bind(enabled ? 1 : 0, new Date().toISOString(), productId).run();
  return { product_id: productId, show_in_permanent: enabled };
}

export async function setOutputMethod(env, productId, method) {
  if (!METHODS.has(method)) throw new VaultLedgerError("抽出方法が不正です", 400, "INVALID_OUTPUT_METHOD");
  await product(env, productId);
  const pending = await env.DB.prepare("SELECT id FROM export_batches WHERE status='pending' LIMIT 1").first();
  if (pending) throw new VaultLedgerError("進行中の一括抽出を完了またはキャンセルしてください", 409, "EXPORT_BATCH_PENDING", { batch_id: pending.id });
  await env.DB.prepare("UPDATE ledger_products SET output_method=?,updated_at=? WHERE product_id=?")
    .bind(method, now(), productId).run();
  const pricingMode = await applyOutputMethodPricing(env, productId, method);
  return { product_id: productId, output_method: method, pricing_mode: pricingMode };
}

async function eligibleItems(env, model, order = "received", paypayKind = "", limit = null) {
  if (model.output_method === "unset") throw new VaultLedgerError("先に抽出方法を設定してください", 409, "OUTPUT_METHOD_UNSET");
  if (paypayKind && !PAYPAY_KINDS.has(paypayKind)) {
    throw new VaultLedgerError("PayPayの抽出種別が不正です", 400, "INVALID_PAYPAY_KIND");
  }
  const sorting = order === "asc" ? "i.value COLLATE NOCASE,i.received_at,i.id" : "i.received_at,i.id";
  const kindWhere = model.output_method === "paypay" ? ` AND ${paypayWhere(paypayKind)}` : "";
  const rows = await env.DB.prepare(`SELECT i.id,i.value,i.value_type,i.received_at
    FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
    WHERE a.product_id=? AND a.exported_at IS NULL AND i.status='active' AND ${compatibleWhere(model.output_method)}
    ${kindWhere} ORDER BY ${sorting}${limit ? " LIMIT ?" : ""}`)
    .bind(...(limit ? [model.product_id, limit] : [model.product_id])).all();
  return rows.results || [];
}

async function readBatchItems(env, batch) {
  const ids = JSON.parse(batch.item_ids_json || "[]");
  const byId = new Map();
  for (const group of chunks(ids)) {
    const placeholders = group.map(() => "?").join(",");
    const rows = await env.DB.prepare(`SELECT id,value,value_type,received_at FROM items WHERE id IN (${placeholders})`)
      .bind(...group).all();
    for (const row of rows.results || []) byId.set(row.id, row);
  }
  return ids.map(id => byId.get(id)).filter(Boolean);
}

async function batchPayload(env, batch) {
  const model = await product(env, batch.product_id);
  // item_ids_json also holds duplicate giftee rows so they finish together;
  // the handed-out list and count are after dedupe.
  const { kept: items } = dedupeGifteeItems(await readBatchItems(env, batch));
  return { id: batch.id, product_id: batch.product_id, product_name: model.product_name,
    output_method: model.output_method, status: batch.status, copy_order: batch.copy_order,
    count: items.length, created_at: batch.created_at,
    completed_at: batch.completed_at || null, paypay_kind: inferPaypayKind(items),
    items: items.map(item => ({ ...item, value: outputValue(item.value) })) };
}

export async function startExportBatch(env, productId, order = "received", requestedPaypayKind = "", requestedLimit = null) {
  const pending = await env.DB.prepare("SELECT * FROM export_batches WHERE status='pending' ORDER BY created_at LIMIT 1").first();
  if (pending) {
    const active = await batchPayload(env, pending);
    if (pending.product_id !== productId) {
      throw new VaultLedgerError(`${active.product_name}の商品で一括抽出が進行中です`, 409,
        "EXPORT_BATCH_OTHER_PRODUCT", { batch_id: active.id, product_id: active.product_id,
          product_name: active.product_name, item_count: active.count });
    }
    return { batch: active, restored: true };
  }
  const model = await product(env, productId);
  const copyOrder = order === "asc" ? "asc" : "received";
  if (model.output_method === "paypay" && requestedPaypayKind && !PAYPAY_KINDS.has(requestedPaypayKind)) {
    throw new VaultLedgerError("PayPayの抽出種別が不正です", 400, "INVALID_PAYPAY_KIND");
  }
  const paypayKind = model.output_method === "paypay" && PAYPAY_KINDS.has(requestedPaypayKind)
    ? requestedPaypayKind : "";
  // 件数上限付き抽出はえらべるPay（wallet）だけ。えらぺいくんの100件セット×10回分の1000件を上限とする。
  let limit = null;
  if (requestedLimit !== null && requestedLimit !== undefined && requestedLimit !== "") {
    if (model.output_method !== "wallet" || !Number.isInteger(requestedLimit)
        || requestedLimit < 1 || requestedLimit > 1000) {
      throw new VaultLedgerError("件数上限付き抽出はえらべるPayの1000件までです", 400, "INVALID_EXPORT_LIMIT");
    }
    limit = requestedLimit;
  }
  // No SQL LIMIT here: giftee Box duplicates (plain URL and /home form of
  // the same UUID) are removed first, and only then is the limit applied,
  // so a duplicate never consumes one of the requested slots.
  let items = await eligibleItems(env, model, copyOrder, paypayKind);
  let selectedPaypayKind = paypayKind;
  if (model.output_method === "paypay" && !selectedPaypayKind && items.length) {
    selectedPaypayKind = items.some(item => /^https:\/\//i.test(item.value)) ? "url" : "code";
    items = items.filter(item => selectedPaypayKind === "url" ? /^https:\/\//i.test(item.value) : !/^https:\/\//i.test(item.value));
  }
  const { kept, duplicateIds } = dedupeGifteeItems(items);
  const selected = limit ? kept.slice(0, limit) : kept;
  if (!selected.length) throw new VaultLedgerError("未抽出データはありません", 409, "NO_UNEXPORTED_ITEMS");
  // Duplicate rows ride along in item_ids_json so completing (or cancelling
  // or undoing) the batch applies to them too and they never reappear.
  const batchIds = selected.flatMap(item => [item.id, ...(duplicateIds.get(item.id) || [])]);
  const batch = { id: uuid(), product_id: productId, item_ids_json: JSON.stringify(batchIds),
    copy_order: copyOrder, item_count: selected.length, status: "pending", created_at: now() };
  try {
    await env.DB.prepare(`INSERT INTO export_batches
      (id,product_id,item_ids_json,copy_order,status,item_count,created_at) VALUES (?,?,?,?,?,?,?)`)
      .bind(batch.id, batch.product_id, batch.item_ids_json, batch.copy_order, batch.status, batch.item_count, batch.created_at).run();
  } catch (error) {
    const active = await env.DB.prepare("SELECT * FROM export_batches WHERE status='pending' ORDER BY created_at LIMIT 1").first();
    if (active) {
      const payload = await batchPayload(env, active);
      if (active.product_id !== productId) {
        throw new VaultLedgerError(`${payload.product_name}の商品で一括抽出が進行中です`, 409,
          "EXPORT_BATCH_OTHER_PRODUCT", { batch_id: payload.id, product_id: payload.product_id,
            product_name: payload.product_name, item_count: payload.count });
      }
      return { batch: payload, restored: true };
    }
    throw error;
  }
  return { batch: { ...batch, product_name: model.product_name, output_method: model.output_method,
    paypay_kind: selectedPaypayKind || null, count: selected.length,
    items: selected.map(item => ({ ...item, value: outputValue(item.value) })) }, restored: false };
}

export async function getExportBatch(env, batchId) {
  const batch = await env.DB.prepare("SELECT * FROM export_batches WHERE id=?").bind(batchId).first();
  if (!batch) throw new VaultLedgerError("一括抽出が見つかりません", 404, "EXPORT_BATCH_NOT_FOUND");
  return batchPayload(env, batch);
}

export async function getPendingExportBatch(env) {
  const batch = await env.DB.prepare("SELECT * FROM export_batches WHERE status='pending' ORDER BY created_at LIMIT 1").first();
  return batch ? batchPayload(env, batch) : null;
}

export async function cancelExportBatch(env, batchId) {
  const cancelledAt = now();
  const [, result] = await env.DB.batch([
    env.DB.prepare(`UPDATE item_campaign_assignments SET exported_at=NULL,export_method=NULL,export_batch_id=NULL
      WHERE export_batch_id=? AND EXISTS (
        SELECT 1 FROM export_batches b WHERE b.id=? AND b.status='pending'
      )`).bind(batchId, batchId),
    env.DB.prepare("UPDATE export_batches SET status='cancelled',cancelled_at=? WHERE id=? AND status='pending'")
      .bind(cancelledAt, batchId)
  ]);
  if (!Number(result.meta?.changes || 0)) throw new VaultLedgerError("キャンセルできる一括抽出がありません", 409, "EXPORT_BATCH_NOT_PENDING");
  return { id: batchId, status: "cancelled" };
}

export async function completeExportBatch(env, batchId) {
  const batch = await env.DB.prepare("SELECT * FROM export_batches WHERE id=?").bind(batchId).first();
  if (!batch || batch.status !== "pending") throw new VaultLedgerError("確定できる一括抽出がありません", 409, "EXPORT_BATCH_NOT_PENDING");
  const ids = JSON.parse(batch.item_ids_json || "[]");
  if ((await product(env, batch.product_id)).output_method === "paypay") {
    const kind = inferPaypayKind(await readBatchItems(env, batch));
    if (kind === "mixed") {
      throw new VaultLedgerError("URLとコードが混在する旧一括抽出です。中断して種別ごとに抽出し直してください", 409,
        "PAYPAY_BATCH_MIXED");
    }
  }
  const completedAt = now();
  const statements = [];
  for (const group of chunks(ids)) {
    const placeholders = group.map(() => "?").join(",");
    statements.push(env.DB.prepare(`UPDATE item_campaign_assignments SET exported_at=?,export_method='bulk',export_batch_id=?
      WHERE product_id=? AND item_id IN (${placeholders}) AND exported_at IS NULL
        AND EXISTS(SELECT 1 FROM export_batches b WHERE b.id=? AND b.status='pending')`)
      .bind(completedAt, batchId, batch.product_id, ...group,batchId));
  }
  statements.push(env.DB.prepare("UPDATE export_batches SET status='completed',completed_at=? WHERE id=? AND status='pending'")
    .bind(completedAt, batchId));
  const results = await env.DB.batch(statements);
  const batchResult = results.at(-1);
  if (!Number(batchResult?.meta?.changes || 0)) {
    throw new VaultLedgerError("確定できる一括抽出がありません", 409, "EXPORT_BATCH_NOT_PENDING");
  }
  const changed = results.slice(0, -1).reduce((sum, result) => sum + Number(result.meta?.changes || 0), 0);
  return { id: batchId, status: "completed", changed_count: changed, completed_at: completedAt };
}

export async function undoExportBatch(env, batchId) {
  const batch = await env.DB.prepare("SELECT * FROM export_batches WHERE id=? AND status='completed'").bind(batchId).first();
  if (!batch) throw new VaultLedgerError("取り消せる一括抽出がありません", 409, "EXPORT_BATCH_NOT_COMPLETED");
  const [result] = await env.DB.batch([
    env.DB.prepare(`UPDATE item_campaign_assignments SET exported_at=NULL,export_method=NULL,export_batch_id=NULL
      WHERE export_batch_id=? AND EXISTS (
        SELECT 1 FROM export_batches b WHERE b.id=? AND b.status='completed'
      )`).bind(batchId, batchId),
    env.DB.prepare("UPDATE export_batches SET status='cancelled',cancelled_at=? WHERE id=? AND status='completed'")
      .bind(now(), batchId)
  ]);
  return { id: batchId, undone_count: Number(result.meta?.changes || 0) };
}

export async function nextExportItem(env, productId, paypayKind = "") {
  const model = await product(env, productId);
  const items = await eligibleItems(env, model, "received", paypayKind);
  const item = items[0] ? { ...items[0], value: outputValue(items[0].value) } : null;
  return { product_id: productId, product_name: model.product_name, output_method: model.output_method,
    paypay_kind: model.output_method === "paypay" ? paypayKind || null : null,
    remaining_count: items.length, item };
}

export async function completeExportItem(env, productId, itemId) {
  const model = await product(env, productId);
  const item = await env.DB.prepare(`SELECT i.id,i.value,i.value_type FROM item_campaign_assignments a
    JOIN items i ON i.id=a.item_id WHERE a.product_id=? AND a.item_id=? AND a.exported_at IS NULL
    AND i.status='active' AND ${compatibleWhere(model.output_method)}`).bind(productId, itemId).first();
  if (!item) throw new VaultLedgerError("対象データは既に抽出済みか、抽出方法の対象外です", 409, "ITEM_NOT_EXPORTABLE");
  const exportedAt = now();
  await env.DB.prepare(`UPDATE item_campaign_assignments SET exported_at=?,export_method='single',export_batch_id=NULL
    WHERE product_id=? AND item_id=? AND exported_at IS NULL`).bind(exportedAt, productId, itemId).run();
  // A duplicate row of the same giftee Box (plain URL vs /home form) is the
  // same ticket; mark it exported too so it does not surface again.
  let duplicateCount = 0;
  const key = gifteeBoxKey(item.value);
  if (key) {
    const rows = await env.DB.prepare(`SELECT i.id,i.value FROM item_campaign_assignments a
      JOIN items i ON i.id=a.item_id WHERE a.product_id=? AND a.exported_at IS NULL
      AND i.status='active' AND i.id<>? AND i.value LIKE ?`)
      .bind(productId, itemId, `%${key}%`).all();
    const siblingIds = (rows.results || []).filter(row => gifteeBoxKey(row.value) === key).map(row => row.id);
    for (const group of chunks(siblingIds)) {
      const placeholders = group.map(() => "?").join(",");
      const result = await env.DB.prepare(`UPDATE item_campaign_assignments SET exported_at=?,export_method='single',export_batch_id=NULL
        WHERE product_id=? AND item_id IN (${placeholders}) AND exported_at IS NULL`)
        .bind(exportedAt, productId, ...group).run();
      duplicateCount += Number(result.meta?.changes || 0);
    }
  }
  return { product_id: productId, item_id: itemId, status: "exported", duplicate_count: duplicateCount };
}
