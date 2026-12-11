import { DISPLAY_HIDE_DAYS, revenueFinalizeCutoffMonth } from "./campaign-cleanup.js";

const SOURCE_SYSTEM = "winning-url-vault";
const RETRY_SECONDS = [60, 120, 300, 900, 3600];
const LEDGER_TIMEOUT_MS = 10000;
const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
export const REVENUE_START_MONTH = "2026-10";
const REVENUE_START_UTC = "2026-09-30T15:00:00Z";

function jstPeriod(value = Date.now()) {
  const shifted = new Date(Number(value) + 9 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const monthNumber = shifted.getUTCMonth() + 1;
  const dayNumber = shifted.getUTCDate();
  const month = `${year}-${String(monthNumber).padStart(2, "0")}`;
  const date = `${month}-${String(dayNumber).padStart(2, "0")}`;
  const start = Date.UTC(year, monthNumber - 1, dayNumber) - 9 * 60 * 60 * 1000;
  const end = start + 24 * 60 * 60 * 1000;
  const sqlUtc = timestamp => new Date(timestamp).toISOString().replace("T", " ").replace(/\.000Z$/, "");
  return { month, date, start: sqlUtc(start), end: sqlUtc(end) };
}

export class VaultLedgerError extends Error {
  constructor(message, status = 400, code = "VAULT_LEDGER_ERROR", details = {}) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export async function getRevenueSummary(env, at = Date.now()) {
  const period = jstPeriod(at);
  if (period.month < REVENUE_START_MONTH) {
    return { month: period.month, date: period.date, monthly_revenue: 0, daily_revenue: 0,
      unpriced_month_count: 0, unpriced_day_count: 0 };
  }
  const [monthly, daily] = await Promise.all([
    env.DB.prepare(`SELECT COALESCE(SUM(amount),0) amount,
      COALESCE(SUM(CASE WHEN pricing_mode='balance_total' THEN unknown_count
        WHEN unit_price IS NULL THEN winner_count ELSE 0 END),0) unpriced_count
      FROM product_monthly_revenue WHERE month=?`).bind(period.month).first(),
    env.DB.prepare(`SELECT COALESCE(SUM(CASE WHEN p.pricing_mode='balance_total'
        THEN COALESCE(a.assigned_amount,0) ELSE COALESCE(p.unit_price,0) END),0) amount,
      COALESCE(SUM(CASE WHEN p.pricing_mode='balance_total'
        THEN CASE WHEN a.assigned_amount IS NULL THEN 1 ELSE 0 END
        WHEN p.unit_price IS NULL THEN 1 ELSE 0 END),0) unpriced_count
      FROM items i JOIN item_campaign_assignments a ON a.item_id=i.id
      JOIN ledger_products p ON p.product_id=a.product_id
      WHERE i.status='active' AND datetime(i.received_at)>=datetime(?) AND datetime(i.received_at)<datetime(?)`)
      .bind(period.start, period.end).first()
  ]);
  return {
    month: period.month,
    date: period.date,
    monthly_revenue: Number(monthly?.amount || 0),
    daily_revenue: Number(daily?.amount || 0),
    unpriced_month_count: Number(monthly?.unpriced_count || 0),
    unpriced_day_count: Number(daily?.unpriced_count || 0)
  };
}

function binding(env, kind) {
  const value = kind === "reader" ? env.LEDGER_READER : env.LEDGER_VAULT;
  if (typeof value?.fetch !== 'function') throw new VaultLedgerError("中央管理台帳のService Bindingが未設定です", 503, "LEDGER_BINDING_MISSING");
  return value;
}

async function callLedger(env, kind, path, options = {}) {
  const service = binding(env, kind);
  const controller = new AbortController();
  const request = new Request(`https://ledger.internal${path}`, {
    method: options.method || "GET",
    headers: options.body ? { "content-type": "application/json" } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: controller.signal
  });
  let timer, timedOut = false, response, text;
  try {
    // Only failures at the network boundary are transport errors. JSON parsing,
    // payload construction and local DB/programming errors must not be retried
    // just because they happen to be TypeErrors.
    ({response, text} = await Promise.race([
      (async () => {
        const response = await service.fetch(request);
        if (!(response instanceof Response)) throw new VaultLedgerError("中央管理台帳の応答を確認できません", 422, "LEDGER_INVALID_RESPONSE");
        return {response, text: await response.text()};
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error('Ledger response timed out'));
        }, LEDGER_TIMEOUT_MS);
      })
    ]));
  } catch (error) {
    if (error instanceof VaultLedgerError) throw error;
    throw new VaultLedgerError(
      timedOut ? "中央管理台帳の応答が時間内にありませんでした" : "中央管理台帳へ通信できませんでした",
      timedOut ? 504 : 503, timedOut ? "LEDGER_TIMEOUT" : "LEDGER_TRANSPORT_ERROR");
  } finally {clearTimeout(timer);}
  let payload;
  try {payload = JSON.parse(text);}
  catch {
    // An HTTP 5xx remains retryable even when a proxy returns non-JSON. A
    // malformed successful response is kept for inspection, never marked sent.
    if (!response.ok) throw new VaultLedgerError(`中央管理台帳: LEDGER_HTTP_${response.status}`, response.status, `LEDGER_HTTP_${response.status}`);
    throw new VaultLedgerError("中央管理台帳の応答形式を確認してください", 422, "LEDGER_INVALID_RESPONSE");
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new VaultLedgerError("中央管理台帳の応答形式を確認してください", response.ok ? 422 : response.status, "LEDGER_INVALID_RESPONSE");
  }
  if (!response.ok || payload.ok === false) {
    const code = payload?.error?.code || `LEDGER_HTTP_${response.status}`;
    throw new VaultLedgerError(`中央管理台帳: ${code}`, response.status, code, payload?.error?.details || {});
  }
  if (request.method !== 'GET' &&
      (payload.ok !== true || !['applied','duplicate','stale'].includes(payload.result))) {
    throw new VaultLedgerError("中央管理台帳の保存確認を取得できませんでした。同期内容を確認してください", 422, "LEDGER_INVALID_ACK");
  }
  return payload;
}

function retryableLedgerError(error) {
  return error instanceof VaultLedgerError &&
    (error.status >= 500 || error.code === "DEPENDENCY_NOT_READY" || error.code === "CONCURRENT_MODIFICATION");
}

