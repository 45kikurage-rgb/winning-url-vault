import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createHmac, createHash } from "node:crypto";
import { Miniflare } from "miniflare";
import { getRevenueSummary } from "../src/ledger.js";
import { recheckBalances } from "../src/balance-recheck.js";

const authCookies = new WeakMap();

async function startAnalyzer() {
  const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (request.url !== "/api/analyze-detail") {
    server.ledgerRequests.push({ method: request.method, path: request.url, body });
    if (server.failLedger) {
      response.writeHead(503, { "content-type": "application/json" });
      return response.end(JSON.stringify({ ok: false, error: { code: "STORAGE_UNAVAILABLE", retryable: true, details: {} } }));
    }
    const path = new URL(request.url, "http://ledger.test").pathname;
    if (request.method === "GET" && path === "/api/v1/campaigns") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ items: server.campaigns, next_cursor: null }));
    }
    const previewMatch = path.match(/^\/api\/v1\/campaigns\/([^/]+)\/close-preview$/);
    if (request.method === "GET" && previewMatch) {
      const campaignId = previewMatch[1];
      if (!server.totals.has(campaignId)) {
        response.writeHead(409, { "content-type": "application/json" });
        return response.end(JSON.stringify({ ok: false, error: { code: "DEPENDENCY_NOT_READY", retryable: true, details: {} } }));
      }
      const products = [...server.products.values()].filter(item => item.campaign_id === campaignId);
      const total = server.totals.get(campaignId)?.current_winner_count || 0;
      const productTotal = products.reduce((sum, item) => sum + item.current_winner_count, 0);
      const adjustedTotal = total + (campaignId === "campaign-closing" ? 1 : 0);
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ campaign_id: campaignId, status: "closing", final_account_count: 10,
        final_winner_count: adjustedTotal, final_product_winner_count: productTotal,
        winner_count_difference: adjustedTotal - productTotal, has_mismatch: adjustedTotal !== productTotal,
        products: products.map(item => ({ product_id: item.product_id, product_name: item.product_name,
          final_winner_count: item.current_winner_count, is_archived: false })), preview_token: "a".repeat(64) }));
    }
    if (request.method === "POST") {
      const record = body.source_record_id;
      const previous = server.revisions.get(record);
      const serialized = JSON.stringify(body);
      if (previous && body.source_revision === previous.revision && serialized !== previous.serialized) {
        response.writeHead(409, { "content-type": "application/json" });
        return response.end(JSON.stringify({ ok: false, error: { code: "REVISION_CONFLICT", retryable: false, details: {} } }));
      }
      if (previous && body.source_revision === previous.revision) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ ok: true, result: "duplicate", source_revision: body.source_revision }));
      }
      if (previous && body.source_revision < previous.revision) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ ok: true, result: "stale", source_revision: body.source_revision }));
      }
      server.revisions.set(record, { revision: body.source_revision, serialized });
      if (path === "/api/v1/products/sync") server.products.set(body.data.product_id, body.data);
      if (path === "/api/v1/totals/sync") server.totals.set(body.data.campaign_id, body.data);
      if (path === "/api/v1/revenue/products/sync") server.revenues.set(`${body.data.month}:${body.data.product_id}`, body.data);
      const lifecycle = path.match(/^\/api\/v1\/campaigns\/([^/]+)\/(close|corrections)$/);
      if (lifecycle) {
        const campaign = server.campaigns.find(item => item.campaign_id === lifecycle[1]);
        if (campaign) campaign.status = lifecycle[2] === "close" ? "closed" : "correcting";
      }
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ ok: true, result: "applied", source_revision: body.source_revision }));
    }
    response.writeHead(404, { "content-type": "application/json" });
    return response.end(JSON.stringify({ ok: false, error: { code: "NOT_FOUND", retryable: false, details: {} } }));
  }
  server.analysisRequests.push(body);
  const results = [];
  for (const item of body.items || []) {
    if (server.balanceResults?.has(item.url)) {
      results.push({ label: item.label, url: item.url, ...server.balanceResults.get(item.url) });
      continue;
    }
    if (item.url.includes("unsupported")) continue;
    const generic = item.url.includes("generic");
    results.push({
      label: item.label, url: item.url, status: server.usedUrls?.has(item.url) ? "used" : "ok", site: "seven", kind: "coupon",
      product: generic ? "セブン-イレブン クーポン" : "セブンカフェ カフェラテ",
      capacity: "300ml", size: "other", redeemPlace: "セブンイレブン",
      expiresOn: item.url.includes("new-expiry") ? "2026-11-30" : "2026-10-31",
      productImageDataUri: body.includeProductImage === true ? "data:image/png;base64,aW1hZ2U=" : null
    });
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ results, mode: "stable", processingMs: 1 }));
  });
  server.analysisRequests = [];
  server.ledgerRequests = [];
  server.revisions = new Map();
  server.products = new Map();
  server.totals = new Map();
  server.revenues = new Map();
  server.campaigns = [
    { campaign_id: "campaign-active-a", campaign_name: "コークオン", lottery_start_date: "2026-10-01", status: "active", is_archived: false, current_winner_count: 0, final_winner_count: null, final_account_count: null },
    { campaign_id: "campaign-active-b", campaign_name: "コークオン", lottery_start_date: "2026-11-01", status: "active", is_archived: false, current_winner_count: 0, final_winner_count: null, final_account_count: null },
    { campaign_id: "campaign-closing", campaign_name: "終了テスト", lottery_start_date: "2026-09-01", status: "closing", is_archived: false, current_winner_count: 0, final_winner_count: null, final_account_count: 10 },
    { campaign_id: "campaign-archived", campaign_name: "非表示", lottery_start_date: "2026-08-01", status: "closed", is_archived: true, current_winner_count: 1, final_winner_count: 1, final_account_count: 1 }
  ];
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function createRuntime() {
  const analyzer = await startAnalyzer();
  const port = analyzer.address().port;
  let mf;
  try {
    mf = new Miniflare({
      modules: true, scriptPath: new URL("../src/index.js", import.meta.url).pathname,
      modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
      compatibilityDate: "2026-09-22", d1Databases: { DB: "vault-db" },
      serviceBindings: {
        COUPON_ANALYZER: { external: { address: `127.0.0.1:${port}`, http: {} } },
        LEDGER_READER: { external: { address: `127.0.0.1:${port}`, http: {} } },
        LEDGER_VAULT: { external: { address: `127.0.0.1:${port}`, http: {} } }
      },
      bindings: {
        COKEON_REDEEM_BASE_URL: "https://c.cocacola.co.jp/spn/app/cp/couponcode.html?couponcode=",
        ACCESS_PASSWORD_SHA256: "b916a41ca29c2e11feef1e12aa42f69e6a5531c4995a8a4f4979c165206b0171",
        SESSION_SECRET: "integration-test-session-secret",
        DEVICE_PAIRING_SHA256: createHash("sha256").update("A".repeat(43)).digest("hex"),
        OPERATION_MODE: "trial"
      }
    });
    const { DB } = await mf.getBindings();
    const schema = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
    for (const statement of schema.split(";").map(value => value.trim()).filter(Boolean)) await DB.prepare(statement).run();
    const worker = await mf.getWorker();
    const loginResponse = await worker.fetch("https://vault.test/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test-access-password" })
    });
    assert.equal(loginResponse.ok, true);
    authCookies.set(worker, loginResponse.headers.get("set-cookie").split(";")[0]);
    return { mf, analyzer, worker, DB };
  } catch (error) {
    await mf?.dispose().catch(() => {});
    analyzer.closeAllConnections?.();
    analyzer.close();
    analyzer.unref();
    throw error;
  }
}

async function request(worker, path, options) {
  const headers = new Headers(options?.headers || {});
  headers.set("cookie", authCookies.get(worker) || "");
  const response = await worker.fetch(`https://vault.test${path}`, { ...options, headers });
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  return payload;
}

test('ARUNOMATIC sending token saves unknown input in D1 and resumes after token rotation',async t=>{
  const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
  async function issue(){return request(worker,'/api/sending-tokens',{method:'POST',headers:{'content-type':'application/json',origin:'https://vault.test'},body:JSON.stringify({deviceId:'03'})});}
  const firstToken=await issue();
  const input={values:['未知の当選コードと説明文'],clientRequestId:crypto.randomUUID()};
  async function send(token){return worker.fetch('https://vault.test/api/receive',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json; charset=UTF-8'},body:JSON.stringify(input)});}
  const first=await send(firstToken.token);assert.equal(first.status,202);const stored=await first.json();
  assert.equal(stored.stored,true);assert.equal(stored.clientRequestId,input.clientRequestId);assert.equal(stored.job.status,'completed');assert.equal(stored.job.unresolved,1);
  const row=await DB.prepare('SELECT value,status FROM items').first();assert.equal(row.value,input.values[0]);assert.equal(row.status,'unresolved');
  const unresolved=await request(worker,'/api/unresolved');assert.equal(unresolved.items[0].value,input.values[0]);
  const secondToken=await issue();assert.equal((await send(firstToken.token)).status,401);
  const retry=await send(secondToken.token);assert.equal(retry.status,200);assert.equal((await retry.json()).job.id,stored.job.id);
  const denied=await worker.fetch('https://vault.test/api/cards',{headers:{authorization:'Bearer '+secondToken.token,cookie:authCookies.get(worker)}});assert.equal(denied.status,403);
});

test("未ログインではAPIを読めず、ログイン状態と試用モードを確認できる", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const denied = await worker.fetch("https://vault.test/api/cards");
  assert.equal(denied.status, 401);
  const status = await request(worker, "/api/auth/status");
  assert.equal(status.authenticated, true);
  assert.equal(status.mode, "trial");
});

test("有効な既存Cookieだけを更新し、期限切れ・偽造・匿名アクセスは拒否する", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const status = cookie => worker.fetch("https://vault.test/api/auth/status",
    cookie ? { headers: { cookie } } : {});
  const initial = await status();
  assert.equal((await initial.json()).authenticated, false);
  assert.equal(initial.headers.get("set-cookie"), null);
  const stillFresh = await status(authCookies.get(worker));
  assert.equal((await stillFresh.json()).authenticated, true);
  assert.equal(stillFresh.headers.get("set-cookie"), null);
  const signedCookie = expiry => {
    const mac = createHmac("sha256", "integration-test-session-secret")
      .update(String(expiry)).digest("base64url");
    return `wuv_session=${expiry}.${mac}`;
  };
  const nearExpiry = Math.floor(Date.now() / 1000) + 60 * 60;
  const renewal = await status(signedCookie(nearExpiry));
  assert.equal((await renewal.json()).authenticated, true);
  const renewed = renewal.headers.get("set-cookie");
  assert.match(renewed, /HttpOnly; Secure; SameSite=Strict/);
  assert.match(renewed, /Max-Age=2592000/);
  const newExpiry = Number(renewed.match(/wuv_session=(\d+)\./)?.[1]);
  assert.ok(newExpiry > nearExpiry + 20 * 24 * 60 * 60);
  assert.equal((await (await status(renewed.split(";")[0])).json()).authenticated, true);
  for (const invalid of [
    signedCookie(Math.floor(Date.now() / 1000) - 1),
    `wuv_session=${nearExpiry}.invalidsig`
  ]) {
    const response = await status(invalid);
    assert.equal((await response.json()).authenticated, false);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal((await worker.fetch("https://vault.test/api/cards", {
      headers: { cookie: invalid }
    })).status, 401);
  }
});


test("この端末の署名鍵だけがログインし、旧パスワードと旧Cookieを無効化する", async t => {
  const {mf,analyzer,worker}=await createRuntime();
  t.after(()=>cleanup(mf,analyzer));
  const origin="https://vault.test";
  const post=(path,body)=>worker.fetch(origin+path,{method:"POST",
    headers:{"content-type":"application/json",origin},
    body:JSON.stringify(body||{})});
  const oldCookie=authCookies.get(worker);
  const pair=await crypto.subtle.generateKey(
    {name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
  const publicJwk=await crypto.subtle.exportKey("jwk",pair.publicKey);
  const prior=await worker.fetch(origin+"/api/auth/status");
  assert.equal((await prior.json()).deviceOnlyMode,false);
  const unauthorized=await post("/api/auth/device/enroll",{pairingCode:"B".repeat(43),publicJwk});
  assert.equal(unauthorized.status,403);
  const enrolled=await post("/api/auth/device/enroll",{pairingCode:"A".repeat(43),publicJwk});
  assert.equal(enrolled.status,200);
  assert.equal((await enrolled.json()).registered,true);
  const replayEnroll=await post("/api/auth/device/enroll",{pairingCode:"A".repeat(43),publicJwk});
  assert.equal(replayEnroll.status,409);
  const old=await worker.fetch(origin+"/api/cards",{headers:{cookie:oldCookie}});
  assert.equal(old.status,401);
  const oldLogin=await post("/api/auth/login",{password:"test-access-password"});
  assert.equal(oldLogin.status,403);
  const anonymous=await worker.fetch(origin+"/api/auth/status");
  const status=await anonymous.json();
  assert.equal(status.deviceOnlyMode,true);
  assert.equal(status.authenticated,false);
  const challenge=await (await post("/api/auth/device/challenge")).json();
  const bytes=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},
    pair.privateKey,new TextEncoder().encode(challenge.message));
  const signature=Buffer.from(bytes).toString("base64url");
  const accepted=await post("/api/auth/device/verify",{challenge:challenge.challenge,signature});
  assert.equal(accepted.status,200);
  const cookie=accepted.headers.get("set-cookie");
  assert.match(cookie,/HttpOnly; Secure; SameSite=Strict/);
  assert.equal((await (await worker.fetch(origin+"/api/auth/status",{
    headers:{cookie:cookie.split(";")[0]}})).json()).authenticated,true);
  assert.equal((await worker.fetch(origin+"/api/cards")).status,401);
  const replay=await post("/api/auth/device/verify",{challenge:challenge.challenge,signature});
  assert.equal(replay.status,409);
  const stranger=await crypto.subtle.generateKey(
    {name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
  const otherChallenge=await (await post("/api/auth/device/challenge")).json();
  const otherSig=Buffer.from(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},
    stranger.privateKey,new TextEncoder().encode(otherChallenge.message))).toString("base64url");
  assert.equal((await post("/api/auth/device/verify",{
    challenge:otherChallenge.challenge,signature:otherSig})).status,401);
  assert.equal((await worker.fetch(origin+"/api/auth/device/verify",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({challenge:otherChallenge.challenge,signature:otherSig})
  })).status,403);
});

