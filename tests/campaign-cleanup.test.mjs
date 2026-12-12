import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import {
  canonicalHash, deleteClosedCampaignData, finalizeRevenueMonths,
  revenueFinalizeCutoffMonth, tombstonedCanonicals
} from '../src/campaign-cleanup.js';
import { closePreview, refreshCampaigns, refreshProductRevenueStatement } from '../src/ledger.js';
import { legacyCokeOnDuplicates } from '../src/cokeon-duplicates.js';

// Real SQLite over the production schema, same harness shape as cokeon.test.mjs.
function database(t) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  t.after(() => sql.close());
  const db = { sql,
    prepare(query) { const statement = sql.prepare(query); let args = []; return {
      bind(...values) { args = values; return this; },
      async first() { return statement.get(...args) || null; },
      async all() { return { results: statement.all(...args) }; },
      async run() { const result = statement.run(...args); return { meta: { changes: result.changes } }; },
      execute() { const result = statement.run(...args); return { meta: { changes: result.changes } }; }
    }; },
    async batch(statements) { sql.exec('BEGIN'); try {
      const results = statements.map(s => s.execute()); sql.exec('COMMIT'); return results;
    } catch (error) { sql.exec('ROLLBACK'); throw error; } }
  };
  return db;
}

const DAY = 86400000;
const iso = ms => new Date(ms).toISOString();
const NOW = Date.parse('2026-12-11T03:00:00Z'); // 2026-12-11 12:00 JST

function seedCampaign(DB, { id = 'camp1', status = 'closed', closedDaysAgo = 61 } = {}) {
  DB.sql.prepare(`INSERT INTO vault_campaigns
    (campaign_id,campaign_name,lottery_start_date,status,is_archived,last_refreshed_at,closed_at)
    VALUES (?,?,?, ?,0,?,?)`)
    .run(id, 'テストCP', '2026-10-01', status, iso(NOW),
      status === 'closed' ? iso(NOW - closedDaysAgo * DAY) : null);
  DB.sql.prepare(`INSERT INTO product_master
    (id,raw_name,normalized_name,display_name,redeem_place,match_key)
    VALUES ('master1','商品','商品','商品','店','key1')`).run();
  DB.sql.prepare(`INSERT INTO cards(id,product_id,expires_on) VALUES ('card1','master1','2027-01-31')`).run();
  DB.sql.prepare(`INSERT INTO ledger_products
    (product_id,campaign_id,card_id,product_name,identity_key,assigned_at,unit_price)
    VALUES ('prod1',?,'card1','商品','idkey1',?,300)`).run(id, iso(NOW - 70 * DAY));
}