function safeText(value) {
  return String(value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
}

function identityKey(model) {
  return [model.normalized_name, model.redeem_place, model.specification, model.expires_on]
    .map(value => safeText(value).toLowerCase()).join("\u001f");
}

async function cachedCampaigns(env, at = Date.now()) {
  // Closed campaigns leave the list 40 days after closing (approved
  // 2026-12-11); their data stays until the 60-day deletion. Campaigns
  // closed before closed_at existed were stamped at migration time.
  const rows = await env.DB.prepare(`SELECT * FROM vault_campaigns
    WHERE is_archived=0
      AND NOT (status='closed' AND closed_at IS NOT NULL
        AND datetime(closed_at)<=datetime(?,'-${DISPLAY_HIDE_DAYS} days'))
    ORDER BY lottery_start_date DESC,campaign_name,campaign_id`)
    .bind(new Date(at).toISOString()).all();
  return rows.results || [];
}

export async function refreshCampaigns(env) {
  const items = [];
  let after = "";
  try {
    do {
      const query = new URLSearchParams({ limit: "100", include_archived: "true" });
      if (after) query.set("after", after);
      const page = await callLedger(env, "reader", `/api/v1/campaigns?${query}`);
      items.push(...(page.items || []));
      after = page.next_cursor || "";
    } while (after);
    const refreshedAt = now();
    for (let start = 0; start < items.length; start += 40) {
      await env.DB.batch(items.slice(start, start + 40).map(item => env.DB.prepare(`INSERT INTO vault_campaigns
        (campaign_id,campaign_name,lottery_start_date,status,is_archived,current_winner_count,final_winner_count,final_account_count,last_refreshed_at,closed_at)
        VALUES (?,?,?,?,?,?,?,?,?,CASE WHEN ?='closed' THEN ? ELSE NULL END) ON CONFLICT(campaign_id) DO UPDATE SET
        campaign_name=excluded.campaign_name,lottery_start_date=excluded.lottery_start_date,status=excluded.status,
        is_archived=excluded.is_archived,current_winner_count=excluded.current_winner_count,
        final_winner_count=excluded.final_winner_count,final_account_count=excluded.final_account_count,
        last_refreshed_at=excluded.last_refreshed_at,
        closed_at=CASE
          WHEN excluded.status='closed' AND vault_campaigns.status<>'closed' THEN excluded.last_refreshed_at
          WHEN excluded.status='closed' THEN COALESCE(vault_campaigns.closed_at,excluded.last_refreshed_at)
          ELSE NULL END`)
        .bind(item.campaign_id, item.campaign_name, item.lottery_start_date, item.status, item.is_archived ? 1 : 0,
          item.current_winner_count ?? null, item.final_winner_count ?? null, item.final_account_count ?? null, refreshedAt,
          item.status, refreshedAt)));
    }
    return { campaigns: (await cachedCampaigns(env)).map(campaign => ({ ...campaign, is_archived: Boolean(campaign.is_archived) })), stale: false };
  } catch (error) {
    const cached = await cachedCampaigns(env);
    if (!cached.length) throw error;
    return { campaigns: cached.map(campaign => ({ ...campaign, is_archived: Boolean(campaign.is_archived) })), stale: true,
      warning: error instanceof Error ? error.message : String(error) };
  }
}

async function cardModel(env, cardId) {
  return env.DB.prepare(`SELECT c.id card_id,c.expires_on,p.raw_name,p.normalized_name,p.display_name,p.redeem_place,p.specification
    FROM cards c JOIN product_master p ON p.id=c.product_id WHERE c.id=?`).bind(cardId).first();
}

export async function assignmentPreview(env, cardId, campaignId) {
  const campaign = await env.DB.prepare("SELECT * FROM vault_campaigns WHERE campaign_id=?").bind(campaignId).first();
  if (!campaign || campaign.is_archived) throw new VaultLedgerError("仕分け先キャンペーンが見つかりません", 404, "CAMPAIGN_NOT_FOUND");
  if (!['active', 'closing', 'correcting'].includes(campaign.status)) {
    throw new VaultLedgerError("終了済みキャンペーンへ新規仕分けはできません", 409, "CAMPAIGN_CLOSED");
  }
  const model = await cardModel(env, cardId);
  if (!model) throw new VaultLedgerError("カードが見つかりません", 404, "CARD_NOT_FOUND");
  const key = identityKey(model);
  let exact = await env.DB.prepare("SELECT * FROM ledger_products WHERE campaign_id=? AND identity_key=?")
    .bind(campaignId, key).first();
  if (!exact) {
    const fallback = await env.DB.prepare(`SELECT * FROM ledger_products
      WHERE campaign_id=?
        AND COALESCE(redemption_place,'')=?
        AND COALESCE(product_spec,'')=?
        AND COALESCE(valid_until,'')=?
        AND (
          lower(product_name)=lower(?)
          OR lower(product_name || ' / ' || COALESCE(product_spec,''))=lower(?)
        )
      ORDER BY assigned_at LIMIT 2`)
      .bind(campaignId, model.redeem_place || "", model.specification || "", model.expires_on || "", model.raw_name, model.raw_name).all();
    if ((fallback.results || []).length === 1) exact = fallback.results[0];
  }
  const possibleRows = await env.DB.prepare(`SELECT product_id,product_name,redemption_place,product_spec,valid_until,is_archived
    FROM ledger_products WHERE campaign_id=? AND identity_key<>? AND
    (lower(product_name)=lower(?) OR (COALESCE(redemption_place,'')=? AND COALESCE(product_spec,'')=? AND COALESCE(valid_until,'')=?))
    ORDER BY assigned_at LIMIT 20`).bind(campaignId, key, model.raw_name, model.redeem_place || "", model.specification || "", model.expires_on || "").all();
  const count = await env.DB.prepare(`SELECT COUNT(*) count FROM items i
    WHERE i.card_id=? AND i.status='active' AND NOT EXISTS
    (SELECT 1 FROM item_campaign_assignments a WHERE a.item_id=i.id)`).bind(cardId).first();
  return {
    campaign: { campaign_id: campaign.campaign_id, campaign_name: campaign.campaign_name,
      lottery_start_date: campaign.lottery_start_date, status: campaign.status },
    card: { id: model.card_id, product_name: model.raw_name, display_name: model.display_name,
      redemption_place: model.redeem_place || null, product_spec: model.specification || null,
      valid_until: model.expires_on || null, unassigned_count: Number(count?.count || 0) },
    exact_product: exact || null,
    possible_products: exact ? [] : (possibleRows.results || [])
  };
}

function enqueueProductAndTotals(db, productId, campaignId, occurredAt) {
  const productRecord = `product:${productId}`;
  const totalsRecord = `totals:${campaignId}`;
  return [
    db.prepare(`INSERT INTO ledger_sync_series(source_record_id,current_revision,updated_at) VALUES (?,1,?)
      ON CONFLICT(source_record_id) DO UPDATE SET current_revision=current_revision+1,updated_at=excluded.updated_at`).bind(productRecord, occurredAt),
    db.prepare(`INSERT INTO ledger_outbox(id,source_record_id,source_revision,path,payload_json,status,created_at,updated_at)
      SELECT ?,?,s.current_revision,'/api/v1/products/sync',json_object(
        'source_system',?,'source_record_id',?,'source_revision',s.current_revision,'occurred_at',?,
        'data',json_object('product_id',p.product_id,'campaign_id',p.campaign_id,'product_name',p.product_name,
        'redemption_place',p.redemption_place,'product_spec',p.product_spec,'valid_until',p.valid_until,
        'current_winner_count',(SELECT COUNT(*) FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id WHERE a.product_id=p.product_id AND i.status='active'),
        'assigned_at',p.assigned_at,'is_archived',json(CASE WHEN p.is_archived=1 THEN 'true' ELSE 'false' END))
      ),'pending',?,? FROM ledger_sync_series s JOIN ledger_products p ON p.product_id=? WHERE s.source_record_id=?`)
      .bind(uuid(), productRecord, SOURCE_SYSTEM, productRecord, occurredAt, occurredAt, occurredAt, productId, productRecord),
    db.prepare(`INSERT INTO ledger_sync_series(source_record_id,current_revision,updated_at) VALUES (?,1,?)
      ON CONFLICT(source_record_id) DO UPDATE SET current_revision=current_revision+1,updated_at=excluded.updated_at`).bind(totalsRecord, occurredAt),
    db.prepare(`INSERT INTO ledger_outbox(id,source_record_id,source_revision,path,payload_json,status,created_at,updated_at)
      SELECT ?,?,s.current_revision,'/api/v1/totals/sync',json_object(
        'source_system',?,'source_record_id',?,'source_revision',s.current_revision,'occurred_at',?,
        'data',json_object('campaign_id',?,'current_winner_count',
          (SELECT COUNT(*) FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id WHERE a.campaign_id=? AND i.status='active'))
      ),'pending',?,? FROM ledger_sync_series s WHERE s.source_record_id=?`)
      .bind(uuid(), totalsRecord, SOURCE_SYSTEM, totalsRecord, occurredAt, campaignId, campaignId, occurredAt, occurredAt, totalsRecord)
  ];
}

// The balance judged at assignment time, frozen on the assignment row.
// Only giftee Box analysis carries a balance; anything else stays unknown
// (NULL) instead of being invented. Extraction and rechecks never rewrite it.
const ASSIGNED_AMOUNT_SQL = `CASE
  WHEN json_valid(i.analysis_json)
    AND json_extract(i.analysis_json,'$.site')='giftee_box'
    AND json_extract(i.analysis_json,'$.kind')='box'
    AND json_type(i.analysis_json,'$.balance') IN ('integer','real')
    AND CAST(json_extract(i.analysis_json,'$.balance') AS REAL) >= 0
    AND CAST(json_extract(i.analysis_json,'$.balance') AS REAL) = CAST(json_extract(i.analysis_json,'$.balance') AS INTEGER)
    THEN CAST(json_extract(i.analysis_json,'$.balance') AS INTEGER)
  WHEN json_valid(i.analysis_json)
    AND json_extract(i.analysis_json,'$.site')='giftee_box'
    AND json_extract(i.analysis_json,'$.kind')='box'
    AND json_type(i.analysis_json,'$.balance')='text'
    AND json_extract(i.analysis_json,'$.balance') <> ''
    AND json_extract(i.analysis_json,'$.balance') NOT GLOB '*[^0-9]*'
    THEN CAST(json_extract(i.analysis_json,'$.balance') AS INTEGER)
  ELSE NULL
END`;

// Existing rows refresh until finalized_at is stamped (the WHERE on the
// DO UPDATE). A brand-new row is never created for a month already past
// the finalization cutoff, so late assignments cannot reopen a finalized
// month; that revenue is simply not booked (approved design, 2026-12-11).
export function refreshProductRevenueStatement(db, productId, occurredAt) {
  const amount = `CASE WHEN p.pricing_mode='balance_total' THEN COALESCE(SUM(a.assigned_amount),0)
      WHEN p.unit_price IS NULL THEN NULL ELSE COUNT(*)*p.unit_price END`;
  const changed = `(product_monthly_revenue.winner_count<>excluded.winner_count
      OR product_monthly_revenue.pricing_mode<>excluded.pricing_mode
      OR product_monthly_revenue.unit_price IS NOT excluded.unit_price
      OR product_monthly_revenue.unknown_count<>excluded.unknown_count
      OR product_monthly_revenue.amount IS NOT excluded.amount)`;
  return db.prepare(`INSERT INTO product_monthly_revenue
    (month,campaign_id,product_id,winner_count,pricing_mode,unit_price,unknown_count,amount,source_revision,sync_status,attempts,next_attempt_at,last_error,updated_at)
    SELECT strftime('%Y-%m',datetime(i.received_at,'+9 hours')),a.campaign_id,a.product_id,COUNT(*),p.pricing_mode,
      CASE WHEN p.pricing_mode='balance_total' THEN NULL ELSE p.unit_price END,
      CASE WHEN p.pricing_mode='balance_total'
        THEN COALESCE(SUM(CASE WHEN a.assigned_amount IS NULL THEN 1 ELSE 0 END),0) ELSE 0 END,
      ${amount},
      CASE WHEN (${amount}) IS NULL THEN 0 ELSE 1 END,
      CASE WHEN (${amount}) IS NULL THEN 'unset' ELSE 'pending' END,0,NULL,NULL,?
    FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
    JOIN ledger_products p ON p.product_id=a.product_id
    WHERE a.product_id=? AND i.status='active' AND datetime(i.received_at)>=datetime(?)
      AND (strftime('%Y-%m',datetime(i.received_at,'+9 hours'))>?
        OR EXISTS(SELECT 1 FROM product_monthly_revenue r
          WHERE r.month=strftime('%Y-%m',datetime(i.received_at,'+9 hours')) AND r.product_id=a.product_id))
    GROUP BY strftime('%Y-%m',datetime(i.received_at,'+9 hours')),a.campaign_id,a.product_id,p.pricing_mode,p.unit_price
    ON CONFLICT(month,product_id) DO UPDATE SET
      winner_count=excluded.winner_count,pricing_mode=excluded.pricing_mode,
      unit_price=excluded.unit_price,unknown_count=excluded.unknown_count,amount=excluded.amount,
      source_revision=CASE WHEN excluded.amount IS NOT NULL AND ${changed}
        THEN product_monthly_revenue.source_revision+1 ELSE product_monthly_revenue.source_revision END,
      sync_status=CASE WHEN excluded.amount IS NULL THEN 'unset' WHEN ${changed}
        THEN 'pending' ELSE product_monthly_revenue.sync_status END,
      attempts=CASE WHEN ${changed} THEN 0 ELSE product_monthly_revenue.attempts END,
      next_attempt_at=CASE WHEN ${changed} THEN NULL ELSE product_monthly_revenue.next_attempt_at END,
      last_error=CASE WHEN ${changed} THEN NULL ELSE product_monthly_revenue.last_error END,
      updated_at=excluded.updated_at
    WHERE product_monthly_revenue.finalized_at IS NULL`)
    .bind(occurredAt, productId, REVENUE_START_UTC, revenueFinalizeCutoffMonth());
}

function enqueueTotalsOnly(db, campaignId, occurredAt, outboxId) {
  const record = `totals:${campaignId}`;
  return [
    db.prepare(`INSERT INTO ledger_sync_series(source_record_id,current_revision,updated_at) VALUES (?,1,?)
      ON CONFLICT(source_record_id) DO UPDATE SET current_revision=current_revision+1,updated_at=excluded.updated_at`).bind(record, occurredAt),
    db.prepare(`INSERT INTO ledger_outbox(id,source_record_id,source_revision,path,payload_json,status,created_at,updated_at)
      SELECT ?,?,s.current_revision,'/api/v1/totals/sync',json_object(
        'source_system',?,'source_record_id',?,'source_revision',s.current_revision,'occurred_at',?,
        'data',json_object('campaign_id',?,'current_winner_count',
          (SELECT COUNT(*) FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
            WHERE a.campaign_id=? AND i.status='active'))
      ),'pending',?,? FROM ledger_sync_series s WHERE s.source_record_id=?`)
      .bind(outboxId, record, SOURCE_SYSTEM, record, occurredAt, campaignId, campaignId, occurredAt, occurredAt, record)
  ];
}

export async function assignCardToCampaign(env, cardId, campaignId, choice = {}) {
  const preview = await assignmentPreview(env, cardId, campaignId);
  if (!preview.card.unassigned_count) throw new VaultLedgerError("このカードに未仕分けURLはありません", 409, "NO_UNASSIGNED_ITEMS");
  let product = preview.exact_product;
  if (choice.product_id) {
    product = await env.DB.prepare("SELECT * FROM ledger_products WHERE product_id=? AND campaign_id=?")
      .bind(choice.product_id, campaignId).first();
    if (!product) throw new VaultLedgerError("選択した既存商品が見つかりません", 404, "PRODUCT_NOT_FOUND");
    if (preview.exact_product && product.product_id !== preview.exact_product.product_id) {
      throw new VaultLedgerError("完全一致の商品があるため、別の商品へ統合できません", 409, "EXACT_PRODUCT_EXISTS");
    }
  } else if (!product && preview.possible_products.length && choice.create_separate !== true) {
    throw new VaultLedgerError("似ている商品があります。同一商品か別商品かを選択してください", 409, "PRODUCT_DECISION_REQUIRED", {
      possible_products: preview.possible_products
    });
  }
  if (product && choice.create_separate === true && preview.exact_product) {
    throw new VaultLedgerError("完全一致の商品は別商品として重複登録できません", 409, "EXACT_PRODUCT_EXISTS");
  }
  const occurredAt = now();
  const statements = [];
  if (!product) {
    const model = await cardModel(env, cardId);
    const productId = uuid();
    statements.push(env.DB.prepare(`INSERT INTO ledger_products
      (product_id,campaign_id,card_id,product_name,redemption_place,product_spec,valid_until,identity_key,assigned_at,is_archived,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,0,?,?)`).bind(productId, campaignId, cardId, model.raw_name,
      model.redeem_place || null, model.specification || null, model.expires_on || null, identityKey(model), occurredAt, occurredAt, occurredAt));
    product = { product_id: productId };
  } else {
    // Reassignment retains the old product identity to preserve history and the
    // campaign/identity UNIQUE constraint. Reusing it must also restore its
    // visibility, regardless of exact, legacy-name or explicit selection.
    // Do not move any existing assignments back from another campaign.
    statements.push(env.DB.prepare(`UPDATE ledger_products SET is_archived=0,updated_at=?
      WHERE product_id=? AND campaign_id=? AND is_archived=1`)
      .bind(occurredAt,product.product_id,campaignId));
  }
  const assignmentStatementIndex = statements.length;
  statements.push(env.DB.prepare(`INSERT OR IGNORE INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at,assigned_amount)
    SELECT i.id,?,?,?,${ASSIGNED_AMOUNT_SQL} FROM items i WHERE i.card_id=? AND i.status='active'
    AND NOT EXISTS(SELECT 1 FROM item_campaign_assignments a WHERE a.item_id=i.id)`)
    .bind(campaignId, product.product_id, occurredAt, cardId));
  statements.push(...enqueueProductAndTotals(env.DB, product.product_id, campaignId, occurredAt));
  statements.push(refreshProductRevenueStatement(env.DB, product.product_id, occurredAt));
  const results = await env.DB.batch(statements);
  // Report rows added by this request, not the destination's lifetime total.
  const assignedCount = Number(results[assignmentStatementIndex].meta.changes || 0);
  return { product_id: product.product_id, campaign_id: campaignId, assigned_count: assignedCount,
    reused: Boolean(preview.exact_product || choice.product_id) };
}

// A single-win operation owns a frozen list of item IDs. The guard, product,
// assignments, projections and receipt commit together; later arrivals remain
// in sorting and retries never add a second product or projection revision.
export async function assignSingleWinToCampaign(env, operation) {
  if (operation.completed_at) return;
  const model = JSON.parse(operation.product_json), ids = JSON.parse(operation.item_ids_json);
  const cardId = operation.card_id, source = operation.intake_source, campaignId = operation.campaign_id;
  const productId = operation.product_id, occurredAt = now();
  const eligible = `i.card_id=? AND i.intake_source=? AND i.status='active'
    AND i.id IN (SELECT value FROM json_each(?))
    AND NOT EXISTS(SELECT 1 FROM item_campaign_assignments a WHERE a.item_id=i.id)
    AND NOT EXISTS(SELECT 1 FROM tiktok_video_links v WHERE v.item_id=i.id)`;
  const statements = [
    env.DB.prepare(`UPDATE vault_single_wins SET checked=CASE WHEN completed_at IS NULL AND invalidated_at IS NULL AND campaign_id=?
      AND (SELECT COUNT(*) FROM items i WHERE ${eligible})=?
      AND EXISTS(SELECT 1 FROM cards c JOIN product_master p ON p.id=c.product_id WHERE c.id=? AND c.intake_source=?
        AND c.product_id=? AND c.expires_on=? AND p.raw_name=? AND p.normalized_name=? AND p.display_name=?
        AND p.redeem_place=? AND p.specification=?)
      AND EXISTS(SELECT 1 FROM vault_campaigns c WHERE c.campaign_id=? AND c.is_archived=0 AND c.status IN ('active','closing'))
      THEN 1 ELSE 0 END WHERE request_id=?`)
      .bind(campaignId,cardId,source,operation.item_ids_json,ids.length,cardId,source,
        model.master_id,model.expires_on,model.raw_name,model.normalized_name,model.display_name,model.redeem_place,model.specification,
        campaignId,operation.request_id),
    env.DB.prepare(`INSERT INTO ledger_products
      (product_id,campaign_id,card_id,product_name,redemption_place,product_spec,valid_until,identity_key,assigned_at,is_archived,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,0,?,?)`).bind(productId,campaignId,cardId,model.raw_name,
        model.redeem_place || null,model.specification || null,model.expires_on || null,identityKey(model),occurredAt,occurredAt,occurredAt),
    env.DB.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at,assigned_amount)
      SELECT i.id,?,?,?,${ASSIGNED_AMOUNT_SQL} FROM items i WHERE ${eligible}`)
      .bind(campaignId,productId,occurredAt,cardId,source,operation.item_ids_json),
    ...enqueueProductAndTotals(env.DB,productId,campaignId,occurredAt),
    refreshProductRevenueStatement(env.DB,productId,occurredAt),
    env.DB.prepare("INSERT INTO audit_log(id,item_id,action,detail) VALUES (?,NULL,'single_win_registered',?)")
      .bind(`single-win:${operation.request_id}`,JSON.stringify({requestId:operation.request_id,cardId,source,campaignId,productId,count:ids.length})),
    env.DB.prepare('UPDATE vault_single_wins SET assigned_count=?,completed_at=? WHERE request_id=?')
      .bind(ids.length,occurredAt,operation.request_id)
  ];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    // Another retry may have committed while this request was in flight.
    const current = await env.DB.prepare('SELECT completed_at FROM vault_single_wins WHERE request_id=?').bind(operation.request_id).first();
    if (current?.completed_at) return;
    if (/CHECK constraint failed.*checked|CHECK constraint failed.*vault_single_wins/.test(String(error?.message || error)))
      throw new VaultLedgerError('商品や登録対象が更新されています。対象を再確認してください。',409,'SINGLE_WIN_PREVIEW_CHANGED');
    throw error;
  }
}

export async function reassignmentPreview(env, productId, destinationCampaignId) {
  const source = await env.DB.prepare(`SELECT p.*,c.status campaign_status,c.campaign_name,c.lottery_start_date
    FROM ledger_products p LEFT JOIN vault_campaigns c ON c.campaign_id=p.campaign_id WHERE p.product_id=?`)
    .bind(productId).first();
  if (!source || source.is_archived) throw new VaultLedgerError("移動元カードが見つかりません", 404, "PRODUCT_NOT_FOUND");
  if (!["active","closing","correcting"].includes(source.campaign_status)) {
    throw new VaultLedgerError("終了済みキャンペーンは、先に訂正手続きを行ってください", 409, "SOURCE_CAMPAIGN_CLOSED");
  }
  const destination = await env.DB.prepare("SELECT * FROM vault_campaigns WHERE campaign_id=?")
    .bind(destinationCampaignId).first();
  if (!destination || destination.is_archived) throw new VaultLedgerError("移動先キャンペーンが見つかりません", 404, "CAMPAIGN_NOT_FOUND");
  if (!["active","closing","correcting"].includes(destination.status)) {
    throw new VaultLedgerError("終了済みキャンペーンへは移動できません", 409, "DESTINATION_CAMPAIGN_CLOSED");
  }
  if (source.campaign_id === destinationCampaignId) throw new VaultLedgerError("現在と同じキャンペーンです", 409, "SAME_CAMPAIGN");
  const pending = await env.DB.prepare("SELECT id FROM export_batches WHERE status='pending' LIMIT 1").first();
  if (pending) throw new VaultLedgerError("進行中の一括抽出を完了またはキャンセルしてください", 409, "EXPORT_BATCH_PENDING");
  const stats = await env.DB.prepare(`SELECT COUNT(*) total_count,
    COALESCE(SUM(CASE WHEN i.status='active' THEN 1 ELSE 0 END),0) active_count,
    COALESCE(SUM(CASE WHEN a.exported_at IS NOT NULL THEN 1 ELSE 0 END),0) exported_count
    FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id WHERE a.product_id=?`)
    .bind(productId).first();
  if (!Number(stats?.total_count)) throw new VaultLedgerError("移動できる当選データがありません", 409, "NO_ASSIGNMENTS");
  const existing = await env.DB.prepare("SELECT * FROM ledger_products WHERE campaign_id=? AND identity_key=?")
    .bind(destinationCampaignId, source.identity_key).first();
  if (existing && (existing.is_archived || existing.card_id !== source.card_id ||
    existing.output_method !== source.output_method || existing.unit_price !== source.unit_price ||
    existing.pricing_mode !== source.pricing_mode ||
    existing.show_in_permanent !== source.show_in_permanent)) {
    throw new VaultLedgerError("移動先に設定の異なる同一商品があります。商品設定と重複登録を確認してください", 409, "DESTINATION_PRODUCT_CONFLICT");
  }
  const finalized = await env.DB.prepare(`SELECT product_id,month FROM product_monthly_revenue
    WHERE product_id IN (?,?) AND finalized_at IS NOT NULL LIMIT 1`)
    .bind(productId, existing?.product_id || productId).first();
  if (finalized) throw new VaultLedgerError("収益確定済みのカードは移動できません。訂正手続きで対応してください", 409, "REVENUE_FINALIZED");
  const previewKey = JSON.stringify([productId,destinationCampaignId,source.updated_at,
    existing?.product_id || "",existing?.updated_at || "",Number(stats.total_count),
    Number(stats.active_count),source.campaign_status,destination.status]);
  return { product_id:productId,from_campaign_id:source.campaign_id,
    from_campaign_name:source.campaign_name,to_campaign_id:destinationCampaignId,
    to_campaign_name:destination.campaign_name,to_lottery_start_date:destination.lottery_start_date,
    target_product_id:existing?.product_id || null,total_count:Number(stats.total_count),
    active_count:Number(stats.active_count),exported_count:Number(stats.exported_count),preview_key:previewKey };
}

export async function reassignWinningProduct(env, productId, destinationCampaignId, expectedPreviewKey) {
  const preview = await reassignmentPreview(env,productId,destinationCampaignId);
  if (preview.preview_key !== expectedPreviewKey) {
    throw new VaultLedgerError("データが更新されています。移動先を再確認してください",409,"REASSIGN_PREVIEW_CHANGED");
  }
  const occurredAt = now();
  const newProductId = preview.target_product_id || uuid();
  const statements = [];
  if (!preview.target_product_id) {
    statements.push(env.DB.prepare(`INSERT INTO ledger_products
      (product_id,campaign_id,card_id,product_name,redemption_place,product_spec,valid_until,
      identity_key,assigned_at,output_method,show_in_permanent,unit_price,pricing_mode,balance_total_auto,is_archived,created_at,updated_at)
      SELECT ?,?,card_id,product_name,redemption_place,product_spec,valid_until,identity_key,?,
      output_method,show_in_permanent,unit_price,pricing_mode,balance_total_auto,0,?,? FROM ledger_products
      WHERE product_id=? AND is_archived=0`)
      .bind(newProductId,destinationCampaignId,occurredAt,occurredAt,occurredAt,productId));
  }
  const assignmentStatementIndex = statements.length;
  statements.push(env.DB.prepare("UPDATE item_campaign_assignments SET campaign_id=?,product_id=? WHERE product_id=?")
    .bind(destinationCampaignId,newProductId,productId));
  statements.push(env.DB.prepare("UPDATE ledger_products SET is_archived=1,updated_at=? WHERE product_id=?")
    .bind(occurredAt,productId));
  statements.push(...enqueueProductAndTotals(env.DB,productId,preview.from_campaign_id,occurredAt));
  statements.push(...enqueueProductAndTotals(env.DB,newProductId,destinationCampaignId,occurredAt));
  statements.push(env.DB.prepare(`UPDATE product_monthly_revenue
    SET winner_count=0,unknown_count=0,
      amount=CASE WHEN pricing_mode='balance_total' THEN 0 WHEN unit_price IS NULL THEN NULL ELSE 0 END,
      source_revision=CASE WHEN amount IS NULL THEN source_revision ELSE source_revision+1 END,
      sync_status=CASE WHEN amount IS NULL THEN 'unset' ELSE 'pending' END,
      attempts=0,next_attempt_at=NULL,last_error=NULL,updated_at=?
    WHERE product_id=? AND finalized_at IS NULL`).bind(occurredAt,productId));
  statements.push(refreshProductRevenueStatement(env.DB,newProductId,occurredAt));
  statements.push(env.DB.prepare("INSERT INTO audit_log (id,item_id,action,detail) VALUES (?,NULL,?,?)")
    .bind(uuid(),"campaign_reassigned",JSON.stringify({
      from_product_id:productId,to_product_id:newProductId,from_campaign_id:preview.from_campaign_id,
      to_campaign_id:destinationCampaignId,count:preview.total_count,occurred_at:occurredAt
    })));
  const results = await env.DB.batch(statements);
  const movedCount = Number(results[assignmentStatementIndex]?.meta?.changes || 0);
  return { from_product_id:productId,product_id:newProductId,from_campaign_id:preview.from_campaign_id,
    campaign_id:destinationCampaignId,moved_count:movedCount,exported_count:preview.exported_count,
    reused:Boolean(preview.target_product_id) };
}

export async function cardAssignments(env) {
  const rows = await env.DB.prepare(`SELECT p.*,i.card_id,c.campaign_name,c.lottery_start_date,c.status campaign_status,
    MAX(a.assigned_at) last_assigned_at,
    (SELECT COUNT(*) FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
      WHERE a.product_id=p.product_id AND i.status='active') current_winner_count,
    (SELECT o.status FROM ledger_outbox o WHERE o.source_record_id='product:'||p.product_id
      ORDER BY o.source_revision DESC LIMIT 1) sync_status,
    (SELECT o.last_error FROM ledger_outbox o WHERE o.source_record_id='product:'||p.product_id
      ORDER BY o.source_revision DESC LIMIT 1) sync_error
    FROM ledger_products p JOIN item_campaign_assignments a ON a.product_id=p.product_id
    JOIN items i ON i.id=a.item_id LEFT JOIN vault_campaigns c ON c.campaign_id=p.campaign_id
    GROUP BY i.card_id,p.product_id ORDER BY last_assigned_at DESC`).all();
  const byCard = new Map();
  for (const row of rows.results || []) {
    const list = byCard.get(row.card_id) || [];
    list.push({ ...row, is_archived: Boolean(row.is_archived) });
    byCard.set(row.card_id, list);
  }
  return byCard;
}

export async function enrichCards(env, cards) {
  if (!cards.length) return cards;
  const assignments = await cardAssignments(env);
  const rows = await env.DB.prepare(`SELECT i.card_id,COUNT(*) count FROM items i
    WHERE i.card_id IS NOT NULL AND i.status='active'
      AND NOT EXISTS(SELECT 1 FROM item_campaign_assignments a WHERE a.item_id=i.id)
    GROUP BY i.card_id`).all();
  const unassignedCounts = new Map((rows.results || []).map(row => [row.card_id, Number(row.count || 0)]));
  for (const card of cards) {
    card.unassigned_count = unassignedCounts.get(card.id) || 0;
    card.assignments = assignments.get(card.id) || [];
  }
  return cards;
}

async function updateOutboxFailure(env, row, error) {
  const attempts = Number(row.attempts || 0) + 1;
  const retryable = retryableLedgerError(error);
  const delay = RETRY_SECONDS[Math.min(attempts - 1, RETRY_SECONDS.length - 1)];
  const nextAttempt = retryable ? new Date(Date.now() + delay * 1000).toISOString() : null;
  const message = `${error.code || "LEDGER_ERROR"}: ${error.message || String(error)}`.slice(0, 500);
  await env.DB.prepare(`UPDATE ledger_outbox SET status='failed',attempts=?,next_attempt_at=?,last_error=?,updated_at=? WHERE id=?`)
    .bind(attempts, nextAttempt, message, now(), row.id).run();
  return { id: row.id, ok: false, retryable: Boolean(nextAttempt), error: message };
}

export async function processOutbox(env, options = {}) {
  const limit = Math.min(50, Math.max(1, Number(options.limit || 25)));
  const dueAt = now();
  const due = options.id
    ? await env.DB.prepare(`SELECT * FROM ledger_outbox WHERE id=? AND
      (status='pending' OR (status='failed' AND next_attempt_at IS NOT NULL AND next_attempt_at<=?))`).bind(options.id,dueAt).all()
    : await env.DB.prepare(`SELECT * FROM ledger_outbox AS current WHERE
      (status='pending' OR (status='failed' AND next_attempt_at IS NOT NULL AND next_attempt_at<=?))
      AND NOT EXISTS(SELECT 1 FROM ledger_outbox AS prior
        WHERE prior.source_record_id=current.source_record_id AND prior.source_revision<current.source_revision
        AND prior.status='failed' AND (prior.next_attempt_at IS NULL OR prior.next_attempt_at>?))
      ORDER BY created_at,source_revision LIMIT ?`).bind(dueAt,dueAt,limit).all();
  const results = [];
  const blocked = new Set();
  for (const row of due.results || []) {
    if (blocked.has(row.source_record_id)) continue;
    const prior = await env.DB.prepare(`SELECT 1 blocked FROM ledger_outbox WHERE source_record_id=? AND source_revision<? AND status!='sent' LIMIT 1`)
      .bind(row.source_record_id, row.source_revision).first();
    if (prior) { blocked.add(row.source_record_id); continue; }
    try {
      const payload = JSON.parse(row.payload_json);
      const response = await callLedger(env, "vault", row.path, { method: row.method, body: payload });
      await env.DB.prepare(`UPDATE ledger_outbox SET status='sent',attempts=attempts+1,next_attempt_at=NULL,last_error=NULL,
        ledger_result=?,sent_at=?,updated_at=? WHERE id=?`).bind(response.result || "applied", now(), now(), row.id).run();
      results.push({ id: row.id, ok: true, result: response.result || "applied" });
    } catch (error) {
      results.push(await updateOutboxFailure(env, row, error));
      blocked.add(row.source_record_id);
    }
  }
  return { attempted: results.length, results };
}

export async function outboxStatus(env) {
  const counts = await env.DB.prepare(`SELECT
    SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) pending,
    SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed,
    SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) sent FROM ledger_outbox`).first();
  const errors = await env.DB.prepare(`SELECT id,source_record_id,source_revision,last_error,next_attempt_at,updated_at
    FROM ledger_outbox WHERE status='failed' ORDER BY updated_at DESC LIMIT 20`).all();
  return { pending: Number(counts?.pending || 0), failed: Number(counts?.failed || 0), sent: Number(counts?.sent || 0), errors: errors.results || [] };
}

export async function retryOutbox(env) {
  await env.DB.prepare("UPDATE ledger_outbox SET status='pending',next_attempt_at=NULL,updated_at=? WHERE status='failed'").bind(now()).run();
  return processOutbox(env, { limit: 50 });
}


// Switching the extraction method of a newly created card to e-raberu Pay
// also switches pricing to the frozen balance total, but only when every
// assigned item actually has a judged balance. Products that already existed
// when balance-total pricing arrived keep unit pricing until switched by hand,
// so their recorded revenue never changes behind the user's back.
export async function applyOutputMethodPricing(env, productId, method) {
  const model = await env.DB.prepare(
    "SELECT pricing_mode,balance_total_auto FROM ledger_products WHERE product_id=?").bind(productId).first();
  if (!model || !model.balance_total_auto) return model?.pricing_mode || 'unit_price';
  let mode = 'unit_price';
  if (method === 'wallet') {
    const stats = await env.DB.prepare(`SELECT COUNT(*) total,
      COALESCE(SUM(CASE WHEN a.assigned_amount IS NULL THEN 1 ELSE 0 END),0) unknown_count
      FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
      WHERE a.product_id=? AND i.status='active'`).bind(productId).first();
    if (Number(stats?.total) > 0 && Number(stats.unknown_count) === 0) mode = 'balance_total';
  }
  if (mode !== model.pricing_mode) {
    const occurredAt = now();
    await env.DB.batch([
      env.DB.prepare("UPDATE ledger_products SET pricing_mode=?,updated_at=? WHERE product_id=?")
        .bind(mode, occurredAt, productId),
      refreshProductRevenueStatement(env.DB, productId, occurredAt)
    ]);
  }
  return mode;
}

export async function setPricingMode(env, productId, mode) {
  if (!['unit_price','balance_total'].includes(mode)) {
    throw new VaultLedgerError("金額方式が不正です", 400, "INVALID_PRICING_MODE");
  }
  const model = await env.DB.prepare(
    "SELECT product_id,output_method,pricing_mode FROM ledger_products WHERE product_id=?").bind(productId).first();
  if (!model) throw new VaultLedgerError("当選カードが見つかりません", 404, "PRODUCT_NOT_FOUND");
  if (mode === 'balance_total' && model.output_method !== 'wallet') {
    throw new VaultLedgerError("残高合計方式は抽出方法がえらべるPayのカードだけ使えます", 409, "BALANCE_TOTAL_REQUIRES_WALLET");
  }
  const occurredAt = now();
  const statements = [];
  if (mode === 'balance_total') {
    // Cards assigned before assigned_amount existed get the stored judged
    // balance frozen now; already-frozen amounts are never overwritten.
    statements.push(env.DB.prepare(`UPDATE item_campaign_assignments SET assigned_amount=(
      SELECT ${ASSIGNED_AMOUNT_SQL} FROM items i WHERE i.id=item_campaign_assignments.item_id)
      WHERE product_id=? AND assigned_amount IS NULL`).bind(productId));
  }
  statements.push(env.DB.prepare(
    "UPDATE ledger_products SET pricing_mode=?,balance_total_auto=0,updated_at=? WHERE product_id=?")
    .bind(mode, occurredAt, productId));
  statements.push(refreshProductRevenueStatement(env.DB, productId, occurredAt));
  await env.DB.batch(statements);
  if (mode === 'balance_total') {
    const known = await env.DB.prepare(`SELECT COUNT(*) count FROM item_campaign_assignments a
      JOIN items i ON i.id=a.item_id
      WHERE a.product_id=? AND i.status='active' AND a.assigned_amount IS NOT NULL`).bind(productId).first();
    if (!Number(known?.count)) {
      // Nothing could be judged: revert instead of zeroing the revenue.
      await env.DB.batch([
        env.DB.prepare("UPDATE ledger_products SET pricing_mode=?,updated_at=? WHERE product_id=?")
          .bind(model.pricing_mode, now(), productId),
        refreshProductRevenueStatement(env.DB, productId, now())
      ]);
      throw new VaultLedgerError("残高を判定できるURLがありません", 409, "NO_JUDGED_BALANCE");
    }
  }
  return { product_id: productId, pricing_mode: mode };
}

export async function amountBreakdown(env, productId) {
  const model = await env.DB.prepare(`SELECT product_id,product_name,pricing_mode,output_method
    FROM ledger_products WHERE product_id=?`).bind(productId).first();
  if (!model) throw new VaultLedgerError("当選カードが見つかりません", 404, "PRODUCT_NOT_FOUND");
  const rows = await env.DB.prepare(`SELECT a.assigned_amount amount,COUNT(*) count,
      COALESCE(SUM(CASE WHEN a.exported_at IS NOT NULL THEN 1 ELSE 0 END),0) exported_count,
      COALESCE(SUM(CASE WHEN a.exported_at IS NULL THEN 1 ELSE 0 END),0) unexported_count
    FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
    WHERE a.product_id=? AND i.status='active'
    GROUP BY a.assigned_amount
    ORDER BY CASE WHEN a.assigned_amount IS NULL THEN 1 ELSE 0 END,a.assigned_amount DESC`)
    .bind(productId).all();
  const breakdown = (rows.results || []).map(row => ({
    amount: row.amount === null ? null : Number(row.amount),
    count: Number(row.count),
    subtotal: row.amount === null ? null : Number(row.amount) * Number(row.count),
    exported_count: Number(row.exported_count),
    unexported_count: Number(row.unexported_count)
  }));
  return {
    product_id: productId,
    pricing_mode: model.pricing_mode,
    total_count: breakdown.reduce((sum, row) => sum + row.count, 0),
    total_amount: breakdown.reduce((sum, row) => sum + (row.subtotal || 0), 0),
    unknown_count: breakdown.find(row => row.amount === null)?.count || 0,
    breakdown
  };
}

export async function setUnitPrice(env, productId, value) {
  const unitPrice = value;
  if (typeof unitPrice !== 'number' || !Number.isSafeInteger(unitPrice) || unitPrice < 0) {
    throw new VaultLedgerError("単価は0円以上の整数で入力してください", 400, "INVALID_UNIT_PRICE");
  }
  const model = await env.DB.prepare("SELECT product_id,pricing_mode FROM ledger_products WHERE product_id=?").bind(productId).first();
  if (!model) throw new VaultLedgerError("当選カードが見つかりません", 404, "PRODUCT_NOT_FOUND");
  if (model.pricing_mode === 'balance_total') {
    throw new VaultLedgerError("残高合計方式では単価を使いません", 409, "BALANCE_TOTAL_PRICING");
  }
  const occurredAt = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE ledger_products SET unit_price=?,updated_at=? WHERE product_id=?").bind(unitPrice, occurredAt, productId),
    refreshProductRevenueStatement(env.DB, productId, occurredAt)
  ]);
  const rows = await env.DB.prepare(`SELECT month,winner_count,pricing_mode,unit_price,unknown_count,amount,source_revision,sync_status,finalized_at
    FROM product_monthly_revenue WHERE product_id=? ORDER BY month`).bind(productId).all();
  return { product_id: productId, unit_price: unitPrice, months: rows.results || [] };
}

async function revenueFailure(env, row, error) {
  const attempts = Number(row.attempts || 0) + 1;
  const retryable = retryableLedgerError(error);
  const delay = RETRY_SECONDS[Math.min(attempts - 1, RETRY_SECONDS.length - 1)];
  const nextAttempt = retryable ? new Date(Date.now() + delay * 1000).toISOString() : null;
  const message = `${error.code || "LEDGER_ERROR"}: ${error.message || String(error)}`.slice(0, 500);
  await env.DB.prepare(`UPDATE product_monthly_revenue SET sync_status='failed',attempts=?,next_attempt_at=?,last_error=?
    WHERE month=? AND product_id=? AND source_revision=?`).bind(attempts,nextAttempt,message,row.month,row.product_id,row.source_revision).run();
  return { month:row.month, product_id:row.product_id, ok:false, retryable:Boolean(nextAttempt), error:message };
}

export async function processRevenueOutbox(env, options = {}) {
  const limit = Math.min(50, Math.max(1, Number(options.limit || 20)));
  const due = options.productId
    ? await env.DB.prepare(`SELECT * FROM product_monthly_revenue WHERE product_id=? AND amount IS NOT NULL
        AND (sync_status='pending' OR (sync_status='failed' AND next_attempt_at IS NOT NULL AND next_attempt_at<=?))
        ORDER BY month LIMIT ?`).bind(options.productId,now(),limit).all()
    : await env.DB.prepare(`SELECT * FROM product_monthly_revenue WHERE amount IS NOT NULL
        AND (sync_status='pending' OR (sync_status='failed' AND next_attempt_at IS NOT NULL AND next_attempt_at<=?))
        ORDER BY updated_at LIMIT ?`).bind(now(),limit).all();
  const results=[];
  for (const row of due.results || []) {
    const sourceRecordId=`revenue:${row.month}:${row.product_id}`;
    const payload={source_system:SOURCE_SYSTEM,source_record_id:sourceRecordId,source_revision:Number(row.source_revision),
      occurred_at:row.updated_at,data:{month:row.month,campaign_id:row.campaign_id,product_id:row.product_id,
        winner_count:Number(row.winner_count),pricing_mode:row.pricing_mode || 'unit_price',
        unit_price:row.unit_price === null ? null : Number(row.unit_price),
        unknown_count:Number(row.unknown_count || 0),amount:Number(row.amount)}};
    try {
      const response=await callLedger(env,"vault","/api/v1/revenue/products/sync",{method:"POST",body:payload});
      await env.DB.prepare(`UPDATE product_monthly_revenue SET sync_status='sent',attempts=attempts+1,next_attempt_at=NULL,
        last_error=NULL,last_synced_at=? WHERE month=? AND product_id=? AND source_revision=?`)
        .bind(now(),row.month,row.product_id,row.source_revision).run();
      results.push({month:row.month,product_id:row.product_id,ok:true,result:response.result||"applied"});
    } catch (error) { results.push(await revenueFailure(env,row,error)); }
  }
  return {attempted:results.length,results};
}

export async function ensureCampaignTotals(env, campaignId) {
  const campaign = await env.DB.prepare("SELECT status FROM vault_campaigns WHERE campaign_id=?").bind(campaignId).first();
  if (!campaign) throw new VaultLedgerError("キャンペーンが見つかりません", 404, "CAMPAIGN_NOT_FOUND");
  const record = `totals:${campaignId}`;
  let latest = await env.DB.prepare(`SELECT * FROM ledger_outbox WHERE source_record_id=?
    ORDER BY source_revision DESC LIMIT 1`).bind(record).first();
  if (!latest) {
    const outboxId = uuid();
    const occurredAt = now();
    await env.DB.batch(enqueueTotalsOnly(env.DB, campaignId, occurredAt, outboxId));
    latest = await env.DB.prepare("SELECT * FROM ledger_outbox WHERE id=?").bind(outboxId).first();
  }
  if (latest?.status !== "sent") {
    await env.DB.prepare("UPDATE ledger_outbox SET status='pending',next_attempt_at=NULL,updated_at=? WHERE id=?")
      .bind(now(), latest.id).run();
    const delivery = await processOutbox(env, { id: latest.id });
    if (!delivery.results[0]?.ok) {
      const failure = delivery.results[0];
      const message = failure?.retryable
        ? "当選数を中央管理台帳へ同期できませんでした。自動再送します"
        : failure
          ? "当選数の同期内容を確認してください。このエラーは自動再送しません"
          : "先行する同期が完了していません。同期状況を確認してください";
      throw new VaultLedgerError(message, 503,
        "TOTALS_SYNC_PENDING", { delivery: delivery.results[0] || null });
    }
  }
  return { campaign_id: campaignId, ready: true };
}

export async function unexportedActiveCount(env, campaignId) {
  const row = await env.DB.prepare(`SELECT COUNT(*) count FROM item_campaign_assignments a
    JOIN items i ON i.id=a.item_id
    WHERE a.campaign_id=? AND a.exported_at IS NULL AND i.status='active'`)
    .bind(campaignId).first();
  return Number(row?.count || 0);
}

export async function closePreview(env, campaignId) {
  // A campaign with unexported items cannot be closed (approved
  // 2026-12-11); unpriced products do not block closing. Checked before
  // the totals sync so a refused close has no side effects.
  const unexported = await unexportedActiveCount(env, campaignId);
  if (unexported > 0) {
    throw new VaultLedgerError(
      `未抽出が${unexported.toLocaleString("ja-JP")}件残っているため終了できません。抽出を完了してから終了してください`,
      409, "UNEXPORTED_ITEMS_REMAIN", { unexported_count: unexported });
  }
  await ensureCampaignTotals(env, campaignId);
  return callLedger(env, "vault", `/api/v1/campaigns/${encodeURIComponent(campaignId)}/close-preview`);
}

async function enqueueLifecycle(env, campaignId, path, data) {
  const record = `lifecycle:${campaignId}`;
  const occurredAt = now();
  const outboxId = uuid();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO ledger_sync_series(source_record_id,current_revision,updated_at) VALUES (?,1,?)
      ON CONFLICT(source_record_id) DO UPDATE SET current_revision=current_revision+1,updated_at=excluded.updated_at`).bind(record, occurredAt),
    env.DB.prepare(`INSERT INTO ledger_outbox(id,source_record_id,source_revision,path,payload_json,status,created_at,updated_at)
      SELECT ?,?,current_revision,?,json_object('source_system',?,'source_record_id',?,
        'source_revision',current_revision,'occurred_at',?,'data',json(?)),'pending',?,?
      FROM ledger_sync_series WHERE source_record_id=?`).bind(outboxId, record, path, SOURCE_SYSTEM, record,
      occurredAt, JSON.stringify(data), occurredAt, occurredAt, record)
  ]);
  return outboxId;
}

