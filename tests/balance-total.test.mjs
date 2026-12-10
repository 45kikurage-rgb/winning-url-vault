import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  assignCardToCampaign, amountBreakdown, getRevenueSummary, setPricingMode, setUnitPrice
} from "../src/ledger.js";
import { setOutputMethod, listWinningLists } from "../src/extraction.js";

// Minimal D1 surface over real SQLite, same shape as the mybest fixture.
function runtime(sql) {
  const prepare = query => ({
    bind(...args) {
      return {
        async first() { return sql.prepare(query).get(...args) ?? null; },
        async all() { return { results: sql.prepare(query).all(...args) }; },
        async run() { const r = sql.prepare(query).run(...args); return { meta: { changes: Number(r.changes) } }; },
        _run() { const r = sql.prepare(query).run(...args); return { meta: { changes: Number(r.changes) } }; }
      };
    },
    async first() { return sql.prepare(query).get() ?? null; },
    async all() { return { results: sql.prepare(query).all() }; },
    async run() { const r = sql.prepare(query).run(); return { meta: { changes: Number(r.changes) } }; }
  });
  return {
    DB: {
      prepare,
      async batch(statements) {
        sql.exec("BEGIN");
        try {
          const results = statements.map(statement => statement._run ? statement._run() : statement.run());
          sql.exec("COMMIT");
          return results;
        } catch (error) { sql.exec("ROLLBACK"); throw error; }
      }
    }
  };
}

function fixture() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  sql.exec(`
    INSERT INTO vault_campaigns(campaign_id,campaign_name,lottery_start_date,status,is_archived,last_refreshed_at)
      VALUES ('c1','CP','2026-12-01','active',0,'2026-12-10T00:00:00Z');
    INSERT INTO product_master(id,raw_name,normalized_name,display_name,redeem_place,specification,required_conditions,match_key,created_at,updated_at)
      VALUES ('m1','えらべるPay','えらべるpay','えらべるPay','gifteebox','','{}','m1','2026-12-10','2026-12-10'),
             ('m2','QUOカードPay','quoカードpay','QUOカードPay','quoカードpay','','{}','m2','2026-12-10','2026-12-10');
    INSERT INTO cards(id,product_id,expires_on,created_at)
      VALUES ('card1','m1','2027-01-31','2026-12-10'),
             ('card2','m2','2027-01-31','2026-12-10');
  `);
  const item = sql.prepare(`INSERT INTO items(id,card_id,value,canonical_value,value_type,status,analysis_json,received_at)
    VALUES (?,?,?,?, 'url','active',?,'2026-12-10 01:00:00')`);
  const box = balance => JSON.stringify({ status: "ok", site: "giftee_box", kind: "box", boxCategory: "eraberu_pay", balance, initialBalance: balance });
  item.run("i1", "card1", "https://g4b.giftee.biz/giftee_boxes/a", "https://g4b.giftee.biz/giftee_boxes/a", box(400));
  item.run("i2", "card1", "https://g4b.giftee.biz/giftee_boxes/b", "https://g4b.giftee.biz/giftee_boxes/b", box(100));
  item.run("i3", "card1", "https://g4b.giftee.biz/giftee_boxes/c", "https://g4b.giftee.biz/giftee_boxes/c", box(100));
  item.run("i4", "card2", "https://quo.example/x", "https://quo.example/x", JSON.stringify({ status: "ok", site: "quocardpay", kind: "coupon" }));
  return { sql, env: runtime(sql) };
}

test("振り分け時に残高を固定し、えらべるPay設定で残高合計方式になる", async () => {
  const { sql, env } = fixture();
  const assigned = await assignCardToCampaign(env, "card1", "c1", { create_separate: true });
  assert.equal(assigned.assigned_count, 3);
  const frozen = sql.prepare("SELECT assigned_amount FROM item_campaign_assignments ORDER BY item_id").all()
    .map(row => row.assigned_amount);
  assert.deepEqual(frozen, [400, 100, 100]);

  const method = await setOutputMethod(env, assigned.product_id, "wallet");
  assert.equal(method.pricing_mode, "balance_total");
  const revenue = sql.prepare("SELECT pricing_mode,unit_price,unknown_count,winner_count,amount,sync_status FROM product_monthly_revenue").get();
  assert.deepEqual({ ...revenue }, {
    pricing_mode: "balance_total", unit_price: null, unknown_count: 0,
    winner_count: 3, amount: 600, sync_status: "pending"
  });

  // Extraction/charging drops the live balance to zero; the frozen amount and
  // the revenue total must not move.
  sql.exec(`UPDATE item_campaign_assignments SET exported_at='2026-12-10T02:00:00Z';
    UPDATE items SET analysis_json=json_set(analysis_json,'$.balance',0)`);
  await setPricingMode(env, assigned.product_id, "balance_total");
  assert.equal(sql.prepare("SELECT amount FROM product_monthly_revenue").get().amount, 600);

  const breakdown = await amountBreakdown(env, assigned.product_id);
  assert.equal(breakdown.total_amount, 600);
  assert.equal(breakdown.total_count, 3);
  assert.deepEqual(breakdown.breakdown.map(row => [row.amount, row.count, row.subtotal, row.exported_count]),
    [[400, 1, 400, 1], [100, 2, 200, 2]]);

  const summary = await getRevenueSummary(env, Date.parse("2026-12-10T03:00:00Z"));
  assert.equal(summary.monthly_revenue, 600);
  assert.equal(summary.daily_revenue, 600);
  assert.equal(summary.unpriced_month_count, 0);

  const listed = (await listWinningLists(env)).find(row => row.product_id === assigned.product_id);
  assert.equal(listed.pricing_mode, "balance_total");
  assert.equal(listed.balance_total_amount, 600);
  assert.equal(listed.balance_unknown_count, 0);

  await assert.rejects(setUnitPrice(env, assigned.product_id, 100),
    error => error.code === "BALANCE_TOTAL_PRICING");
});