async function cleanup(mf, analyzer) {
  await mf.dispose();
  analyzer.closeAllConnections?.();
  await new Promise(resolve => analyzer.close(resolve));
}

test("受信から初回確認、自動振り分け、未判定隔離まで実働する", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const post = value => request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: [value] })
  });

  const first = await post("https://coupon.sej.co.jp/latte-first");
  assert.equal(first.counts.pending_confirmation, 1);

  const duplicate = await post("https://coupon.sej.co.jp/latte-first");
  assert.equal(duplicate.duplicate, 1);

  let pending = await request(worker, "/api/pending");
  assert.equal(pending.items.length, 1);
  const pendingId = pending.items[0].id;
  const reanalyzed = await request(worker, `/api/pending/${pendingId}/reanalyze`, { method: "POST" });
  assert.equal(reanalyzed.imageUpdated, true);
  pending = await request(worker, "/api/pending");
  assert.match(pending.items[0].image_data_uri, /^data:image\/png;base64,/);
  const approved = await request(worker, `/api/pending/${pendingId}/confirm`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "ok" })
  });
  assert.equal(approved.classified, 1);

  const automatic = await post("https://coupon.sej.co.jp/latte-second");
  assert.equal(automatic.counts.active, 1);
  let cards = await request(worker, "/api/cards");
  assert.equal(cards.cards.length, 1);
  assert.equal(Number(cards.cards[0].count), 2);

  const generic = await post("https://coupon.sej.co.jp/generic");
  assert.equal(generic.counts.unresolved, 1);
  const unsupported = await post("https://coupon.sej.co.jp/unsupported");
  assert.equal(unsupported.counts.unresolved, 1);
  const unresolved = await request(worker, "/api/unresolved");
  assert.equal(unresolved.items.length, 2);
  assert.match(unresolved.items[0].reason + unresolved.items[1].reason, /汎用名/);
  assert.match(unresolved.items[0].reason + unresolved.items[1].reason, /対応対象/);
  const deletedId = unresolved.items.find(item => item.value.includes("unsupported")).id;
  const deleted = await request(worker, `/api/unresolved/${deletedId}`, { method: "DELETE" });
  assert.equal(deleted.deleted, 1);
  assert.equal((await request(worker, "/api/unresolved")).items.length, 1);
  assert.equal((await post("https://coupon.sej.co.jp/unsupported")).counts.unresolved, 1);

  const newExpiry = await post("https://coupon.sej.co.jp/latte-new-expiry");
  assert.equal(newExpiry.counts.pending_confirmation, 1);
  pending = await request(worker, "/api/pending");
  assert.equal(pending.items.length, 1);
  assert.equal(pending.items[0].expires_on, "2026-11-30");
});

test("Lawson coupon reception preserves original data and sends login to the analyzer", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const original = 'https://apli.lawson.jp/ldcp/coupon/?campaignId=testfixture&encDataCode=VEVTVEZJWFRVUkU%3D';
  const result = await request(worker, '/api/receive', { method: 'POST', headers: {'content-type':'application/json'}, body:JSON.stringify({values:[original]}) });
  assert.equal(result.counts.pending_confirmation, 1);
  assert.equal(analyzer.analysisRequests[0].items[0].url, original.replace('/coupon/','/login/'));
  const db = await mf.getD1Database('DB');
  const item = await db.prepare('SELECT value,analysis_json FROM items LIMIT 1').first();
  assert.equal(item.value, original);
  assert.equal(JSON.parse(item.analysis_json).url, original);
  const pending = await request(worker, '/api/pending');
  await request(worker, `/api/pending/${pending.items[0].id}/confirm`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'ok'})});
  await request(worker, '/api/ledger/campaigns');
  const card = (await request(worker, '/api/cards')).cards[0];
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({campaign_id:'campaign-active-a'})});
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({output_method:'normal'})});
  const next = await request(worker, `/api/products/${assigned.product_id}/export-next`);
  assert.equal(next.item.value, original.replace('/coupon/','/login/'));
  const batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({})});
  assert.equal(batch.batch.items[0].value, next.item.value);
  assert.equal((await db.prepare('SELECT value FROM items LIMIT 1').first()).value, original);
  const unsupported = original.replace('testfixture', 'unsupported');
  await request(worker, '/api/receive', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({values:[unsupported]})});
  const unresolved = (await request(worker, '/api/unresolved')).items.find(item => item.value === unsupported);
  assert.equal(unresolved.value, unsupported);
  assert.equal(unresolved.openUrl, unsupported.replace('/coupon/', '/login/'));
});

test("未判定URLの画像確認は選択した1件だけを確定する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const first = "https://coupon.sej.co.jp/unsupported-image-one";
  const second = "https://coupon.sej.co.jp/unsupported-image-two";
  await request(worker, "/api/receive", {
    method:"POST", headers:{ "content-type":"application/json" }, body:JSON.stringify({ values:[first, second] })
  });
  let unresolved = await request(worker, "/api/unresolved");
  assert.equal(unresolved.items.length, 2);
  const target = unresolved.items.find(item => item.value === first);
  const confirmed = await request(worker, `/api/unresolved/${target.id}/image-confirm`, {
    method:"POST", headers:{ "content-type":"application/json" },
    body:JSON.stringify({
      product_name:"【大塚製薬】ファイブミニ（税込130円）1本無料クーポン",
      display_name:"ファイブミニ 1本無料",
      redeem_place:"ローソン",
      specification:"1本無料",
      expires_on:"2026-10-19"
    })
  });
  assert.equal(confirmed.classified, 1);
  unresolved = await request(worker, "/api/unresolved");
  assert.deepEqual(unresolved.items.map(item => item.value), [second]);
  const rows = await DB.prepare("SELECT value,status FROM items ORDER BY value").all();
  assert.deepEqual(rows.results.map(item => [item.value, item.status]), [[first, "active"], [second, "unresolved"]]);
  const cards = await request(worker, "/api/cards");
  assert.equal(cards.cards.length, 1);
  assert.equal(cards.cards[0].display_name, "ファイブミニ 1本無料");
  assert.equal(cards.cards[0].expires_on, "2026-10-19");
});

test("コード系とQUOカードPayはURL解析と分離し、専用カードへ保管する", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const result = await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "cdAb12Cd34Ef56\nABCD-EFGH-IJKL-MNOP\nhttps://br.quocardpay.jp/card/A1B2C3D4E5F6G7H8" })
  });
  assert.equal(result.counts.active, 3);
  const cards = await request(worker, "/api/cards");
  assert.equal(cards.cards.length, 3);
  const coke = cards.cards.find(card => card.display_name === "Coke ON");
  const items = await request(worker, `/api/cards/${coke.id}/items`);
  assert.equal(items.items[0].value, "https://c.cocacola.co.jp/spn/app/cp/couponcode.html?couponcode=cdAb12Cd34Ef56");
  const quo = cards.cards.find(card => card.display_name === "QUOカードPay");
  assert.equal(Number(quo.unassigned_count), 1);
  const quoItems = await request(worker, `/api/cards/${quo.id}/items`);
  assert.equal(quoItems.items[0].value, "https://br.quocardpay.jp/card/A1B2C3D4E5F6G7H8");
  assert.equal(analyzer.analysisRequests.length, 0);
});

test("全件受付で貼付内重複と既登録を分け、完全一致候補をグループ化する", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const firstUrl = "https://coupon.sej.co.jp/group-first";
  const secondUrl = "https://coupon.sej.co.jp/group-second";
  const first = await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientRequestId: crypto.randomUUID(), values: [firstUrl, firstUrl, secondUrl] })
  });
  assert.equal(first.job.inputTotal, 3);
  assert.equal(first.job.inputDuplicates, 1);
  assert.equal(first.job.existing, 0);
  assert.equal(first.job.accepted, 2);
  assert.equal(first.job.processed, 2);
  assert.equal(first.job.pendingConfirmation, 2);

  const pending = await request(worker, "/api/pending");
  assert.equal(pending.items.length, 1);
  assert.equal(Number(pending.items[0].item_count), 2);

  const second = await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientRequestId: crypto.randomUUID(), values: [firstUrl, secondUrl] })
  });
  assert.equal(second.job.inputDuplicates, 0);
  assert.equal(second.job.existing, 2);
  assert.equal(second.job.accepted, 0);
});

test("40件単位の並列解析を一時領域で集約し、商品画像は初回確認用の1件だけ取得する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const values = Array.from({ length: 85 }, (_, index) => `https://coupon.sej.co.jp/bulk-${index}`);
  const result = await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientRequestId: crypto.randomUUID(), values })
  });

  assert.equal(result.job.accepted, 85);
  assert.equal(result.job.processed, 85);
  assert.equal(result.job.pendingConfirmation, 85);
  const pending = await request(worker, "/api/pending");
  assert.equal(pending.items.length, 1);
  assert.equal(Number(pending.items[0].item_count), 85);
  assert.match(pending.items[0].image_data_uri, /^data:image\/png;base64,/);
  assert.equal((await DB.prepare("SELECT COUNT(*) count FROM analysis_staging").first()).count, 0);

  const bulkRequests = analyzer.analysisRequests.filter(body => body.includeProductImage === false);
  const imageRequests = analyzer.analysisRequests.filter(body => body.includeProductImage === true);
  assert.deepEqual(bulkRequests.map(body => body.items.length).sort((a, b) => a - b), [5, 40, 40]);
  assert.equal(imageRequests.length, 1);
  assert.equal(imageRequests[0].items.length, 1);
});

test("試用版の完全削除はURLデータだけを消し、商品マスターを残す", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const first = await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: ["https://coupon.sej.co.jp/reset-target"] })
  });
  const pending = await request(worker, "/api/pending");
  await request(worker, `/api/pending/${pending.items[0].id}/confirm`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "ok" })
  });
  assert.equal(first.job.accepted, 1);

  const reset = await request(worker, "/api/trial/reset", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmation: "完全削除" })
  });
  assert.equal(reset.deleted, 1);
  assert.equal((await DB.prepare("SELECT COUNT(*) count FROM items").first()).count, 0);
  assert.equal((await DB.prepare("SELECT COUNT(*) count FROM analysis_jobs").first()).count, 0);
  assert.equal((await DB.prepare("SELECT COUNT(*) count FROM analysis_staging").first()).count, 0);
  assert.equal((await DB.prepare("SELECT COUNT(*) count FROM product_master").first()).count, 1);
  assert.equal((await request(worker, "/api/cards")).cards.length, 0);
  assert.equal((await request(worker, "/api/jobs/latest")).job, null);
});

async function createConfirmedCard(worker, suffix) {
  await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: [`https://coupon.sej.co.jp/ledger-${suffix}`] })
  });
  const pending = await request(worker, "/api/pending");
  if (pending.items.length) {
    await request(worker, `/api/pending/${pending.items[0].id}/confirm`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "ok" })
    });
  }
  const cards = await request(worker, "/api/cards");
  return cards.cards[0];
}