export async function closeCampaign(env, campaignId, acceptMismatch) {
  const preview = await closePreview(env, campaignId);
  if (preview.has_mismatch && acceptMismatch !== true) {
    throw new VaultLedgerError("総当選数と商品別合計に差分があります", 409, "MISMATCH_CONFIRMATION_REQUIRED", preview);
  }
  const outboxId = await enqueueLifecycle(env, campaignId, `/api/v1/campaigns/${campaignId}/close`, {
    preview_token: preview.preview_token,
    final_winner_count: preview.final_winner_count,
    products: (preview.products || []).map(product => ({ product_id: product.product_id, final_winner_count: product.final_winner_count })),
    confirm: true,
    accept_mismatch: acceptMismatch === true
  });
  const delivery = await processOutbox(env, { id: outboxId });
  if (delivery.results[0]?.ok) await refreshCampaigns(env);
  return { preview, delivery: delivery.results[0] || { ok: false } };
}

export async function startCorrection(env, campaignId, reason) {
  const cleanReason = safeText(reason);
  if (!cleanReason || cleanReason.length > 500) throw new VaultLedgerError("訂正理由を入力してください", 400, "INVALID_REASON");
  const campaign = await env.DB.prepare("SELECT status,data_deleted_at FROM vault_campaigns WHERE campaign_id=?").bind(campaignId).first();
  if (campaign?.status !== "closed") throw new VaultLedgerError("終了済みキャンペーンだけ訂正を開始できます", 409, "INVALID_TRANSITION");
  if (campaign.data_deleted_at) throw new VaultLedgerError("データ削除済みのキャンペーンは訂正できません", 409, "CAMPAIGN_DATA_DELETED");
  const outboxId = await enqueueLifecycle(env, campaignId, `/api/v1/campaigns/${campaignId}/corrections`, { reason: cleanReason });
  const delivery = await processOutbox(env, { id: outboxId });
  if (delivery.results[0]?.ok) await refreshCampaigns(env);
  return { delivery: delivery.results[0] || { ok: false } };
}