test("残高が判定できないカードは単価方式のままで、残高合計へ切り替えられない", async () => {
  const { sql, env } = fixture();
  const assigned = await assignCardToCampaign(env, "card2", "c1", { create_separate: true });
  const method = await setOutputMethod(env, assigned.product_id, "wallet");
  assert.equal(method.pricing_mode, "unit_price");
  await assert.rejects(setPricingMode(env, assigned.product_id, "balance_total"),
    error => error.code === "NO_JUDGED_BALANCE");
  assert.equal(sql.prepare("SELECT pricing_mode FROM ledger_products WHERE product_id=?")
    .get(assigned.product_id).pricing_mode, "unit_price");
});

test("migrationは富士薬品だけ再集計し、他の既存walletカードは単価方式のまま", () => {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`
    CREATE TABLE items(id TEXT PRIMARY KEY,status TEXT,analysis_json TEXT,received_at TEXT);
    CREATE TABLE ledger_products(product_id TEXT PRIMARY KEY,campaign_id TEXT,product_name TEXT,
      output_method TEXT,unit_price INTEGER,is_archived INTEGER DEFAULT 0);
    CREATE TABLE item_campaign_assignments(item_id TEXT PRIMARY KEY,campaign_id TEXT,product_id TEXT,
      assigned_at TEXT,exported_at TEXT);
    CREATE TABLE ui_display_names(scope TEXT,target_id TEXT,display_name TEXT,updated_at TEXT,
      PRIMARY KEY(scope,target_id));
    CREATE TABLE product_monthly_revenue(month TEXT,campaign_id TEXT,product_id TEXT,winner_count INTEGER,
      unit_price INTEGER,amount INTEGER,source_revision INTEGER,sync_status TEXT,attempts INTEGER,
      next_attempt_at TEXT,last_error TEXT,finalized_at TEXT,updated_at TEXT,last_synced_at TEXT,
      PRIMARY KEY(month,product_id));
    INSERT INTO ledger_products VALUES ('fuji','c1','えらべるPay','wallet',100,0),
      ('other','c1','えらべるPay','wallet',355,0);
    INSERT INTO ui_display_names VALUES ('winning','fuji','富士薬品','2026-12-10');
    INSERT INTO items VALUES
      ('a','active','{"site":"giftee_box","kind":"box","balance":100}','2026-12-10 01:00:00'),
      ('b','active','{"site":"giftee_box","kind":"box","balance":100}','2026-12-10 01:00:00'),
      ('c','active','{"site":"giftee_box","kind":"box","balance":400}','2026-11-10 01:00:00');
    INSERT INTO item_campaign_assignments VALUES
      ('a','c1','fuji','2026-12-10',NULL),('b','c1','fuji','2026-12-10',NULL),
      ('c','c1','other','2026-11-10','2026-11-11');
    INSERT INTO product_monthly_revenue VALUES
      ('2026-12','c1','fuji',2,100,200,5,'sent',1,NULL,NULL,NULL,'2026-12-10','2026-12-10'),
      ('2026-11','c1','other',1,355,355,3,'sent',1,NULL,NULL,NULL,'2026-11-10','2026-11-10');
  `);
  sql.exec(readFileSync(new URL("../migrations/0018_balance_total_pricing.sql", import.meta.url), "utf8"));
  const products = sql.prepare("SELECT product_id,pricing_mode,balance_total_auto,unit_price FROM ledger_products ORDER BY product_id").all();
  assert.deepEqual(products.map(row => ({ ...row })), [
    { product_id: "fuji", pricing_mode: "balance_total", balance_total_auto: 0, unit_price: 100 },
    { product_id: "other", pricing_mode: "unit_price", balance_total_auto: 0, unit_price: 355 }
  ]);
  const amounts = sql.prepare("SELECT item_id,assigned_amount FROM item_campaign_assignments ORDER BY item_id").all();
  assert.deepEqual(amounts.map(row => [row.item_id, row.assigned_amount]),
    [["a", 100], ["b", 100], ["c", null]]);
  const revenue = sql.prepare(`SELECT product_id,pricing_mode,unit_price,unknown_count,amount,source_revision,sync_status
    FROM product_monthly_revenue ORDER BY product_id`).all();
  assert.deepEqual(revenue.map(row => ({ ...row })), [
    { product_id: "fuji", pricing_mode: "balance_total", unit_price: null, unknown_count: 0, amount: 200, source_revision: 6, sync_status: "pending" },
    { product_id: "other", pricing_mode: "unit_price", unit_price: 355, unknown_count: 0, amount: 355, source_revision: 3, sync_status: "sent" }
  ]);
});