test("Readerの同名キャンペーンを開始日で区別し、割当時だけ正式product_idを発行して現在値を同期する", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const campaigns = await request(worker, "/api/ledger/campaigns");
  const sameName = campaigns.campaigns.filter(item => item.campaign_name === "コークオン");
  assert.deepEqual(sameName.map(item => item.lottery_start_date).sort(), ["2026-10-01", "2026-11-01"]);
  assert.equal(campaigns.campaigns.some(item => item.campaign_id === "campaign-archived"), false);

  let card = await createConfirmedCard(worker, "first");
  assert.equal(card.unassigned_count, 1);
  assert.equal(card.assignments.length, 0);
  const preview = await request(worker, `/api/cards/${card.id}/assignment-preview?campaign_id=campaign-active-a`);
  assert.equal(preview.card.unassigned_count, 1);
  assert.equal(preview.exact_product, null);
  const first = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  assert.match(first.product_id, /^[0-9a-f-]{36}$/);

  await createConfirmedCard(worker, "second");
  card = (await request(worker, "/api/cards")).cards[0];
  const second = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  assert.equal(second.product_id, first.product_id);
  assert.equal(first.assigned_count, 1);
  assert.equal(second.assigned_count, 1);

  await createConfirmedCard(worker, "third");
  card = (await request(worker, "/api/cards")).cards[0];
  const otherCampaign = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-b" })
  });
  assert.notEqual(otherCampaign.product_id, first.product_id);

  const productA = analyzer.products.get(first.product_id);
  assert.equal(productA.campaign_id, "campaign-active-a");
  assert.equal(productA.current_winner_count, 2);
  assert.equal(analyzer.totals.get("campaign-active-a").current_winner_count, 2);
  assert.equal(analyzer.totals.get("campaign-active-b").current_winner_count, 1);
  const sentBodies = analyzer.ledgerRequests.filter(item => item.method === "POST").map(item => JSON.stringify(item.body)).join("\n");
  assert.doesNotMatch(sentBodies, /coupon\.sej\.co\.jp|canonical_value|"url"|"code"/i);
  assert.deepEqual([...analyzer.revisions.entries()].filter(([key]) => key === `product:${first.product_id}`).map(([, value]) => value.revision), [2]);
});

test("Ledger停止中もVault保存と仕分けを確定し、outboxを保持して復旧後に再送する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  analyzer.failLedger = true;
  const card = await createConfirmedCard(worker, "offline");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  assert.match(assigned.product_id, /^[0-9a-f-]{36}$/);
  assert.equal((await DB.prepare("SELECT COUNT(*) count FROM item_campaign_assignments").first()).count, 1);
  let outbox = await request(worker, "/api/ledger/outbox");
  assert.equal(outbox.failed, 2);
  analyzer.failLedger = false;
  await request(worker, "/api/ledger/outbox/retry", { method: "POST" });
  outbox = await request(worker, "/api/ledger/outbox");
  assert.equal(outbox.failed, 0);
  assert.equal(outbox.sent, 2);
  assert.equal(analyzer.products.get(assigned.product_id).current_winner_count, 1);
});

test("closingの差分を表示し、明示承認で終了後、訂正フローへ移行できる", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "closing");
  await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-closing" })
  });
  // Un-exported items block closing (2026-12-11); this fixture is exported.
  await DB.prepare("UPDATE item_campaign_assignments SET exported_at=CURRENT_TIMESTAMP WHERE campaign_id=?")
    .bind("campaign-closing").run();
  const preview = await request(worker, "/api/ledger/campaigns/campaign-closing/close-preview");
  assert.equal(preview.has_mismatch, true);
  assert.equal(preview.winner_count_difference, 1);

  const denied = await worker.fetch("https://vault.test/api/ledger/campaigns/campaign-closing/close", {
    method: "POST", headers: { "content-type": "application/json", cookie: authCookies.get(worker) },
    body: JSON.stringify({ accept_mismatch: false })
  });
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, "MISMATCH_CONFIRMATION_REQUIRED");

  const closed = await request(worker, "/api/ledger/campaigns/campaign-closing/close", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accept_mismatch: true })
  });
  assert.equal(closed.delivery.ok, true);
  assert.equal(analyzer.campaigns.find(item => item.campaign_id === "campaign-closing").status, "closed");
  const lateCard = await createConfirmedCard(worker, "closed-reject");
  const rejectedAssignment = await worker.fetch(`https://vault.test/api/cards/${lateCard.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json", cookie: authCookies.get(worker) },
    body: JSON.stringify({ campaign_id: "campaign-closing" })
  });
  assert.equal(rejectedAssignment.status, 409);
  assert.equal((await rejectedAssignment.json()).code, "CAMPAIGN_CLOSED");
  const corrected = await request(worker, "/api/ledger/campaigns/campaign-closing/corrections", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "遅れて届いた当選URLを追加" })
  });
  assert.equal(corrected.delivery.ok, true);
  assert.equal(analyzer.campaigns.find(item => item.campaign_id === "campaign-closing").status, "correcting");
});

test("当選0件のclosingでも0件同期を先に作り終了確認できる", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  assert.equal(analyzer.totals.has("campaign-closing"), false);
  const preview = await request(worker, "/api/ledger/campaigns/campaign-closing/close-preview");
  assert.equal(preview.final_winner_count, 1);
  assert.equal(analyzer.totals.get("campaign-closing").current_winner_count, 0);
});

test("画面表示名を保存して振り分けると当選リストにも反映し、正式名称は保持する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: ["https://coupon.sej.co.jp/display-name"] })
  });
  const pending = (await request(worker, "/api/pending")).items[0];
  const displayName = "カフェラテ";
  await request(worker, `/api/pending/${pending.id}/confirm`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "edit", display_name: displayName })
  });
  const card = (await request(worker, "/api/cards")).cards[0];
  assert.equal(card.display_name, displayName);
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const list = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(list.display_name, displayName);
  assert.equal(list.product_name, pending.raw_name);
  assert.equal(Number(list.total_count), 1);
  const stored = await DB.prepare("SELECT product_name FROM ledger_products WHERE product_id=?").bind(assigned.product_id).first();
  assert.equal(stored.product_name, pending.raw_name);
  await DB.prepare("UPDATE product_master SET display_name='' WHERE id=(SELECT product_id FROM cards WHERE id=?)").bind(card.id).run();
  assert.equal((await request(worker, "/api/winning-lists")).products[0].display_name, pending.raw_name);
});

test("常設への追加・解除は保存され、当選件数や収益・同期を変更しない", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "folder");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const before = (await request(worker, "/api/winning-lists")).products[0];
  const outbox = await DB.prepare("SELECT COUNT(*) n FROM ledger_outbox").first();
  assert.equal(before.show_in_permanent, 0);
  for (const enabled of [true, false]) {
    await request(worker, `/api/products/${assigned.product_id}/folder-visibility`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ show_in_permanent: enabled })
    });
    const after = (await request(worker, "/api/winning-lists")).products;
    assert.equal(after.length, 1);
    assert.equal(after[0].show_in_permanent, enabled ? 1 : 0);
    for (const key of ['total_count','unexported_count','exported_count','current_month_revenue','lottery_start_date']) {
      assert.equal(after[0][key],before[key]);
    }
  }
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM ledger_outbox").first()).n, outbox.n);
});

test("当選カードごとに抽出方法を設定し、一括確定・取消・1件ずつ処理できる", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  await createConfirmedCard(worker, "export-one");
  await createConfirmedCard(worker, "export-two");
  const card = await createConfirmedCard(worker, "export-three");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });

  let lists = await request(worker, "/api/winning-lists");
  assert.equal(lists.products.length, 1);
  assert.equal(Number(lists.products[0].total_count), 3);
  assert.equal(lists.products[0].output_method, "unset");

  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ output_method: "normal" })
  });
  lists = await request(worker, "/api/winning-lists");
  assert.equal(Number(lists.products[0].unexported_count), 3);

  const batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ copy_order: "received" })
  });
  assert.equal(batch.batch.count, 3);
  assert.equal((await request(worker, "/api/winning-lists")).products[0].unexported_count, 3);
  const completed = await request(worker, `/api/export-batches/${batch.batch.id}/complete`, { method: "POST" });
  assert.equal(completed.changed_count, 3);
  lists = await request(worker, "/api/winning-lists");
  assert.equal(Number(lists.products[0].unexported_count), 0);
  assert.equal(Number(lists.products[0].exported_count), 3);

  const undone = await request(worker, `/api/export-batches/${batch.batch.id}/undo`, { method: "POST" });
  assert.equal(undone.undone_count, 3);
  const next = await request(worker, `/api/products/${assigned.product_id}/export-next`);
  assert.equal(next.remaining_count, 3);
  await request(worker, `/api/products/${assigned.product_id}/items/${next.item.id}/export-complete`, { method: "POST" });
  lists = await request(worker, "/api/winning-lists");
  assert.equal(Number(lists.products[0].unexported_count), 2);
  assert.equal(Number(lists.products[0].exported_count), 1);
});

test("えらべるPayは1000件上限で抽出でき、未抽出が1000件未満なら全件を抽出する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "export-limit");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const records = Array.from({ length: 1050 }, (_, index) => ({
    id: crypto.randomUUID(), value: `https://wallet.example.test/limit-${index}`,
    received_at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString()
  }));
  for (let start = 0; start < records.length; start += 40) {
    const group = records.slice(start, start + 40);
    await DB.batch(group.flatMap(item => [
      DB.prepare(`INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at)
        VALUES (?,?,?,?,?,'active',?)`).bind(item.id, item.value, item.value, "url", card.id, item.received_at),
      DB.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at,assigned_amount)
        VALUES (?,?,?,?,?)`).bind(item.id, "campaign-active-a", assigned.product_id, "2026-12-01T00:00:00.000Z", 100)
    ]));
  }
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ output_method: "wallet" })
  });

  // 1001件以上の上限指定は拒否する
  const tooMany = await worker.fetch(`https://vault.test/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json", cookie: authCookies.get(worker) },
    body: JSON.stringify({ limit: 1001 })
  });
  assert.equal(tooMany.status, 400);

  const batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ copy_order: "received", limit: 1000 })
  });
  assert.equal(batch.batch.count, 1000);
  assert.equal(batch.batch.items.length, 1000);
  assert.equal(batch.batch.items[0].value, "https://wallet.example.test/limit-0");
  assert.equal(batch.batch.items[999].value, "https://wallet.example.test/limit-999");
  const completed = await request(worker, `/api/export-batches/${batch.batch.id}/complete`, { method: "POST" });
  assert.equal(completed.changed_count, 1000);
  let list = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(Number(list.unexported_count), 51); // 挿入1050件＋元の1件
  assert.equal(Number(list.exported_count), 1000);

  // 未抽出51件でも1000件抽出で全件取れる
  const rest = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ copy_order: "received", limit: 1000 })
  });
  assert.equal(rest.batch.count, 51);
  await request(worker, `/api/export-batches/${rest.batch.id}`, { method: "DELETE" });

  // えらべるPay以外では件数上限付き抽出を拒否する
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ output_method: "normal" })
  });
  const notWallet = await worker.fetch(`https://vault.test/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json", cookie: authCookies.get(worker) },
    body: JSON.stringify({ limit: 1000 })
  });
  assert.equal(notWallet.status, 400);
});

test("JSTの2026-10以降だけを商品月収益へ集約し、抽出状態と分離して単価変更を再計算する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "revenue-base");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  await DB.prepare("UPDATE items SET received_at=? WHERE card_id=?")
    .bind("2026-10-02T01:00:00.000Z", card.id).run();
  assert.equal(analyzer.ledgerRequests.filter(item => item.path === "/api/v1/revenue/products/sync").length, 0);

  const records = [
    ...Array.from({ length: 98 }, (_, index) => ({
      id: crypto.randomUUID(), value: `https://coupon.example.test/revenue-${index}`,
      received_at: new Date(Date.UTC(2026, 9, 2, 0, index)).toISOString()
    })),
    { id: crypto.randomUUID(), value: "https://coupon.example.test/jst-october", received_at: "2026-09-30T15:00:00.000Z" },
    { id: crypto.randomUUID(), value: "https://coupon.example.test/jst-september", received_at: "2026-09-30T14:59:59.999Z" }
  ];
  for (let start = 0; start < records.length; start += 40) {
    const group = records.slice(start, start + 40);
    await DB.batch(group.flatMap(item => [
      DB.prepare(`INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at)
        VALUES (?,?,?,?,?,'active',?)`).bind(item.id,item.value,item.value,"url",card.id,item.received_at),
      DB.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at)
        VALUES (?,?,?,?)`).bind(item.id,"campaign-active-a",assigned.product_id,"2026-10-02T00:00:00.000Z")
    ]));
  }
  // The October revenue row has existed since October; a brand-new row
  // for a finalized-period month is no longer created (2026-12-11).
  await DB.prepare(`INSERT OR IGNORE INTO product_monthly_revenue
    (month,campaign_id,product_id,winner_count,unit_price,amount,source_revision,sync_status,updated_at)
    VALUES ('2026-10','campaign-active-a',?,0,NULL,NULL,0,'unset',CURRENT_TIMESTAMP)`)
    .bind(assigned.product_id).run();
  await request(worker, `/api/products/${assigned.product_id}/unit-price`, {
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({unit_price:150})
  });
  let revenue=analyzer.revenues.get(`2026-10:${assigned.product_id}`);
  assert.deepEqual({winner_count:revenue.winner_count,unit_price:revenue.unit_price,amount:revenue.amount},
    {winner_count:100,unit_price:150,amount:15000});
  let list=(await request(worker,"/api/winning-lists")).products[0];
  const livePeriod=(await request(worker,"/api/revenue/summary")).month;
  // These fixtures intentionally test October's JST boundary; the UI shows the actual current month.
  const expectedCurrentRevenue=livePeriod==='2026-10'?15000:0;
  assert.equal(Number(list.unit_price),150);assert.equal(Number(list.current_month_revenue),expectedCurrentRevenue);
  let summary = await getRevenueSummary({ DB }, Date.parse("2026-10-02T10:00:00.000Z"));
  assert.deepEqual({ monthly:summary.monthly_revenue, daily:summary.daily_revenue }, { monthly:15000, daily:14850 });
  const liveSummary = await request(worker, "/api/revenue/summary");
  assert.equal(typeof liveSummary.monthly_revenue, "number");
  assert.equal(typeof liveSummary.daily_revenue, "number");
  assert.doesNotMatch(JSON.stringify(liveSummary), /coupon\.example\.test|canonical_value|"value"/i);

  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({output_method:"normal"})
  });
  const batch=await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({})
  });
  await request(worker, `/api/export-batches/${batch.batch.id}/complete`, {method:"POST"});
  list=(await request(worker,"/api/winning-lists")).products[0];
  assert.equal(Number(list.current_month_revenue),expectedCurrentRevenue);

  await request(worker, `/api/products/${assigned.product_id}/unit-price`, {
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({unit_price:200})
  });
  revenue=analyzer.revenues.get(`2026-10:${assigned.product_id}`);
  assert.equal(revenue.amount,20000);
  summary = await getRevenueSummary({ DB }, Date.parse("2026-10-02T10:00:00.000Z"));
  assert.deepEqual({ monthly:summary.monthly_revenue, daily:summary.daily_revenue }, { monthly:20000, daily:19800 });
  const revenueRequests=analyzer.ledgerRequests.filter(item => item.path === "/api/v1/revenue/products/sync");
  assert.equal(revenueRequests.length,2);
  assert.equal(revenueRequests[1].body.source_revision,2);
  const serialized=JSON.stringify(revenueRequests.map(item=>item.body));
  assert.doesNotMatch(serialized,/coupon\.example\.test|canonical_value|"value"/i);
});

test("別商品の進行中一括を返さず、進行中の商品名を409で通知する", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  let card = await createConfirmedCard(worker, "batch-product-a");
  const productA = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  await createConfirmedCard(worker, "batch-product-b");
  card = (await request(worker, "/api/cards")).cards[0];
  const productB = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-b" })
  });
  for (const productId of [productA.product_id, productB.product_id]) {
    await request(worker, `/api/products/${productId}/output-method`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ output_method: "normal" })
    });
  }
  const started = await request(worker, `/api/products/${productA.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({})
  });
  const response = await worker.fetch(`https://vault.test/api/products/${productB.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json", cookie: authCookies.get(worker) }, body: JSON.stringify({})
  });
  assert.equal(response.status, 409);
  const payload = await response.json();
  assert.equal(payload.code, "EXPORT_BATCH_OTHER_PRODUCT");
  assert.equal(payload.details.product_id, productA.product_id);
  assert.match(payload.error, /の商品で一括抽出が進行中です$/);
  assert.equal((await request(worker, "/api/export-batches/pending")).batch.id, started.batch.id);
  const lists = (await request(worker, "/api/winning-lists")).products;
  assert.equal(lists.reduce((sum, item) => sum + Number(item.exported_count), 0), 0);
});

test("一括確定の途中でDB更新が失敗しても全件未抽出を維持し、中断時は部分更新も戻す", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "atomic-base");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const records = Array.from({ length: 90 }, (_, index) => ({
    id: crypto.randomUUID(), value: `https://coupon.example.test/atomic-${String(index).padStart(3, "0")}`
  }));
  for (let start = 0; start < records.length; start += 40) {
    const group = records.slice(start, start + 40);
    await DB.batch(group.flatMap((item, offset) => [
      DB.prepare(`INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at)
        VALUES (?,?,?,?,?,'active',?)`).bind(item.id, item.value, item.value, "url", card.id,
        new Date(Date.UTC(2026, 9, 2, 0, start + offset)).toISOString()),
      DB.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at)
        VALUES (?,?,?,?)`).bind(item.id, "campaign-active-a", assigned.product_id, "2026-10-02T00:00:00.000Z")
    ]));
  }
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ output_method: "normal" })
  });
  const batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({})
  });
  const failingId = batch.batch.items[85].id;
  await DB.prepare(`CREATE TRIGGER fail_export_update BEFORE UPDATE OF exported_at ON item_campaign_assignments
    WHEN NEW.exported_at IS NOT NULL AND NEW.item_id='${failingId}'
    BEGIN SELECT RAISE(ABORT,'forced export failure'); END`).run();
  const response = await worker.fetch(`https://vault.test/api/export-batches/${batch.batch.id}/complete`, {
    method: "POST", headers: { cookie: authCookies.get(worker) }
  });
  assert.equal(response.status, 500);
  assert.equal((await DB.prepare("SELECT COUNT(*) count FROM item_campaign_assignments WHERE exported_at IS NOT NULL").first()).count, 0);
  assert.equal((await DB.prepare("SELECT status FROM export_batches WHERE id=?").bind(batch.batch.id).first()).status, "pending");
  await DB.prepare("DROP TRIGGER fail_export_update").run();
  await DB.prepare(`UPDATE item_campaign_assignments SET exported_at=?,export_method='bulk',export_batch_id=? WHERE item_id=?`)
    .bind("2026-10-02T00:00:00.000Z", batch.batch.id, batch.batch.items[0].id).run();
  await request(worker, `/api/export-batches/${batch.batch.id}`, { method: "DELETE" });
  assert.equal((await DB.prepare("SELECT COUNT(*) count FROM item_campaign_assignments WHERE exported_at IS NOT NULL").first()).count, 0);
});

