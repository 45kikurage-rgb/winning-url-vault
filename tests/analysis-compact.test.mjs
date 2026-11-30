import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { digest } from '../src/sending-auth.js';
import { changeMode } from '../src/provisional.js';
import { stripAnalysisImages } from '../src/core.js';
import { cleanupAnalysisImages } from '../src/analysis-cleanup.js';

// Compaction contract:
// - Analyses persisted onto items never carry the per-item image copies
//   (productImageDataUri / imageBase64), on any path — including the
//   direct re-judgement paths (unresolved retry, card reanalyze) that
//   bypass the staged intake. The image itself stays available through
//   the pending/product record.
// - The scheduled cleanup removes exactly those two keys from analyses
//   stored before the strip existed, in bounded chunks, leaving every
//   other field and row untouched.

const TEST_SECRET = ['compact', 'test', 'secret'].join('-');

async function runtime(t, resultFor) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  t.after(() => sql.close());
  const DB = { prepare(query) {
    const statement = sql.prepare(query); let args = [];
    return {
      bind(...values) { args = values; return this; },
      async first() { return statement.get(...args) || null; },
      async all() { return { results: statement.all(...args) }; },
      async run() { return this.execute(); },
      execute() { return { meta: { changes: statement.run(...args).changes } }; }
    };
  }, async batch(statements) {
    sql.exec('BEGIN');
    try { const result = statements.map(s => s.execute()); sql.exec('COMMIT'); return result; }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  } };
  const env = { DB, SESSION_SECRET: TEST_SECRET,
    ACCESS_PASSWORD_SHA256: await digest('compact-only'),
    COUPON_ANALYZER: { async fetch(request) {
      const body = await request.json();
      return Response.json({ results: body.items.map(item => ({ label: item.label, url: item.url, ...resultFor(item.url, body) })) });
    } } };
  const login = await worker.fetch(new Request('https://vault.test/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'compact-only' })
  }), env, {});
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function request(path, body, headers = {}) {
    const response = await worker.fetch(new Request('https://vault.test' + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, 'content-type': 'application/json', origin: 'https://vault.test', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {})
    }), env, {});
    return { status: response.status, body: await response.json() };
  }
  return { sql, env, request };
}

const beer = { status: 'ok', site: 'seven', kind: 'coupon', product: 'ザ・ビタリスト',
  capacity: '350ml', redeemPlace: 'セブンイレブン', expiresOn: '2026-12-01' };
const fatImage = 'data:image/png;base64,' + 'A'.repeat(30_000);
const fatBeer = { ...beer, productImageDataUri: fatImage, imageBase64: 'B'.repeat(30_000) };

async function publishProvisional(t, parts, slot, values) {
  const { env, request } = parts;
  await changeMode(env, slot);
  const held = await request('/api/receive', { values, clientRequestId: crypto.randomUUID() });
  assert.equal(held.status, 202, JSON.stringify(held.body));
  const overview = await request('/api/provisional');
  const bucket = overview.body.buckets.find(row => row.slot === slot);
  assert.ok(bucket?.bucketId, 'bucket id from the overview');
  const published = await request(`/api/provisional/${slot}/publish`, { bucket_id: bucket.bucketId });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  await changeMode(env, 'normal');
  return published.body.cardId;
}

function assertStripped(analysisJson, note) {
  const analysis = JSON.parse(analysisJson);
  assert.equal(analysis.productImageDataUri, undefined, note);
  assert.equal(analysis.imageBase64, undefined, note);
  return analysis;
}

test('stripAnalysisImages removes only the two image keys', () => {
  const original = { status: 'ok', product: 'X', imageBase64: 'aaa', productImageDataUri: 'data:x' };
  const stripped = stripAnalysisImages(original);
  assert.deepEqual(stripped, { status: 'ok', product: 'X' });
  assert.equal(original.imageBase64, 'aaa', 'the input object is not mutated');
  const clean = { status: 'ok' };
  assert.strictEqual(stripAnalysisImages(clean), clean, 'no copy when nothing to strip');
  assert.equal(stripAnalysisImages(null), null);
  assert.equal(stripAnalysisImages('text'), 'text');
});