function seedItem(DB, { id, exported = true, campaignId = 'camp1', receivedDaysAgo = 70, code = null }) {
  const value = code
    ? `https://c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode=${code}`
    : `https://example.test/win/${id}`;
  DB.sql.prepare(`INSERT INTO items(id,value,canonical_value,value_type,status,card_id,received_at,cokeon_code)
    VALUES (?,?,?,?, 'active','card1',?,?)`)
    .run(id, value, code || value, code ? 'cokeon' : 'url', iso(NOW - receivedDaysAgo * DAY), code);
  DB.sql.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at,exported_at)
    VALUES (?,?, 'prod1',?,?)`)
    .run(id, campaignId, iso(NOW - 69 * DAY), exported ? iso(NOW - 68 * DAY) : null);
  return value;
}

function seedRevenue(DB, { month = '2026-10', finalized = true, amount = 600 } = {}) {
  DB.sql.prepare(`INSERT INTO product_monthly_revenue
    (month,campaign_id,product_id,winner_count,unit_price,amount,source_revision,sync_status,finalized_at,updated_at)
    VALUES (?,'camp1','prod1',2,300,?,1,'sent',?,?)`)
    .run(month, amount, finalized ? iso(NOW - DAY) : null, iso(NOW - DAY));
}

test('revenue cutoff is two months before the current JST month', () => {
  assert.equal(revenueFinalizeCutoffMonth(NOW), '2026-10');
  // 2026-12-31 23:59 JST: November revenue finalizes at this month-end,
  // so the cutoff is still October until January starts.
  assert.equal(revenueFinalizeCutoffMonth(Date.parse('2026-12-31T14:59:00Z')), '2026-10');
  assert.equal(revenueFinalizeCutoffMonth(Date.parse('2026-12-31T15:00:00Z')), '2026-11');
  assert.equal(revenueFinalizeCutoffMonth(Date.parse('2027-01-15T00:00:00Z')), '2026-11');
});

test('finalize stamps months past the following month-end, including unpriced rows', async t => {
  const DB = database(t), env = { DB };
  seedCampaign(DB);
  seedRevenue(DB, { month: '2026-10', finalized: false });
  DB.sql.prepare(`INSERT INTO product_monthly_revenue
    (month,campaign_id,product_id,winner_count,unit_price,amount,source_revision,sync_status,updated_at)
    VALUES ('2026-11','camp1','prod1',1,NULL,NULL,0,'unset',?)`).run(iso(NOW));
  const result = await finalizeRevenueMonths(env, NOW);
  assert.equal(result.finalized, 1);
  const rows = DB.sql.prepare('SELECT month,finalized_at FROM product_monthly_revenue ORDER BY month').all();
  assert.ok(rows[0].finalized_at);
  assert.equal(rows[1].finalized_at, null);
  // Idempotent.
  assert.equal((await finalizeRevenueMonths(env, NOW)).finalized, 0);
});

test('close is refused while unexported active items remain, with the count', async t => {
  const DB = database(t), env = { DB };
  seedCampaign(DB, { status: 'active' });
  seedItem(DB, { id: 'item1', exported: true });
  seedItem(DB, { id: 'item2', exported: false });
  seedItem(DB, { id: 'item3', exported: false });
  await assert.rejects(closePreview(env, 'camp1'), error => {
    assert.equal(error.code, 'UNEXPORTED_ITEMS_REMAIN');
    assert.equal(error.details.unexported_count, 2);
    assert.match(error.message, /未抽出が2件/);
    return true;
  });
});

test('closed campaigns leave the list after 40 days but stay before', async t => {
  const DB = database(t);
  // cachedCampaigns filters by the real clock, so seed relative to it
  // (fixed NOW dates would cross the 40-day boundary as time passes).
  const realNow = Date.now();
  seedCampaign(DB, { closedDaysAgo: 41 });
  DB.sql.prepare(`UPDATE vault_campaigns SET closed_at=?,last_refreshed_at=? WHERE campaign_id='camp1'`)
    .run(iso(realNow - 41 * DAY), iso(realNow));
  DB.sql.prepare(`INSERT INTO vault_campaigns
    (campaign_id,campaign_name,lottery_start_date,status,is_archived,last_refreshed_at,closed_at)
    VALUES ('camp2','最近終了','2026-11-01','closed',0,?,?)`)
    .run(iso(realNow), iso(realNow - 39 * DAY));
  const env = { DB, LEDGER_READER: { fetch: async () => { throw new Error('offline'); } } };
  const { campaigns, stale } = await refreshCampaigns(env);
  assert.equal(stale, true);
  assert.deepEqual(campaigns.map(c => c.campaign_id), ['camp2']);
});

test('data deletion removes items, keeps revenue and tombstones', async t => {
  const DB = database(t), env = { DB };
  seedCampaign(DB);
  const url = seedItem(DB, { id: 'item1' });
  seedItem(DB, { id: 'item2', code: 'cdAb12Cd34Ef56' });
  seedRevenue(DB);
  const summary = await deleteClosedCampaignData(env, NOW);
  assert.deepEqual(summary.completed, ['camp1']);
  assert.equal(summary.deleted_items, 2);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM items').get().n, 0);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM item_campaign_assignments').get().n, 0);
  // Revenue row and product row survive; product is archived.
  const revenue = DB.sql.prepare('SELECT amount,finalized_at FROM product_monthly_revenue').get();
  assert.equal(revenue.amount, 600);
  assert.ok(revenue.finalized_at);
  assert.equal(DB.sql.prepare('SELECT is_archived FROM ledger_products').get().is_archived, 1);
  assert.ok(DB.sql.prepare('SELECT data_deleted_at FROM vault_campaigns').get().data_deleted_at);
  // No sync was enqueued for the deletion.
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM ledger_outbox').get().n, 0);
  // Tombstones keep duplicate detection working for both value kinds.
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM item_tombstones').get().n, 2);
  assert.ok((await tombstonedCanonicals(env, [url])).has(url));
  const coke = await legacyCokeOnDuplicates(env,
    ['https://c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode=cdAb12Cd34Ef56']);
  assert.ok(coke.has('cdAb12Cd34Ef56'));
  // A second run is a no-op.
  assert.equal((await deleteClosedCampaignData(env, NOW)).candidates, 0);
});

test('deletion waits for finalized revenue and for unexported items to clear', async t => {
  const DB = database(t), env = { DB };
  seedCampaign(DB);
  seedItem(DB, { id: 'item1', exported: false });
  seedRevenue(DB, { finalized: false });
  let summary = await deleteClosedCampaignData(env, NOW);
  assert.deepEqual(summary.skipped, [{ campaign_id: 'camp1', reason: 'unexported_items' }]);
  DB.sql.prepare("UPDATE item_campaign_assignments SET exported_at=? WHERE item_id='item1'").run(iso(NOW));
  summary = await deleteClosedCampaignData(env, NOW);
  assert.deepEqual(summary.skipped, [{ campaign_id: 'camp1', reason: 'revenue_not_finalized' }]);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM items').get().n, 1);
  await finalizeRevenueMonths(env, NOW);
  summary = await deleteClosedCampaignData(env, NOW);
  assert.deepEqual(summary.completed, ['camp1']);
});

test('deletion does not start before 60 days', async t => {
  const DB = database(t), env = { DB };
  seedCampaign(DB, { closedDaysAgo: 59 });
  seedItem(DB, { id: 'item1' });
  seedRevenue(DB);
  const summary = await deleteClosedCampaignData(env, NOW);
  assert.equal(summary.candidates, 0);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM items').get().n, 1);
});

test('revenue refresh never creates a row for a finalized-period month', async t => {
  const DB = database(t), env = { DB };
  seedCampaign(DB, { status: 'active' });
  // Received 2026-10-05 JST, assigned now: October is past the cutoff.
  seedItem(DB, { id: 'item1', receivedDaysAgo: 67 });
  const statement = refreshProductRevenueStatement(DB, 'prod1', iso(NOW));
  statement.execute();
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM product_monthly_revenue').get().n, 0);
  // A current-month item still creates its row.
  seedItem(DB, { id: 'item2', receivedDaysAgo: 1 });
  DB.sql.prepare('UPDATE items SET received_at=? WHERE id=?').run(new Date().toISOString(), 'item2');
  refreshProductRevenueStatement(DB, 'prod1', iso(NOW)).execute();
  const rows = DB.sql.prepare('SELECT month,winner_count,amount FROM product_monthly_revenue').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].winner_count, 1);
  assert.equal(rows[0].amount, 300);
});

test('canonical hash is stable sha256 hex', async () => {
  const hash = await canonicalHash('https://example.test/win/item1');
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, await canonicalHash('https://example.test/win/item1'));
});