test("通常URLはvalue_typeがurlまたはquocardpayのデータだけを対象にする", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "normal-types");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const extras = [
    ["https://br.quocardpay.jp/card/A1B2C3D4E5F6G7H8", "quocardpay"],
    ["https://c.cocacola.co.jp/spn/app/cp/couponcode.html?couponcode=cdAb12Cd34Ef56", "cokeon"],
    ["https://giftcard.paypay.ne.jp/card/normal-types", "paypay"]
  ];
  for (const [value, type] of extras) {
    const itemId = crypto.randomUUID();
    await DB.batch([
      DB.prepare(`INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at)
        VALUES (?,?,?,?,?,'active',?)`).bind(itemId, value, value, type, card.id, new Date().toISOString()),
      DB.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at)
        VALUES (?,?,?,?)`).bind(itemId, "campaign-active-a", assigned.product_id, new Date().toISOString())
    ]);
  }
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ output_method: "normal" })
  });
  const list = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(Number(list.unexported_count), 2);
  assert.equal(Number(list.unmatched_count), 2);
  const batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({})
  });
  assert.deepEqual(new Set(batch.batch.items.map(item => item.value_type)), new Set(["url", "quocardpay"]));
});

test("PayPayはURLとコードを別々に一括・1件ずつ抽出する", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: [
      "https://giftcard.paypay.ne.jp/card/separate-test", "ABCDEFGHIJKLMNOP", "QRST-UVWX-YZ12-3456"
    ] })
  });
  const paypayCard = (await request(worker, "/api/cards")).cards.find(item => item.display_name === "PayPay");
  const assigned = await request(worker, `/api/cards/${paypayCard.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ output_method: "paypay" })
  });
  const list = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(Number(list.paypay_url_unexported_count), 1);
  assert.equal(Number(list.paypay_code_unexported_count), 2);

  let batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ paypay_kind: "url" })
  });
  assert.equal(batch.batch.paypay_kind, "url");
  assert.equal(batch.batch.items.length, 1);
  assert.ok(batch.batch.items.every(item => /^https:\/\//i.test(item.value)));
  await request(worker, `/api/export-batches/${batch.batch.id}`, { method: "DELETE" });

  batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ paypay_kind: "code" })
  });
  assert.equal(batch.batch.paypay_kind, "code");
  assert.equal(batch.batch.items.length, 2);
  assert.ok(batch.batch.items.every(item => !/^https:\/\//i.test(item.value)));
  await request(worker, `/api/export-batches/${batch.batch.id}`, { method: "DELETE" });

  const nextUrl = await request(worker, `/api/products/${assigned.product_id}/export-next?paypay_kind=url`);
  const nextCode = await request(worker, `/api/products/${assigned.product_id}/export-next?paypay_kind=code`);
  assert.match(nextUrl.item.value, /^https:\/\//i);
  assert.doesNotMatch(nextCode.item.value, /^https:\/\//i);

  const legacyBatch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({})
  });
  assert.ok(legacyBatch.batch.items.every(item => /^https:\/\//i.test(item.value)));
});

test("1000件を超える当選URLを1カードから一括抽出できる", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "bulk-1005-base");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const records = Array.from({ length: 1004 }, (_, index) => ({
    id: crypto.randomUUID(), value: `https://coupon.example.test/bulk-${String(index).padStart(4, "0")}`
  }));
  for (let start = 0; start < records.length; start += 80) {
    const group = records.slice(start, start + 80);
    await DB.batch(group.flatMap((item, offset) => [
      DB.prepare(`INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at)
        VALUES (?,?,?,?,?,'active',?)`).bind(item.id, item.value, item.value, "url", card.id,
        new Date(Date.UTC(2026, 9, 1, 0, start + offset)).toISOString()),
      DB.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at)
        VALUES (?,?,?,?)`).bind(item.id, "campaign-active-a", assigned.product_id, "2026-10-01T00:00:00.000Z")
    ]));
  }
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ output_method: "normal" })
  });
  const batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ copy_order: "asc" })
  });
  assert.equal(batch.batch.count, 1005);
  assert.equal(batch.batch.items.length, 1005);
  const completed = await request(worker, `/api/export-batches/${batch.batch.id}/complete`, { method: "POST" });
  assert.equal(completed.changed_count, 1005);
  const list = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(Number(list.exported_count), 1005);
  assert.equal(Number(list.unexported_count), 0);
});

test("outbox再送はduplicateとstaleを成功扱いし、同一revision異内容を競合として保持する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  let card = await createConfirmedCard(worker, "revision-one");
  const first = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  await createConfirmedCard(worker, "revision-two");
  card = (await request(worker, "/api/cards")).cards[0];
  await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const rows = (await DB.prepare(`SELECT * FROM ledger_outbox WHERE source_record_id=? ORDER BY source_revision`)
    .bind(`product:${first.product_id}`).all()).results;
  assert.equal(rows.length, 2);

  await DB.prepare("UPDATE ledger_outbox SET status='pending',sent_at=NULL WHERE id=?").bind(rows[1].id).run();
  await request(worker, "/api/ledger/outbox/retry", { method: "POST" });
  assert.equal((await DB.prepare("SELECT ledger_result FROM ledger_outbox WHERE id=?").bind(rows[1].id).first()).ledger_result, "duplicate");

  await DB.prepare("UPDATE ledger_outbox SET status='pending',sent_at=NULL WHERE id=?").bind(rows[0].id).run();
  await request(worker, "/api/ledger/outbox/retry", { method: "POST" });
  assert.equal((await DB.prepare("SELECT ledger_result FROM ledger_outbox WHERE id=?").bind(rows[0].id).first()).ledger_result, "stale");

  const conflicting = JSON.parse(rows[1].payload_json);
  conflicting.data.current_winner_count = 999;
  await DB.prepare("UPDATE ledger_outbox SET status='pending',sent_at=NULL,payload_json=? WHERE id=?")
    .bind(JSON.stringify(conflicting), rows[1].id).run();
  await request(worker, "/api/ledger/outbox/retry", { method: "POST" });
  const conflict = await DB.prepare("SELECT status,next_attempt_at,last_error FROM ledger_outbox WHERE id=?").bind(rows[1].id).first();
  assert.equal(conflict.status, "failed");
  assert.equal(conflict.next_attempt_at, null);
  assert.match(conflict.last_error, /REVISION_CONFLICT/);
  assert.equal(analyzer.revisions.get(`product:${first.product_id}`).revision, 2);
});



test("usage recheck isolates used coupons, keeps unknowns, protects assigned items and confirms deletion", async t => {
  const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
  const initial='https://coupon.sej.co.jp/initial-used';
  const later='https://coupon.sej.co.jp/later-used';
  const valid='https://coupon.sej.co.jp/still-valid';
  const unknown='https://coupon.sej.co.jp/unsupported-usage';
  const assigned='https://coupon.sej.co.jp/assigned-usage';
  analyzer.usedUrls=new Set([initial]);
  await request(worker,'/api/receive',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({values:[initial,later,valid,unknown,assigned,'X'.repeat(16)],clientRequestId:crypto.randomUUID()})});
  assert.equal((await DB.prepare('SELECT status FROM items WHERE value=?').bind(initial).first()).status,'used');
  const pending=await request(worker,'/api/pending');
  await request(worker,`/api/pending/${pending.items[0].id}/confirm`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'ok'})});
  await request(worker,'/api/ledger/campaigns');
  const cards=await request(worker,'/api/cards');
  const card=cards.cards.find(row=>row.display_name==='セブンカフェ カフェラテ');
  const assignment=await request(worker,`/api/cards/${card.id}/assign`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({campaign_id:'campaign-active-a'})});
  const all=(await DB.prepare('SELECT id,value FROM items').all()).results;
  const itemId=value=>all.find(row=>row.value===value).id;
  // Keep one assigned URL; return the others to sorting for this scenario.
  await DB.prepare('DELETE FROM item_campaign_assignments WHERE item_id IN (?,?)').bind(itemId(later),itemId(valid)).run();
  analyzer.usedUrls.add(later);analyzer.usedUrls.add(assigned);
  const overview=await request(worker,'/api/usage');
  assert.equal(overview.usedIds.length,1);
  assert.equal(overview.unsupported,1);
  assert(!overview.ids.includes(itemId(assigned)));
  const rechecked=await request(worker,'/api/usage/recheck',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ids:[itemId(later),itemId(valid),itemId(unknown),itemId(assigned)]})});
  assert.equal(rechecked.used,1);assert.equal(rechecked.notUsed,1);assert.equal(rechecked.unknown,1);assert.equal(rechecked.skipped,1);
  assert.equal((await DB.prepare('SELECT status FROM items WHERE id=?').bind(itemId(unknown)).first()).status,'unresolved');
  assert.equal((await DB.prepare('SELECT status FROM items WHERE id=?').bind(itemId(assigned)).first()).status,'active');
  const used=await request(worker,'/api/usage');assert.equal(used.usedIds.length,2);
  analyzer.closeAllConnections?.();
  // An unsupported response cannot mark or delete a coupon as used.
  const unknownCheck=await request(worker,'/api/usage/recheck',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ids:[itemId(unknown)]})});
  assert.equal(unknownCheck.unknown,1);
  assert.equal((await request(worker,'/api/usage')).usedIds.length,2);
  const refused=await worker.fetch('https://vault.test/api/usage/delete',{method:'POST',headers:{cookie:authCookies.get(worker),'content-type':'application/json'},body:JSON.stringify({ids:used.usedIds})});assert.equal(refused.status,400);
  const deleted=await request(worker,'/api/usage/delete',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ids:[...used.usedIds,itemId(valid),itemId(assigned)],confirmation:'使用済みを削除'})});
  assert.equal(deleted.deleted,2);
  assert.equal((await request(worker,'/api/usage')).usedIds.length,0);
  assert(await DB.prepare('SELECT id FROM items WHERE id=?').bind(itemId(valid)).first());
  assert(await DB.prepare('SELECT id FROM items WHERE id=?').bind(itemId(assigned)).first());
});

test("確認待ちAPIは代表URLではなく所属URLの解析金額を合計する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const conditions = JSON.stringify({ site: "giftee_box", kind: "box", boxCategory: "eraberu_pay" });
  const analysis = balance => JSON.stringify({ status: "ok", site: "giftee_box", kind: "box", balance, balanceUnit: "ポイント" });
  for (const group of ["sum-a", "sum-b"]) {
    await DB.prepare(`INSERT INTO pending_confirmations
      (id,match_key,expires_on,raw_name,normalized_name,display_name,redeem_place,required_conditions,analysis_json)
      VALUES (?,?, '', 'えらべるPay','えらべるpay','えらべるPay','gifteebox',?,?)`)
      .bind(group, group, conditions, analysis(99999)).run();
  }
  for (const [id, group, balance, status] of [
    ["sum-1", "sum-a", 500, "pending_confirmation"],
    ["sum-2", "sum-a", 1000, "pending_confirmation"],
    ["sum-3", "sum-a", null, "pending_confirmation"],
    ["sum-4", "sum-a", 8000, "used"],
    ["sum-5", "sum-b", 200, "pending_confirmation"]
  ]) {
    await DB.prepare(`INSERT INTO items (id,value,canonical_value,value_type,pending_id,status,analysis_json)
      VALUES (?,?,?,'url',?,?,?)`).bind(id, `https://example.test/${id}`, `https://example.test/${id}`, group, status, analysis(balance)).run();
  }
  const pending = await request(worker, "/api/pending");
  const a = pending.items.find(item => item.id === "sum-a");
  assert.equal(a.item_count, 3);
  assert.deepEqual(a.analysis_amount_summary, { totals: [{ unit: "ポイント", total: 1500, count: 2 }], unknownCount: 1, itemCount: 3 });
  assert.equal(a.specification, "");
  assert.equal("item_analyses" in a, false);
  assert.equal(pending.items.find(item => item.id === "sum-b").analysis_amount_summary.totals[0].total, 200);
});

test("えらべるPayは期限空欄でOK・修正登録でき、通常商品には期限を要求する", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const ids = { ok: crypto.randomUUID(), edit: crypto.randomUUID(), normal: crypto.randomUUID() };
  const payConditions = JSON.stringify({ site: "giftee_box", kind: "box", boxCategory: "eraberu_pay" });
  for (const [id, conditions] of [[ids.ok, payConditions], [ids.edit, payConditions], [ids.normal, '{"site":"seven","kind":"coupon"}']]) {
    await DB.prepare(`INSERT INTO pending_confirmations
      (id,match_key,expires_on,raw_name,normalized_name,display_name,redeem_place,required_conditions,analysis_json)
      VALUES (?,?, '', 'えらべるPay','えらべるpay','えらべるPay','gifteebox',?, '{}')`).bind(id,id,conditions).run();
    await DB.prepare(`INSERT INTO items (id,value,canonical_value,value_type,pending_id,status)
      VALUES (?,?,?,'url',?,'pending_confirmation')`).bind(id,`https://example.test/${id}`,`https://example.test/${id}`,id).run();
  }
  for (const action of ["ok", "edit"]) {
    const approved = await request(worker, `/api/pending/${ids[action]}/confirm`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action })
    });
    assert.equal(approved.classified, 1);
    assert.equal((await DB.prepare('SELECT expires_on FROM cards WHERE id=?').bind(approved.cardId).first()).expires_on, "");
    assert.equal((await DB.prepare('SELECT status FROM items WHERE id=?').bind(ids[action]).first()).status, "active");
  }
  const cards = (await request(worker, "/api/cards")).cards;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].count, 2);
  assert.equal(JSON.parse(cards[0].required_conditions).boxCategory, "eraberu_pay");
  for (const overrides of [{}, { required_conditions: payConditions }]) {
    const denied = await worker.fetch(`https://vault.test/api/pending/${ids.normal}/confirm`, {
      method: "POST", headers: { cookie: authCookies.get(worker), "content-type": "application/json" },
      body: JSON.stringify({ action: "edit", ...overrides })
    });
    assert.equal(denied.status, 400);
  }
});