test('card re-judgement persists no image copies, pending keeps its image column', async t => {
  const parts = await runtime(t, () => fatBeer);
  const { sql, request } = parts;
  const cardId = await publishProvisional(t, parts, 'C', ['https://example.test/beer/1']);
  const result = await request(`/api/cards/${cardId}/reanalyze`, { confirmation: '再判定' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.outcomes, { pending_confirmation: 1 });

  const item = sql.prepare("SELECT * FROM items WHERE value='https://example.test/beer/1'").get();
  assert.equal(item.status, 'pending_confirmation');
  const analysis = assertStripped(item.analysis_json, 'item analysis carries no image copy');
  assert.equal(analysis.product, 'ザ・ビタリスト');
  assert.equal(analysis.status, 'ok');

  const pending = sql.prepare('SELECT * FROM pending_confirmations WHERE id=?').get(item.pending_id);
  assertStripped(pending.analysis_json, 'pending analysis carries no image copy');
  assert.equal(pending.image_data_uri, fatImage, 'the confirmation image is preserved on the pending record');
});

test('card re-judgement onto a confirmed card persists no image copies', async t => {
  const parts = await runtime(t, () => fatBeer);
  const { sql, request } = parts;
  await request('/api/receive', { values: ['https://example.test/beer/9'], clientRequestId: crypto.randomUUID() });
  const pending = (await request('/api/pending')).body.items;
  assert.equal(pending.length, 1);
  const confirmed = await request(`/api/pending/${pending[0].id}/confirm`, { action: 'ok' });
  const beerCardId = confirmed.body.cardId;
  assert.ok(beerCardId);

  const cardId = await publishProvisional(t, parts, 'B', ['https://example.test/beer/10']);
  const result = await request(`/api/cards/${cardId}/reanalyze`, { confirmation: '再判定' });
  assert.deepEqual(result.body.outcomes, { active: 1 });
  const item = sql.prepare("SELECT * FROM items WHERE value='https://example.test/beer/10'").get();
  assert.equal(item.status, 'active');
  assert.equal(item.card_id, beerCardId);
  const analysis = assertStripped(item.analysis_json, 'assigned item analysis carries no image copy');
  assert.equal(analysis.product, 'ザ・ビタリスト');
});

test('unresolved retry persists no image copies', async t => {
  const parts = await runtime(t, () => fatBeer);
  const { sql, request } = parts;
  sql.prepare(`INSERT INTO items (id,value,canonical_value,value_type,status,intake_source)
    VALUES ('retry-item-1','https://example.test/beer/retry','https://example.test/beer/retry','url','unresolved','arunomatic')`).run();
  sql.prepare("INSERT INTO unresolved_items (item_id,reason) VALUES ('retry-item-1','test')").run();

  const result = await request('/api/unresolved/retry', {});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.retried, 1);
  const item = sql.prepare("SELECT * FROM items WHERE id='retry-item-1'").get();
  assert.equal(item.status, 'pending_confirmation');
  assertStripped(item.analysis_json, 'retried item analysis carries no image copy');
});

test('cleanup removes only the image keys, in bounded chunks', async t => {
  const parts = await runtime(t, () => beer);
  const { sql, env } = parts;
  const seed = (id, analysis) => sql.prepare(
    'INSERT INTO items (id,value,canonical_value,value_type,status,analysis_json) VALUES (?,?,?,?,?,?)'
  ).run(id, `https://example.test/${id}`, `https://example.test/${id}`, 'url', 'active', analysis);
  seed('fat-a', JSON.stringify({ status: 'ok', product: 'X', imageBase64: 'A'.repeat(25_000) }));
  seed('fat-b', JSON.stringify({ status: 'ok', product: 'Y', productImageDataUri: 'data:image/png;base64,' + 'B'.repeat(25_000) }));
  seed('fat-c', JSON.stringify({ status: 'ok', product: 'Z', balance: 400, imageBase64: 'C'.repeat(21_000), productImageDataUri: 'D'.repeat(21_000) }));
  seed('slim', JSON.stringify({ status: 'ok', product: 'W' }));
  seed('invalid', 'x'.repeat(25_000));
  seed('empty', null);

  assert.deepEqual(await cleanupAnalysisImages(env, 2), { cleaned: 2 });
  assert.deepEqual(await cleanupAnalysisImages(env, 100), { cleaned: 1 });
  assert.deepEqual(await cleanupAnalysisImages(env, 100), { cleaned: 0 }, 'a drained backlog stays a no-op');

  for (const [id, product] of [['fat-a', 'X'], ['fat-b', 'Y'], ['fat-c', 'Z']]) {
    const row = sql.prepare('SELECT analysis_json FROM items WHERE id=?').get(id);
    const analysis = assertStripped(row.analysis_json, `${id} is slimmed`);
    assert.equal(analysis.product, product);
    assert.equal(analysis.status, 'ok');
  }
  const fatC = JSON.parse(sql.prepare("SELECT analysis_json FROM items WHERE id='fat-c'").get().analysis_json);
  assert.equal(fatC.balance, 400, 'non-image fields survive the cleanup');
  assert.equal(sql.prepare("SELECT analysis_json FROM items WHERE id='slim'").get().analysis_json,
    JSON.stringify({ status: 'ok', product: 'W' }), 'slim rows are untouched');
  assert.equal(sql.prepare("SELECT analysis_json FROM items WHERE id='invalid'").get().analysis_json,
    'x'.repeat(25_000), 'invalid JSON is untouched');
});

test('scheduled run drains the cleanup backlog', async t => {
  const parts = await runtime(t, () => beer);
  const { sql, env } = parts;
  sql.prepare('INSERT INTO items (id,value,canonical_value,value_type,status,analysis_json) VALUES (?,?,?,?,?,?)')
    .run('fat-scheduled', 'https://example.test/scheduled', 'https://example.test/scheduled', 'url', 'active',
      JSON.stringify({ status: 'ok', product: 'S', imageBase64: 'A'.repeat(25_000) }));

  let done;
  await worker.scheduled({}, env, { waitUntil: promise => { done = promise; } });
  await done;

  const row = sql.prepare("SELECT analysis_json FROM items WHERE id='fat-scheduled'").get();
  const analysis = assertStripped(row.analysis_json, 'scheduled cleanup slimmed the row');
  assert.equal(analysis.product, 'S');
});