const payConditions = JSON.stringify({ site: "giftee_box", kind: "box", boxCategory: "eraberu_pay" });
const payBalance = balance => ({ status: "ok", site: "giftee_box", kind: "box", boxCategory: "eraberu_pay", balance });

async function makeBalanceFixture(worker, DB, count = 1) {
  await request(worker, "/api/ledger/campaigns");
  let card;
  for (let index = 0; index < count; index++) card = await createConfirmedCard(worker, `balance-${index}`);
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const productId = assigned.product_id;
  await request(worker, `/api/products/${productId}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ output_method: "wallet" })
  });
  await DB.prepare("UPDATE product_master SET required_conditions=? WHERE id=(SELECT product_id FROM cards WHERE id=?)")
    .bind(payConditions, card.id).run();
  const rows = await DB.prepare("SELECT i.* FROM items i JOIN item_campaign_assignments a ON a.item_id=i.id WHERE a.product_id=? ORDER BY i.value")
    .bind(productId).all();
  return { productId, card, items: rows.results, path: `/api/products/${productId}/balance-recheck` };
}

const postIds = ids => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) });

test("えらべるPayの過去URLを再解析し、正の残高だけ未抽出に戻して当選数・収益を保つ", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const { productId, items, path } = await makeBalanceFixture(worker, DB, 6);
  await request(worker, `/api/products/${productId}/unit-price`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unit_price: 500 })
  });
  const batch = await request(worker, `/api/products/${productId}/export-batches`, { method: "POST" });
  await request(worker, `/api/export-batches/${batch.batch.id}/complete`, { method: "POST" });
  const before = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(before.exported_count, 6);
  assert.equal(before.required_conditions, payConditions);
  const productBefore = await DB.prepare("SELECT * FROM ledger_products WHERE product_id=?").bind(productId).first();
  const revenueBefore = await DB.prepare("SELECT * FROM product_monthly_revenue").all();
  analyzer.balanceResults = new Map(items.map((item, index) => [item.value, [
    payBalance(500), payBalance(0), payBalance(null), { ...payBalance(1000), status: "error" },
    { ...payBalance(1000), url: "https://different.test/" }, payBalance("250")
  ][index]]));
  const overview = await request(worker, path);
  assert.deepEqual(new Set(overview.ids), new Set(items.map(item => item.id)));
  const first = await request(worker, path, postIds(items.slice(0, 5).map(item => item.id)));
  assert.equal(first.restored, 1);
  assert.equal(first.zero, 1);
  assert.equal(first.unknown, 3);
  const second = await request(worker, path, postIds([items[5].id]));
  assert.equal(second.restored, 1);
  // A repeat does not count an already-unexported URL as restored again.
  assert.equal((await request(worker, path, postIds([items[0].id]))).restored, 0);
  const after = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(after.unexported_count, 2);
  assert.equal(after.exported_count, 4);
  assert.equal(after.total_count, 6);
  assert.deepEqual(await DB.prepare("SELECT * FROM ledger_products WHERE product_id=?").bind(productId).first(), productBefore);
  assert.deepEqual((await DB.prepare("SELECT * FROM product_monthly_revenue").all()).results, revenueBefore.results);
  const restored = await DB.prepare("SELECT * FROM item_campaign_assignments WHERE item_id=?").bind(items[0].id).first();
  assert.equal(restored.exported_at, null);
  assert.equal(restored.export_method, null);
  assert.equal(restored.export_batch_id, null);
  const stored = await DB.prepare("SELECT analysis_json,status,card_id FROM items WHERE id=?").bind(items[0].id).first();
  assert.equal(stored.status, "active");
  assert.equal(JSON.parse(stored.analysis_json).balanceRecheck.verdict, "positive");
  assert.equal(JSON.parse(stored.analysis_json).product, JSON.parse(items[0].analysis_json).product);
  const next = await request(worker, `/api/products/${productId}/export-next`);
  assert.equal(next.remaining_count, 2);
});

test("再解析は別カード・進行中の抽出を保護し、通信失敗と競合で抽出状態を変えない", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const { productId, card, items, path } = await makeBalanceFixture(worker, DB);
  const item = items[0];
  const positive = async () => [{ url: item.value, ...payBalance(100) }];
  const env = { DB };
  const deny = async (options, status = 400) => {
    const headers = new Headers(options?.headers || {}); headers.set("cookie", authCookies.get(worker));
    const response = await worker.fetch(`https://vault.test${path}`, { ...options, headers });
    assert.equal(response.status, status);
  };
  await deny(postIds([]));
  await deny(postIds(Array(6).fill(item.id)));
  assert.equal((await worker.fetch(`https://vault.test${path}`)).status, 401);
  await DB.prepare("UPDATE product_master SET required_conditions='{}' WHERE id=(SELECT product_id FROM cards WHERE id=?)").bind(card.id).run();
  await deny();
  await deny(postIds([item.id]));
  await DB.prepare("UPDATE product_master SET required_conditions=? WHERE id=(SELECT product_id FROM cards WHERE id=?)").bind(payConditions, card.id).run();
  const batch = await request(worker, `/api/products/${productId}/export-batches`, { method: "POST" });
  await deny({}, 409);
  await deny(postIds([item.id]), 409);
  await request(worker, `/api/export-batches/${batch.batch.id}`, { method: "DELETE" });
  // A single export finishes while the analyzer is in flight.
  const concurrent = await recheckBalances(env, productId, [item.id], async () => {
    await request(worker, `/api/products/${productId}/items/${item.id}/export-complete`, { method: "POST" });
    return positive();
  });
  assert.equal(concurrent.skipped, 1);
  const exportedAt = (await DB.prepare("SELECT exported_at FROM item_campaign_assignments WHERE item_id=?").bind(item.id).first()).exported_at;
  assert.ok(exportedAt);
  const failure = await recheckBalances(env, productId, [item.id], async () => { throw new Error("outage"); });
  assert.equal(failure.unknown, 1);
  assert.ok(failure.error);
  const duplicate = await recheckBalances(env, productId, [item.id], async () => [...await positive(), ...await positive()]);
  assert.equal(duplicate.unknown, 1);
  assert.equal((await DB.prepare("SELECT exported_at FROM item_campaign_assignments WHERE item_id=?").bind(item.id).first()).exported_at, exportedAt);
  // A new bulk batch started during analysis prevents restoration too.
  const otherCard = await createConfirmedCard(worker, "balance-foreign");
  const other = await request(worker, `/api/cards/${otherCard.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ campaign_id: "campaign-active-b" })
  });
  const foreign = await DB.prepare("SELECT item_id FROM item_campaign_assignments WHERE product_id=?").bind(other.product_id).first();
  const isolated = await recheckBalances(env, productId, [foreign.item_id], async (_, values) => {
    assert.deepEqual(values, []); return [];
  });
  assert.equal(isolated.skipped, 1);
  const pendingRace = await recheckBalances(env, productId, [item.id], async () => {
    await DB.prepare("INSERT INTO export_batches(id,product_id,item_ids_json,status,item_count) VALUES(?,?,?,'pending',1)")
      .bind(crypto.randomUUID(), productId, JSON.stringify([item.id])).run();
    return positive();
  });
  assert.equal(pendingRace.skipped, 1);
  assert.equal((await DB.prepare("SELECT exported_at FROM item_campaign_assignments WHERE item_id=?").bind(item.id).first()).exported_at, exportedAt);
});


test("暫定A〜Eの全端末共通受信と、別期限同一でも独立したカード化", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const jsonHeaders = { "content-type": "application/json", origin: "https://vault.test" };
  const choose = mode => request(worker, "/api/receive-mode", {
    method: "POST", headers: jsonHeaders, body: JSON.stringify({ mode })
  });
  const publish = (slot, bucketId, details = {}) => request(worker, "/api/provisional/" + slot + "/publish", {
    method: "POST", headers: jsonHeaders, body: JSON.stringify({ bucket_id: bucketId, ...details })
  });
  const token = await request(worker, "/api/sending-tokens", {
    method: "POST", headers: jsonHeaders, body: JSON.stringify({ deviceId: "03" })
  });
  const send = async body => {
    const response = await worker.fetch("https://vault.test/api/receive", {
      method: "POST", headers: { authorization: "Bearer " + token.token, "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    assert.equal(response.status, 202);
    return response.json();
  };
  assert.equal((await request(worker, "/api/receive-mode")).mode, "normal");
  await choose("A");
  const requestId = crypto.randomUUID();
  const block = "ギフトコード\nABCD1234EFGH5678\n受取期限 2026年12月25日\nCOIN+残高へ加算されます。";
  const first = await send({ text: block, clientRequestId: requestId });
  assert.equal(first.provisional, true);
  assert.equal(first.received, 1);
  assert.equal(first.mode, "A");
  // Android WinningValueSender.parseReceipt() rejects job:null even when stored:true.
  assert.match(first.job.id, /^[0-9a-f-]{36}$/);
  assert.equal(first.job.status, "completed");
  assert.equal(first.job.inputTotal, first.received + first.duplicate);
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM items WHERE status='provisional'").first()).n, 1);
  const retry = await send({ text: block, clientRequestId: requestId });
  assert.equal(retry.received, 1);
  assert.equal(retry.job.id, first.job.id, "同じ受付IDを再送しても同じ保管確認を返す");
  assert.equal(retry.job.status, "completed");
  assert.equal((await request(worker, "/api/cards")).cards.length, 0);

  await choose("B");
  const second = await send({
    values: ["WXYZ5678IJKL9012"], clientRequestId: crypto.randomUUID()
  });
  assert.equal(second.mode, "B");
  const list = await request(worker, "/api/provisional");
  const A = list.buckets.find(item => item.slot === "A");
  const B = list.buckets.find(item => item.slot === "B");
  assert.equal(A.count, 1);
  assert.equal(A.items[0].expires_on, "2026-12-25");
  assert.equal(B.count, 1);
  await publish("A", A.bucketId, { redeem_place: "エアウォレット", expires_on: "2026-12-25" });
  await publish("B", B.bucketId, { name: "別キャンペーン", expires_on: "2026-12-25" });
  const cards = await request(worker, "/api/cards");
  assert.equal(cards.cards.length, 2);
  assert.equal(cards.cards[0].expires_on, "2026-12-25");
  assert.equal((await request(worker, "/api/provisional")).buckets.reduce((sum, item) => sum + item.count, 0), 0);
  const receiptCount = await DB.prepare("SELECT COUNT(*) n FROM provisional_receipts WHERE status='stored'").first();
  assert.equal(receiptCount.n, 2);

  await choose("normal");
  const normal = await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: ["ABCD1234EFGH5678"] })
  });
  assert.equal(normal.duplicate, 1);
  assert.equal(normal.counts.active, 0);
});

test("無認証または送信専用トークンによる暫定モード変更を拒否", async t => {
  const { mf, analyzer, worker } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const unauthorized = await worker.fetch("https://vault.test/api/receive-mode", {
    method: "POST", headers: { "content-type": "application/json", origin: "https://vault.test" },
    body: JSON.stringify({ mode: "A" })
  });
  assert.equal(unauthorized.status, 401);
  const crossSite = await worker.fetch("https://vault.test/api/receive-mode", {
    method: "POST", headers: {
      cookie: authCookies.get(worker), "content-type": "application/json", origin: "https://attacker.test"
    }, body: JSON.stringify({ mode: "A" })
  });
  assert.equal(crossSite.status, 403);
});


test("試用データの明示削除では暫定受付の参照も安全に消す", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const h = { "content-type": "application/json", origin: "https://vault.test" };
  await request(worker, "/api/receive-mode", {
    method: "POST", headers: h, body: JSON.stringify({ mode: "C" })
  });
  const incoming = await request(worker, "/api/receive", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ values: ["SAFE1234TEST5678"] })
  });
  assert.equal(incoming.provisional, true);
  const result = await request(worker, "/api/trial/reset", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmation: "完全削除" })
  });
  assert.equal(result.deleted, 1);
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM provisional_entries").first()).n, 0);
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM provisional_receipts").first()).n, 0);
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM items").first()).n, 0);
});


test("キャンペーン変更はURL・抽出履歴・単価を保護し両キャンペーンの当選数と収益を同期する", async function testMove(t){
  const {mf,analyzer,worker,DB}=await createRuntime();
  t.after(()=>cleanup(mf,analyzer));
  await request(worker,"/api/ledger/campaigns");
  const card=await createConfirmedCard(worker,"reassign-card");
  const source=await request(worker,`/api/cards/${card.id}/assign`,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({campaign_id:"campaign-active-a"})
  });
  await request(worker,`/api/products/${source.product_id}/unit-price`,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({unit_price:120})
  });
  await request(worker,`/api/products/${source.product_id}/output-method`,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({output_method:"normal"})
  });
  const next=await request(worker,`/api/products/${source.product_id}/export-next`);
  await request(worker,`/api/products/${source.product_id}/items/${next.item.id}/export-complete`,{method:"POST"});
  const receiptMonth=(await DB.prepare("SELECT strftime('%Y-%m',datetime(received_at,'+9 hours')) month FROM items WHERE card_id=?").bind(card.id).first()).month;
  const before=(await request(worker,"/api/revenue/summary")).monthly_revenue;
  const preview=await request(worker,`/api/products/${source.product_id}/reassign?campaign_id=campaign-active-b`);
  assert.equal(preview.exported_count,1);
  const moved=await request(worker,`/api/products/${source.product_id}/reassign`,{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({campaign_id:"campaign-active-b",preview_key:preview.preview_key})
  });
  assert.equal(moved.moved_count,1);
  assert.notEqual(moved.product_id,source.product_id);
  const list=(await request(worker,"/api/winning-lists")).products;
  assert.equal(list.length,1);
  assert.equal(list[0].campaign_id,"campaign-active-b");
  assert.equal(list[0].product_id,moved.product_id);
  assert.equal(list[0].output_method,"normal");
  assert.equal(Number(list[0].unit_price),120);
  assert.equal(list[0].exported_count,1);
  assert.equal((await request(worker,"/api/revenue/summary")).monthly_revenue,before);
  assert.equal((await DB.prepare("SELECT is_archived FROM ledger_products WHERE product_id=?").bind(source.product_id).first()).is_archived,1);
  assert.ok((await DB.prepare("SELECT exported_at FROM item_campaign_assignments WHERE product_id=?").bind(moved.product_id).first()).exported_at);
  assert.equal(analyzer.products.get(source.product_id).current_winner_count,0);
  assert.equal(analyzer.products.get(moved.product_id).current_winner_count,1);
  assert.equal(analyzer.totals.get("campaign-active-a").current_winner_count,0);
  assert.equal(analyzer.totals.get("campaign-active-b").current_winner_count,1);
  assert.equal(analyzer.revenues.get(receiptMonth+":"+source.product_id)?.amount,0);
  assert.equal(analyzer.revenues.get(receiptMonth+":"+moved.product_id)?.amount,120);
  assert.equal((await DB.prepare("SELECT action FROM audit_log WHERE action='campaign_reassigned'").first()).action,"campaign_reassigned");
  const replay=await worker.fetch(`https://vault.test/api/products/${source.product_id}/reassign`,{
    method:"POST",headers:{cookie:authCookies.get(worker),"content-type":"application/json"},
    body:JSON.stringify({campaign_id:"campaign-active-b",preview_key:preview.preview_key})
  });
  assert.equal(replay.status,404);
});

test("キャンペーン変更は古い確認・終了済みキャンペーン・確定収益を拒否する", async function testBlock(t){
  const {mf,analyzer,worker,DB}=await createRuntime();
  t.after(()=>cleanup(mf,analyzer));
  await request(worker,"/api/ledger/campaigns");
  const card=await createConfirmedCard(worker,"reassign-block");
  const source=await request(worker,`/api/cards/${card.id}/assign`,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({campaign_id:"campaign-active-a"})
  });
  await request(worker,`/api/products/${source.product_id}/reassign?campaign_id=campaign-active-b`);
  const stale=await worker.fetch(`https://vault.test/api/products/${source.product_id}/reassign`,{
    method:"POST",headers:{cookie:authCookies.get(worker),"content-type":"application/json"},
    body:JSON.stringify({campaign_id:"campaign-active-b",preview_key:"stale"})
  });
  assert.equal(stale.status,409);
  assert.equal((await stale.json()).code,"REASSIGN_PREVIEW_CHANGED");
  await DB.prepare("UPDATE vault_campaigns SET status='closed' WHERE campaign_id='campaign-active-b'").run();
  const closed=await worker.fetch(`https://vault.test/api/products/${source.product_id}/reassign?campaign_id=campaign-active-b`,{
    headers:{cookie:authCookies.get(worker)}
  });
  assert.equal(closed.status,409);
  await DB.prepare("UPDATE vault_campaigns SET status='active' WHERE campaign_id='campaign-active-b'").run();
  await request(worker,`/api/products/${source.product_id}/unit-price`,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({unit_price:250})
  });
  await DB.prepare("UPDATE product_monthly_revenue SET finalized_at='2026-10-20T00:00:00Z' WHERE product_id=?")
    .bind(source.product_id).run();
  const finalized=await worker.fetch(`https://vault.test/api/products/${source.product_id}/reassign?campaign_id=campaign-active-b`,{
    headers:{cookie:authCookies.get(worker)}
  });
  assert.equal(finalized.status,409);
  assert.equal((await finalized.json()).code,"REVENUE_FINALIZED");
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM item_campaign_assignments WHERE product_id=?").bind(source.product_id).first()).n,1);
});

test('UI display aliases persist independently and never change product identity or totals; strict numeric unit-price contract',async t=>{
  const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
  await request(worker,'/api/ledger/campaigns');
  const card=await createConfirmedCard(worker,'ui-alias-contract');
  const assigned=await request(worker,`/api/cards/${card.id}/assign`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({campaign_id:'campaign-active-a'})});
  const productId=assigned.product_id;
  const beforeMaster=await DB.prepare('SELECT * FROM product_master').all();
  const beforeItems=await DB.prepare('SELECT * FROM items').all();
  const beforeList=(await request(worker,'/api/winning-lists')).products;
  const save=(scope,id,name,origin='https://vault.test')=>worker.fetch(`https://vault.test/api/display-names/${scope}/${id}`,{method:'POST',headers:{cookie:authCookies.get(worker),origin,'content-type':'application/json'},body:JSON.stringify({display_name:name})});
  assert.equal((await worker.fetch('https://vault.test/api/display-names')).status,401);
  assert.equal((await save('sorting',card.id,'茶','https://other.test')).status,403);
  assert.equal((await save('sorting',card.id,'茶'.repeat(15))).status,400);
  assert.equal((await save('sorting',card.id,'仕分け用の名前')).status,200);
  assert.equal((await save('winning',productId,'当選用の名前')).status,200);
  assert.equal((await save('winning',productId,'当選用の変更名')).status,200);
  const names=(await request(worker,'/api/display-names')).names;
  assert.equal(names.length,2);
  assert.equal(names.find(row=>row.scope==='sorting').display_name,'仕分け用の名前');
  assert.equal(names.find(row=>row.scope==='winning').display_name,'当選用の変更名');
  assert.deepEqual((await request(worker,'/api/winning-lists')).products,beforeList);
  assert.deepEqual((await DB.prepare('SELECT * FROM product_master').all()).results,beforeMaster.results);
  assert.deepEqual((await DB.prepare('SELECT * FROM items').all()).results,beforeItems.results);
  const price=value=>worker.fetch(`https://vault.test/api/products/${productId}/unit-price`,{method:'POST',headers:{cookie:authCookies.get(worker),'content-type':'application/json'},body:JSON.stringify({unit_price:value})});
  for(const value of [null,'',' ',false,[],'80.0','1e3','0x10',-1,1.5]){
    const response=await price(value);assert.equal(response.status,400);assert.equal((await response.json()).code,'INVALID_UNIT_PRICE');
  }
  assert.equal((await DB.prepare('SELECT unit_price FROM ledger_products WHERE product_id=?').bind(productId).first()).unit_price,null);
  for(const value of [0,80]){
    assert.equal((await price(value)).status,200);
    assert.equal((await DB.prepare('SELECT unit_price FROM ledger_products WHERE product_id=?').bind(productId).first()).unit_price,value);
    const row=await DB.prepare('SELECT winner_count,unit_price,amount FROM product_monthly_revenue WHERE product_id=?').bind(productId).first();
    assert.equal(row.unit_price,value);assert.equal(row.amount,row.winner_count*value);
  }
  await DB.prepare("UPDATE product_monthly_revenue SET finalized_at='2026-10-25' WHERE product_id=?").bind(productId).run();
  const finalized=await DB.prepare('SELECT * FROM product_monthly_revenue WHERE product_id=?').bind(productId).all();
  assert.equal((await price(150)).status,200);
  assert.deepEqual((await DB.prepare('SELECT * FROM product_monthly_revenue WHERE product_id=?').bind(productId).all()).results,finalized.results);
});

test('抽出済み含む全件再コピーは200件超と同時刻を順逆に取得し、保存状態を一切変更しない',async t=>{
 const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
 await request(worker,'/api/ledger/campaigns');
 const card=await createConfirmedCard(worker,'copy-all');
 const assigned=await request(worker,`/api/cards/${card.id}/assign`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({campaign_id:'campaign-active-a'})});
 const pid=assigned.product_id,entries=Array.from({length:204},(_,i)=>({id:crypto.randomUUID(),value:`CODE-${String(i).padStart(4,'0')}`}));
 for(let start=0;start<entries.length;start+=35){
  await DB.batch(entries.slice(start,start+35).flatMap(({id,value})=>[
   DB.prepare("INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at) VALUES (?,?,?,?,?,'active','2026-10-25T00:00:00Z')").bind(id,value,id,'paypay',card.id),
   DB.prepare("INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at) VALUES (?,'campaign-active-a',?,'2026-10-25')").bind(id,pid)
  ]));
 }
 await DB.prepare("UPDATE item_campaign_assignments SET exported_at='2026-10-25' WHERE product_id=?").bind(pid).run();
 const tableNames=['items','item_campaign_assignments','ledger_products','product_monthly_revenue','ledger_outbox','export_batches'];
 const before={};for(const name of tableNames)before[name]=(await DB.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()).results;
 const path=`/api/products/${pid}/all-items`;
 assert.equal((await worker.fetch('https://vault.test'+path)).status,401);
 const get=opts=>worker.fetch('https://vault.test'+path+opts,{headers:{cookie:authCookies.get(worker)}});
 assert.equal((await get('?order=bad')).status,400);
 assert.equal((await get('?cursor=invalid')).status,400);
 async function collect(order){
  const all=[],sizes=[];let cursor=null,iteration=0;
  do{
   const qs=new URLSearchParams({order});if(cursor)qs.set('cursor',cursor);
   const payload=await request(worker,path+'?'+qs);
   assert.equal(payload.order,order);assert.equal(payload.product_id,pid);
   sizes.push(payload.items.length);all.push(...payload.items);cursor=payload.nextCursor;
   assert.ok(++iteration<=3,'pagination must finish');
  }while(cursor);
  return {all,sizes};
 }
 const forward=await collect('received'),reverse=await collect('reverse');
 assert.deepEqual(forward.sizes,[200,5]);assert.deepEqual(reverse.sizes,[200,5]);
 assert.equal(new Set(forward.all.map(x=>x.id)).size,205);
 assert.deepEqual(reverse.all.map(x=>x.id),forward.all.map(x=>x.id).reverse());
 assert.equal(forward.all.filter(x=>x.exported_at).length,205);
 assert.ok(entries.every(entry=>forward.all.some(x=>x.id===entry.id && x.value===entry.value)));
 for(const name of tableNames)assert.deepEqual((await DB.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()).results,before[name]);
 const list=(await request(worker,'/api/winning-lists')).products.find(x=>x.product_id===pid);
 assert.equal(list.total_count,205);assert.equal(list.unexported_count,0);
});

test('未抽出内容は方式未設定・対象外もページ取得でき、閲覧で抽出・割当・収益を変えない',async t=>{
 const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
 await request(worker,'/api/ledger/campaigns');
 const card=await createConfirmedCard(worker,'inspect-contents');
 const product=await request(worker,`/api/cards/${card.id}/assign`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({campaign_id:'campaign-active-a'})});
 const pid=product.product_id,ids=Array.from({length:107},()=>crypto.randomUUID());
 for(let start=0;start<ids.length;start+=35){
  await DB.batch(ids.slice(start,start+35).flatMap((id,index)=>[
   DB.prepare("INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at) VALUES (?,?,?,?,?,'active','2026-10-25T00:00:00Z')").bind(id,index%2?'<sample-code>':`https://example.test/${id}`,id,index%2?'paypay':'url',card.id),
   DB.prepare("INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at) VALUES (?,'campaign-active-a',?,'2026-10-25')").bind(id,pid)
  ]));
 }
 await DB.prepare("UPDATE item_campaign_assignments SET exported_at='2026-10-25' WHERE item_id=?").bind(ids[0]).run();
 await DB.prepare("UPDATE items SET status='used' WHERE id=?").bind(ids[1]).run();
 const before={};for(const table of ['items','item_campaign_assignments','ledger_products','product_monthly_revenue','ledger_outbox'])before[table]=(await DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
 const path=`/api/products/${pid}/unexported-items`;
 assert.equal((await worker.fetch('https://vault.test'+path)).status,401);
 assert.equal((await worker.fetch('https://vault.test'+path+'?cursor=bad',{headers:{cookie:authCookies.get(worker)}})).status,400);
 const all=[];let cursor=null;let pageSizes=[];
 do{
  const page=await request(worker,path+(cursor?'?cursor='+encodeURIComponent(cursor):''));
  assert.equal(page.total,106);assert.equal(page.compatible_count,0);assert.equal(page.output_method,'unset');
  all.push(...page.items);pageSizes.push(page.items.length);cursor=page.nextCursor;
 }while(cursor);
 assert.deepEqual(pageSizes,[50,50,6]);assert.equal(new Set(all.map(x=>x.id)).size,106);
 assert.ok(!all.some(x=>[ids[0],ids[1]].includes(x.id)));
 assert.ok(all.every(x=>x.compatible===0));assert.ok(all.some(x=>x.value==='<sample-code>'));
 for(const table of Object.keys(before))assert.deepEqual((await DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results,before[table]);
 const list=(await request(worker,'/api/winning-lists')).products.find(x=>x.product_id===pid);
 assert.equal(list.total_count,107);assert.equal(list.exported_count,1);assert.equal(list.raw_unexported_count,106);assert.equal(list.unexported_count,0);
 await request(worker,`/api/products/${pid}/output-method`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({output_method:'normal'})});
 const filtered=await request(worker,path);assert.equal(filtered.total,106);assert.ok(filtered.compatible_count>0&&filtered.compatible_count<106);
});

test('商品単位の終了済み移動を永続化・解除でき、CP・元データ・収益・同期は不変',async t=>{
 const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
 await request(worker,'/api/ledger/campaigns');
 const card=await createConfirmedCard(worker,'manual-finished');
 const assigned=await request(worker,`/api/cards/${card.id}/assign`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({campaign_id:'campaign-active-a'})});
 const pid=assigned.product_id,path=`/api/products/${pid}/list-state`;
 const move=(value,origin='https://vault.test',cookie=authCookies.get(worker))=>worker.fetch('https://vault.test'+path,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify({finished:value})});
 assert.equal((await move(true,'https://vault.test','')).status,401);
 assert.equal((await move(true,'https://other.test')).status,403);
 for(const value of [null,'true',1,[]])assert.equal((await move(value)).status,400);
 const before={};for(const table of ['items','item_campaign_assignments','ledger_products','product_master','vault_campaigns','product_monthly_revenue','ledger_outbox'])before[table]=(await DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
 assert.equal((await move(true)).status,200);
 let row=(await request(worker,'/api/winning-lists')).products.find(x=>x.product_id===pid);
 assert.equal(row.manual_finished,1);assert.equal(row.campaign_status,'active');assert.equal(row.raw_unexported_count,1);
 assert.equal((await DB.prepare('SELECT manual_finished FROM ui_product_settings WHERE product_id=?').bind(pid).first()).manual_finished,1);
 assert.equal((await move(false)).status,200);
 row=(await request(worker,'/api/winning-lists')).products.find(x=>x.product_id===pid);assert.equal(row.manual_finished,0);
 for(const table of Object.keys(before))assert.deepEqual((await DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results,before[table]);
 await DB.prepare("UPDATE vault_campaigns SET status='closed' WHERE campaign_id='campaign-active-a'").run();
 assert.equal((await move(false)).status,409);
});


test('暫定の個別削除は認証・対象箱・受信完了を検証し、再送・カード化から除外する', async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  const headers = { 'content-type':'application/json', origin:'https://vault.test' };
  const choose = mode => request(worker,'/api/receive-mode',{method:'POST',headers,body:JSON.stringify({mode})});
  const input = { values:['DELETE-ME-123','KEEP-ME-456'],clientRequestId:crypto.randomUUID() };
  const send = () => request(worker,'/api/receive',{method:'POST',headers,body:JSON.stringify(input)});
  await choose('A'); await send();
  const box = (await request(worker,'/api/provisional')).buckets.find(row=>row.slot==='A');
  const item = box.items.find(row=>row.value==='DELETE-ME-123');
  const path = `/api/provisional/A/items/${item.id}`;
  const body = JSON.stringify({bucket_id:box.bucketId,confirmation:'暫定から削除'});
  const remove = (url=path,extra={}) => worker.fetch('https://vault.test'+url,{
    method:'DELETE',headers:{...headers,cookie:authCookies.get(worker),...extra},body
  });
  assert.equal((await remove(path,{cookie:''})).status,401);
  assert.equal((await remove(path,{origin:'https://other.test'})).status,403);
  assert.equal((await remove(path,{origin:''})).status,403);
  const token = await request(worker,'/api/sending-tokens',{method:'POST',headers,body:JSON.stringify({deviceId:'03'})});
  assert.equal((await remove(path,{authorization:'Bearer '+token.token})).status,403);
  assert.equal((await remove(`/api/provisional/B/items/${item.id}`)).status,409);
  const unconfirmed = await worker.fetch('https://vault.test'+path,{method:'DELETE',headers:{...headers,cookie:authCookies.get(worker)},body:JSON.stringify({bucket_id:box.bucketId})});
  assert.equal(unconfirmed.status,400);
  await DB.prepare("UPDATE provisional_receipts SET status='receiving' WHERE bucket_id=?").bind(box.bucketId).run();
  assert.equal((await remove()).status,409);
  await DB.prepare("UPDATE provisional_receipts SET status='stored' WHERE bucket_id=?").bind(box.bucketId).run();
  assert.equal((await remove()).status,200);
  assert.equal((await remove()).status,409);
  const after = (await request(worker,'/api/provisional')).buckets.find(row=>row.slot==='A');
  assert.equal(after.count,1); assert.equal(after.items.length,1); assert.equal(after.items[0].value,'KEEP-ME-456');
  const row = await DB.prepare('SELECT status,canonical_value FROM items WHERE id=?').bind(item.id).first();
  assert.equal(row.status,'provisional_deleted'); assert.ok(row.canonical_value);
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM audit_log WHERE item_id=? AND action='provisional_deleted'").bind(item.id).first()).n,1);
  const retry = await send(); assert.equal(retry.stored,true);
  assert.equal((await request(worker,'/api/provisional')).buckets.find(row=>row.slot==='A').count,1);
  const newRequest = await request(worker,'/api/receive',{method:'POST',headers,body:JSON.stringify({values:input.values,clientRequestId:crypto.randomUUID()})});
  assert.equal(newRequest.duplicate,2);
  const published = await request(worker,'/api/provisional/A/publish',{method:'POST',headers,body:JSON.stringify({bucket_id:box.bucketId})});
  assert.equal(published.count,1);
  assert.equal((await remove()).status,409);
  const cardItems = await request(worker,`/api/cards/${published.cardId}/items`);
  assert.equal(cardItems.items.length,1); assert.equal(cardItems.items[0].value,'KEEP-ME-456');
  const keepPath = `/api/provisional/A/items/${after.items[0].id}`;
  assert.equal((await remove(keepPath)).status,409,'カード化後の古い一覧からは削除できない');
  assert.equal((await DB.prepare('SELECT status FROM items WHERE id=?').bind(item.id).first()).status,'provisional_deleted');
  await choose('normal');
  const normal = await request(worker,'/api/receive',{method:'POST',headers,body:JSON.stringify({values:['DELETE-ME-123']})});
  assert.equal(normal.duplicate,1);
  await choose('B');
  await request(worker,'/api/receive',{method:'POST',headers,body:JSON.stringify({values:['ONLY-ITEM-789']})});
  const B=(await request(worker,'/api/provisional')).buckets.find(row=>row.slot==='B');
  await request(worker,`/api/provisional/B/items/${B.items[0].id}`,{method:'DELETE',headers,body:JSON.stringify({bucket_id:B.bucketId,confirmation:'暫定から削除'})});
  const empty=(await request(worker,'/api/provisional')).buckets.find(row=>row.slot==='B');
  assert.equal(empty.count,0); assert.equal(empty.items.length,0);
});

test('Chiritumo intake retains source and separates same-product cards, pending and unknowns from ARUNOMATIC',async t=>{
 const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
 const post=text=>({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text,clientRequestId:crypto.randomUUID()})});
 const chSend=async text=>{const r=await worker.fetch('https://vault.test/api/chiritumo/receive',post(text));assert.equal(r.status,202);return r.json()};
 await request(worker,'/api/receive',post('https://br.quocardpay.jp/card/ARUNOMATIC000001'));
 const sent=await chSend('https://br.quocardpay.jp/card/CHIRITUMO0000001');assert.equal(sent.stored,true);
 const regular=(await request(worker,'/api/cards')).cards;
 const ch=(await request(worker,'/api/cards?intake_source=chiritumo')).cards;
 assert.equal(regular.length,1);assert.equal(ch.length,1);assert.equal(regular[0].count,1);assert.equal(ch[0].count,1);
 assert.notEqual(regular[0].id,ch[0].id);assert.equal(ch[0].intake_source,'chiritumo');
 const records=(await DB.prepare('SELECT intake_source FROM items ORDER BY intake_source').all()).results;
 assert.deepEqual(records.map(r=>r.intake_source),['arunomatic','chiritumo']);
 // Same canonical URL keeps its original source and never duplicates/moves existing data.
 const duplicate=await chSend('https://br.quocardpay.jp/card/ARUNOMATIC000001');assert.equal(duplicate.received,0);assert.equal(duplicate.existing,1);
 // Both sources can contain the same not-yet-confirmed product without a shared confirmation group.
 await request(worker,'/api/receive',post('https://example.test/good?intake=aruno'));
 await chSend('https://example.test/good?intake=chiritumo');
 const normalPending=(await request(worker,'/api/pending')).items,chPending=(await request(worker,'/api/pending?intake_source=chiritumo')).items;
 assert.equal(normalPending.length,1);assert.equal(chPending.length,1);assert.notEqual(normalPending[0].id,chPending[0].id);
 await request(worker,`/api/pending/${chPending[0].id}/confirm`,{...post(''),body:JSON.stringify({action:'ok'})});
 assert.equal((await request(worker,'/api/pending')).items.length,1);
 assert.equal((await request(worker,'/api/pending?intake_source=chiritumo')).items.length,0);
 await request(worker,'/api/receive',post('https://example.test/generic?intake=aruno'));
 await chSend('https://example.test/generic?intake=chiritumo');
 assert.equal((await request(worker,'/api/unresolved')).items.length,1);
 assert.equal((await request(worker,'/api/unresolved?intake_source=chiritumo')).items.length,1);
 // Read and management APIs retain their prior protection.
 assert.equal((await worker.fetch('https://vault.test/api/cards?intake_source=chiritumo')).status,401);
 assert.equal((await worker.fetch('https://vault.test/api/chiritumo/receive')).status,405);
 const invalid=await worker.fetch('https://vault.test/api/chiritumo/receive',post('not-a-url'));assert.equal(invalid.status,400);
});


// Synthetic tickets only; these tests never contact Coke ON.
test('Coke ON links and code-only input deduplicate and retain the original manual-charge URL',async t=>{
 const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
 const code='cdAb12Cd34Ef56',link=`https://c.cocacola.co.jp/spn/app/cp/linegift.html?source=line&couponcode=${code}`;
 const receive=values=>request(worker,'/api/receive',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({values,clientRequestId:crypto.randomUUID()})});
 const first=await receive([link,code,`https://c.cocacola.co.jp/spn/app/cp/couponcode.html?couponcode=${code}`]);
 assert.equal(first.received,1);assert.equal(first.duplicate,2);assert.equal(first.counts.active,1);
 const replay=await receive([code]);assert.equal(replay.received,0);assert.equal(replay.duplicate,1);
 assert.equal((await receive(['cdZz99Yy88Xx77','cdab12Cd34Ef56'])).received,2);
 const row=await DB.prepare('SELECT value,canonical_value,value_type FROM items WHERE canonical_value=?').bind(code).first();
 assert.equal(row.value,link);assert.equal(row.canonical_value,code);assert.equal(row.value_type,'cokeon');
 const card=await DB.prepare('SELECT display_name,expires_on FROM cards JOIN product_master ON product_master.id=cards.product_id WHERE source_type=?').bind('cokeon').first();
 assert.equal(card.display_name,'Coke ON');assert.equal(card.expires_on,'');assert.equal(analyzer.analysisRequests.length,0);
});

test('historical Coke ON URLs block duplicates and support targeted retry without deleting or merging rows',async t=>{
 const {mf,analyzer,worker,DB}=await createRuntime();t.after(()=>cleanup(mf,analyzer));
 const code='cdAb12Cd34Ef56',legacy='https://c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode='+code;
 await DB.prepare("INSERT INTO items(id,value,canonical_value,value_type,status,intake_source) VALUES ('legacy-coke',?,?,'url','unresolved','arunomatic')").bind(legacy,legacy).run();
 await DB.prepare("INSERT INTO unresolved_items(item_id,reason,pattern_key) VALUES ('legacy-coke','旧版では解析不可','old-coke')").run();
 await DB.prepare("INSERT INTO items(id,value,canonical_value,value_type,status,intake_source) VALUES ('other-unresolved','https://example.test/unsupported','https://example.test/unsupported','url','unresolved','arunomatic')").run();
 await DB.prepare("INSERT INTO unresolved_items(item_id,reason,pattern_key,retry_count) VALUES ('other-unresolved','別カテゴリ','other',3)").run();
 const before=await DB.prepare("SELECT * FROM items WHERE id='legacy-coke'").first();
 const otherBefore=await DB.prepare("SELECT * FROM unresolved_items WHERE item_id='other-unresolved'").first();
 const send=()=>request(worker,'/api/receive',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({values:[code],clientRequestId:crypto.randomUUID()})});
 const duplicate=await send();assert.equal(duplicate.received,0);assert.equal(duplicate.duplicate,1);
 assert.deepEqual(await DB.prepare("SELECT * FROM items WHERE id='legacy-coke'").first(),before);
 const result=await request(worker,'/api/unresolved/retry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({target:'cokeon'})});
 assert.equal(result.retried,1);assert.equal(result.resolved,1);
 const after=await DB.prepare("SELECT * FROM items WHERE id='legacy-coke'").first();
 for(const key of ['id','value','canonical_value','value_type','received_at','intake_source'])assert.equal(after[key],before[key],key);
 assert.equal(after.status,'active');assert.ok(after.card_id);
 assert.deepEqual(await DB.prepare("SELECT * FROM unresolved_items WHERE item_id='other-unresolved'").first(),otherBefore);
 const replay=await send();assert.equal(replay.received,0);assert.equal(replay.duplicate,1);
 assert.equal((await DB.prepare('SELECT COUNT(*) n FROM items').first()).n,2);assert.equal(analyzer.analysisRequests.length,0);
 const assignedBefore=await DB.prepare("SELECT * FROM items WHERE id='legacy-coke'").first();
 const again=await request(worker,'/api/unresolved/retry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({target:'cokeon'})});
 assert.equal(again.retried,0);assert.deepEqual(await DB.prepare("SELECT * FROM items WHERE id='legacy-coke'").first(),assignedBefore);
});

test("giftee Boxの/home付き重複は抽出枠を消費せず、確定で重複行も抽出済みになる", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "giftee-dedupe");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const boxA = "https://g4b.giftee.biz/giftee_boxes/11111111-2222-4333-8444-555555555555";
  const boxB = "https://g4b.giftee.biz/giftee_boxes/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const boxC = "https://g4b.giftee.biz/giftee_boxes/12345678-9abc-4def-8abc-123456789abc";
  const records = [boxA, `${boxA}/home`, boxB, boxC].map((value, index) => ({
    id: crypto.randomUUID(), value,
    received_at: `2026-12-01T00:00:0${index}.000Z`
  }));
  await DB.batch(records.flatMap(item => [
    DB.prepare(`INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at)
      VALUES (?,?,?,?,?,'active',?)`).bind(item.id, item.value, item.value, "url", card.id, item.received_at),
    DB.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at,assigned_amount)
      VALUES (?,?,?,?,?)`).bind(item.id, "campaign-active-a", assigned.product_id, "2026-12-01T00:00:00.000Z", 100)
  ]));
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ output_method: "wallet" })
  });

  // limit=2でも重複行に枠を取られず、AとBの2件が正規形で返る
  const batch = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ copy_order: "received", limit: 2 })
  });
  assert.equal(batch.batch.count, 2);
  assert.deepEqual(batch.batch.items.map(item => item.value), [boxA, boxB]);

  // 読み戻し（復元表示）でも重複排除後の件数と一覧になる
  const restored = await request(worker, `/api/export-batches/${batch.batch.id}`);
  assert.equal(restored.batch.count, 2);
  assert.deepEqual(restored.batch.items.map(item => item.value), [boxA, boxB]);

  // 確定では重複行も含めて3行が抽出済みになる（changed_countはcountより重複分だけ多い）
  const completed = await request(worker, `/api/export-batches/${batch.batch.id}/complete`, { method: "POST" });
  assert.equal(completed.changed_count, 3);
  let list = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(Number(list.exported_count), 3);
  assert.equal(Number(list.unexported_count), 2); // Cと元の1件

  // 残りはCと元の1件で、重複行は再出現しない
  const rest = await request(worker, `/api/products/${assigned.product_id}/export-batches`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ copy_order: "received", limit: 1000 })
  });
  assert.equal(rest.batch.count, 2);
  assert.equal(rest.batch.items[0].value, boxC);
  await request(worker, `/api/export-batches/${rest.batch.id}`, { method: "DELETE" });
});

test("単件抽出の確定でも同一giftee Boxの兄弟行が抽出済みになる", async t => {
  const { mf, analyzer, worker, DB } = await createRuntime();
  t.after(() => cleanup(mf, analyzer));
  await request(worker, "/api/ledger/campaigns");
  const card = await createConfirmedCard(worker, "giftee-single");
  const assigned = await request(worker, `/api/cards/${card.id}/assign`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaign_id: "campaign-active-a" })
  });
  const boxA = "https://g4b.giftee.biz/giftee_boxes/11111111-2222-4333-8444-555555555555";
  const boxB = "https://g4b.giftee.biz/giftee_boxes/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const records = [`${boxA}/home`, boxA, boxB].map((value, index) => ({
    id: crypto.randomUUID(), value,
    received_at: `2026-12-01T00:00:0${index}.000Z`
  }));
  await DB.batch(records.flatMap(item => [
    DB.prepare(`INSERT INTO items(id,value,canonical_value,value_type,card_id,status,received_at)
      VALUES (?,?,?,?,?,'active',?)`).bind(item.id, item.value, item.value, "url", card.id, item.received_at),
    DB.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at,assigned_amount)
      VALUES (?,?,?,?,?)`).bind(item.id, "campaign-active-a", assigned.product_id, "2026-12-01T00:00:00.000Z", 100)
  ]));
  await request(worker, `/api/products/${assigned.product_id}/output-method`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ output_method: "wallet" })
  });

  // 先頭が/home付きでも正規形で渡される
  const next = await request(worker, `/api/products/${assigned.product_id}/export-next`);
  assert.equal(next.item.value, boxA);
  const done = await request(worker,
    `/api/products/${assigned.product_id}/items/${next.item.id}/export-complete`, { method: "POST" });
  assert.equal(done.status, "exported");
  assert.equal(done.duplicate_count, 1);
  const list = (await request(worker, "/api/winning-lists")).products[0];
  assert.equal(Number(list.exported_count), 2); // Aの通常形と/home付き
  assert.equal(Number(list.unexported_count), 2); // Bと元の1件
});
