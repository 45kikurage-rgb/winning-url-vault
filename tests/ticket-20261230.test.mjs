import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { balanceVerdict, balanceRecheckOverview, recheckBalances, isRecheckableItem } from "../src/balance-recheck.js";
import { listWinningLists } from "../src/extraction.js";
import { balanceRecheckKind, isQuoCardPay } from "../public/analysis-amount.js";
import { attentionReasons, matchesWinningItem, DEFAULT_VIEW } from "../public/winning-view.js";

function runtime(sql) {
  const prepare = query => ({
    bind(...args) {
      return {
        async first() { return sql.prepare(query).get(...args) ?? null; },
        async all() { return { results: sql.prepare(query).all(...args) }; },
        async run() { const r = sql.prepare(query).run(...args); return { meta: { changes: Number(r.changes) } }; }
      };
    },
    async first() { return sql.prepare(query).get() ?? null; },
    async all() { return { results: sql.prepare(query).all() }; },
    async run() { const r = sql.prepare(query).run(); return { meta: { changes: Number(r.changes) } }; }
  });
  return { DB: { prepare } };
}

const QUO_CODE_CONDITIONS = JSON.stringify({ codeFormat: "quocardpay-url-alnum16", kind: "digital_gift" });
const QUO_SITE_CONDITIONS = JSON.stringify({ brand: "quoカードpay", kind: "gift", site: "quocardpay", size: "none" });
const ERABERU_CONDITIONS = JSON.stringify({ site: "giftee_box", kind: "box", boxCategory: "eraberu_pay" });

function fixture() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  sql.exec(`INSERT INTO vault_campaigns(campaign_id,campaign_name,lottery_start_date,status,last_refreshed_at)
    VALUES ('c1','CP','2026-12-01','active','2026-12-30');`);
  const master = sql.prepare(`INSERT INTO product_master(id,raw_name,normalized_name,display_name,redeem_place,specification,required_conditions,match_key)
    VALUES (?,?,?,?,?,?,?,?)`);
  const card = sql.prepare("INSERT INTO cards(id,product_id,expires_on) VALUES (?,?, '')");
  const product = sql.prepare(`INSERT INTO ledger_products(product_id,campaign_id,card_id,product_name,identity_key,assigned_at,output_method,unit_price)
    VALUES (?,'c1',?,?,?, '2026-12-30',?,170)`);
  const addProduct = (key, conditions, method = "normal") => {
    master.run(`m-${key}`, key, key, key, key, "", conditions, `m-${key}`);
    card.run(`card-${key}`, `m-${key}`);
    product.run(`p-${key}`, `card-${key}`, key, `id-${key}`, method);
    return `p-${key}`;
  };
  let seq = 0;
  const item = sql.prepare(`INSERT INTO items(id,card_id,value,canonical_value,value_type,status,analysis_json,received_at)
    VALUES (?,?,?,?,?,'active','{}',?)`);
  const assign = sql.prepare(`INSERT INTO item_campaign_assignments(item_id,campaign_id,product_id,assigned_at,assigned_amount,exported_at,export_method,export_batch_id)
    VALUES (?,'c1',?,'2026-12-30',NULL,?,?,?)`);
  const addItem = (productId, value, valueType, exported = false) => {
    const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
    const cardId = sql.prepare("SELECT card_id FROM ledger_products WHERE product_id=?").get(productId).card_id;
    item.run(id, cardId, value, value + "#" + id, valueType, `2026-12-30 00:00:${String(seq).padStart(2, "0")}`);
    assign.run(id, productId, exported ? "2026-12-30T01:00:00Z" : null, exported ? "bulk" : null, exported ? "batch-1" : null);
    return id;
  };
  return { sql, env: runtime(sql), addProduct, addItem };
}
const quoUrl = code => `https://br.quocardpay.jp/card/${code}`;

test("QUOカード識別はコードカード条件とanalyzer条件の両方", () => {
  assert.equal(isQuoCardPay({ required_conditions: QUO_CODE_CONDITIONS }), true);
  assert.equal(isQuoCardPay({ required_conditions: QUO_SITE_CONDITIONS }), true);
  assert.equal(isQuoCardPay({ required_conditions: "{}" }), false);
  assert.equal(isQuoCardPay({ required_conditions: "broken" }), false);
  assert.equal(balanceRecheckKind({ required_conditions: QUO_CODE_CONDITIONS }), "quocardpay");
  assert.equal(balanceRecheckKind({ required_conditions: ERABERU_CONDITIONS }), "eraberu_pay");
  assert.equal(balanceRecheckKind({ required_conditions: "{}" }), null);
});

test("QUO残高判定はok+正残高だけpositive、0円はzero、不明はunknown", () => {
  const url = quoUrl("A1B2C3D4E5F6G7H8");
  const base = { url, site: "quocardpay", kind: "gift", status: "ok", giftValueYen: 1000 };
  assert.equal(balanceVerdict(base, url, "quocardpay"), "positive");
  assert.equal(balanceVerdict({ ...base, status: "used", giftValueYen: undefined }, url, "quocardpay"), "zero");
  // needs_review may carry a read balance, but must not restore an export.
  assert.equal(balanceVerdict({ ...base, status: "needs_review" }, url, "quocardpay"), "unknown");
  for (const override of [
    { url: url + "X" }, { site: "giftee_box" }, { status: "error" },
    { giftValueYen: 0 }, { giftValueYen: null }, { giftValueYen: "1000円" }, { giftValueYen: -5 }
  ]) assert.equal(balanceVerdict({ ...base, ...override }, url, "quocardpay"), "unknown", JSON.stringify(override));
  // eraberu verdict unchanged by the QUO branch
  assert.equal(balanceVerdict({ url, status: "ok", site: "giftee_box", kind: "box", boxCategory: "eraberu_pay", balance: 0 }, url), "zero");
});

test("QUO対象アイテムはvalue_type両形のQUO URLだけ", () => {
  assert.equal(isRecheckableItem("quocardpay", { value_type: "quocardpay", value: quoUrl("A1B2C3D4E5F6G7H8") }), true);
  assert.equal(isRecheckableItem("quocardpay", { value_type: "url", value: quoUrl("short-code_1") }), true);
  assert.equal(isRecheckableItem("quocardpay", { value_type: "url", value: "https://example.test/x" }), false);
  assert.equal(isRecheckableItem("quocardpay", { value_type: "cokeon", value: quoUrl("A1B2C3D4E5F6G7H8") }), false);
  assert.equal(isRecheckableItem("eraberu_pay", { value_type: "quocardpay", value: quoUrl("A1B2C3D4E5F6G7H8") }), false);
});

test("QUO振り分け後: 正残高で抽出済みが未抽出へ戻り、0円・不明・別URLでは戻らない", async () => {
  const { sql, env, addProduct, addItem } = fixture();
  const pid = addProduct("quo", QUO_CODE_CONDITIONS);
  const positive = addItem(pid, quoUrl("POSITIVE00000001"), "quocardpay", true);
  const zero = addItem(pid, quoUrl("ZERO000000000001"), "quocardpay", true);
  const unknown = addItem(pid, quoUrl("UNKNOWN000000001"), "url", true);
  const unexported = addItem(pid, quoUrl("UNEXPORTED000001"), "quocardpay", false);
  const other = addItem(pid, "https://example.test/not-quo", "url", true);

  const overview = await balanceRecheckOverview(env, pid);
  assert.deepEqual(new Set(overview.ids), new Set([positive, zero, unknown, unexported]));
  assert.equal(overview.unsupported, 1);
  assert.equal(overview.kind, "quocardpay");

  const analyze = async (envArg, values) => values.map(value => {
    if (value.includes("POSITIVE") || value.includes("UNEXPORTED"))
      return { url: value, site: "quocardpay", status: "ok", giftValueYen: 500 };
    if (value.includes("ZERO")) return { url: value, site: "quocardpay", status: "used" };
    return { url: "https://br.quocardpay.jp/card/DIFFERENT0000001", site: "quocardpay", status: "ok", giftValueYen: 500 };
  });
  const result = await recheckBalances(env, pid, [positive, zero, unknown, unexported, other], analyze);
  assert.equal(result.restored, 1);
  assert.equal(result.positive, 2);
  assert.equal(result.zero, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.skipped, 1);
  const state = id => sql.prepare("SELECT exported_at,export_method,export_batch_id FROM item_campaign_assignments WHERE item_id=?").get(id);
  assert.deepEqual({ ...state(positive) }, { exported_at: null, export_method: null, export_batch_id: null });
  assert.notEqual(state(zero).exported_at, null);
  assert.notEqual(state(unknown).exported_at, null);
  assert.equal(state(unexported).exported_at, null);
  assert.notEqual(state(other).exported_at, null);
  // amount / price untouched
  assert.equal(sql.prepare("SELECT unit_price FROM ledger_products WHERE product_id=?").get(pid).unit_price, 170);
});

test("QUO analyzer条件カードでも再解析でき、対象外カードとpending一括抽出は拒否", async () => {
  const { sql, env, addProduct, addItem } = fixture();
  const pid = addProduct("quo2", QUO_SITE_CONDITIONS);
  const id = addItem(pid, quoUrl("SITE000000000001"), "url", true);
  const analyze = async (e, values) => values.map(value => ({ url: value, site: "quocardpay", status: "ok", giftValueYen: 100 }));
  assert.equal((await recheckBalances(env, pid, [id], analyze)).restored, 1);

  const otherPid = addProduct("other", "{}");
  const otherId = addItem(otherPid, quoUrl("OTHER00000000001"), "quocardpay", true);
  await assert.rejects(balanceRecheckOverview(env, otherPid), e => e.code === "NOT_BALANCE_RECHECKABLE");
  await assert.rejects(recheckBalances(env, otherPid, [otherId], analyze), e => e.code === "NOT_BALANCE_RECHECKABLE");

  sql.prepare("INSERT INTO export_batches(id,product_id,item_ids_json,status) VALUES ('b1',?,'[]','pending')").run(pid);
  await assert.rejects(balanceRecheckOverview(env, pid), e => e.code === "EXPORT_BATCH_PENDING");
  await assert.rejects(recheckBalances(env, pid, [id], analyze), e => e.code === "EXPORT_BATCH_PENDING");
});

test("他未抽出: 方法別の計算、パターン合計一致、抽出済みを数えない", async () => {
  const { env, addProduct, addItem } = fixture();
  const cases = [
    // [method, items(valueType,value,exported)], expected compatible, expected other]
    ["normal", [["url", "https://a.test/1", 0], ["quocardpay", quoUrl("N000000000000001"), 0],
      ["cokeon", "cdAb12Cd34Ef56", 0], ["amazon", "ABCD-EFGHIJ-KLMN", 0], ["url", "https://a.test/old", 1]], 2, 2],
    ["wallet", [["url", "https://a.test/1", 0], ["paypay", "https://giftcard.paypay.ne.jp/x", 0],
      ["paypay", "ABCD1234EFGH5678", 0], ["unknown", "text", 0]], 2, 2],
    ["cokeon", [["cokeon", "cdAb12Cd34Ef56", 0], ["url", "https://a.test/1", 0]], 1, 1],
    ["paypay", [["paypay", "https://giftcard.paypay.ne.jp/x", 0], ["paypay", "ABCD1234EFGH5678", 0],
      ["url", "https://a.test/1", 0]], 2, 1],
    ["text_single", [["url", "https://a.test/1", 0], ["unknown", "text", 0]], 2, 0],
    ["unset", [["url", "https://a.test/1", 0], ["amazon", "ABCD-EFGHIJ-KLMN", 0], ["mystery", "???", 0]], 0, 3]
  ];
  const ids = {};
  for (const [method, items] of cases) {
    const pid = addProduct(`m-${method}`, "{}", method);
    ids[method] = pid;
    for (const [type, value, exported] of items) addItem(pid, value, type, Boolean(exported));
  }
  const lists = await listWinningLists(env);
  for (const [method, items, compatible, other] of cases) {
    const row = lists.find(r => r.product_id === ids[method]);
    const raw = items.filter(i => !i[2]).length;
    assert.equal(row.raw_unexported_count, raw, method);
    assert.equal(row.unexported_count, compatible, method);
    assert.equal(row.other_unexported_count, other, method);
    assert.equal(row.unexported_patterns.reduce((s, p) => s + p.count, 0), raw, `${method} pattern sum`);
    assert.equal(row.unexported_patterns.reduce((s, p) => s + p.compatible_count, 0), compatible, `${method} compatible sum`);
    assert.ok(row.unexported_patterns.every(p => p.count > 0), `${method} only existing patterns`);
  }
  const unset = lists.find(r => r.product_id === ids.unset);
  assert.deepEqual(unset.unexported_patterns.map(p => p.key), ["url", "amazon", "other"]);
  const paypay = lists.find(r => r.product_id === ids.paypay);
  assert.deepEqual(paypay.unexported_patterns.map(p => [p.key, p.count, p.compatible_count]),
    [["url", 1, 0], ["paypay_url", 1, 1], ["paypay_code", 1, 1]]);
  // exported incompatible item: unmatched_count includes it, other does not
  const normal = lists.find(r => r.product_id === ids.normal);
  assert.equal(normal.unmatched_count, 2);
});

test("他未抽出だけのカードも要確認・未抽出ありに入り、未抽出0に入らない", () => {
  const item = { product_id: "x", display_name: "x", output_method: "normal", campaign_status: "active",
    unit_price: 100, unexported_count: 0, raw_unexported_count: 3, other_unexported_count: 3, unmatched_count: 9 };
  assert.ok(attentionReasons(item).includes("他未抽出 3件"));
  assert.equal(matchesWinningItem(item, { ...DEFAULT_VIEW, status: "remaining" }), true);
  assert.equal(matchesWinningItem(item, { ...DEFAULT_VIEW, status: "zero" }), false);
  const done = { ...item, raw_unexported_count: 0, other_unexported_count: 0 };
  assert.equal(matchesWinningItem(done, { ...DEFAULT_VIEW, status: "zero" }), true);
});

test("チリツモタブが無く、下部タブは4つ均等、保存済みchiritumoは仕分けへ", () => {
  const index = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(index, /data-tab="chiritumo"/);
  assert.doesNotMatch(index, /chiritumoTabCount/);
  assert.equal((index.match(/class="tab-button/g) || []).length, 4);
  assert.match(styles, /#app \.main-tabs\{grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
  assert.doesNotMatch(styles, /data-active-tab="chiritumo"/);
  assert.match(app, /name === "chiritumo" \? "sorting"/);
  assert.doesNotMatch(app, /chiritumoTabCount/);
  // backend intake/history separation is untouched
  const server = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(server, /\/api\/chiritumo\/receive/);
  assert.match(server, /\/api\/chiritumo\/history/);
});

test("他未抽出ボタンは0件で出ず、内訳ダイアログと導線がある", () => {
  const index = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /otherRemaining > 0 \? `<button class="other-unexported-button"/);
  assert.match(app, /他未抽出 \$\{otherRemaining\.toLocaleString\(\)\}件/);
  for (const id of ["otherUnexportedDialog", "otherUnexportedList", "otherUnexportedSettings", "otherUnexportedContents"])
    assert.ok(index.includes(`id="${id}"`), id);
  assert.match(app, /openOtherUnexported/);
  assert.match(app, /balanceRecheckKind\(item\) \? `<div class="product-recheck">/);
});

// --- Bundled color / operation-safety changes (items 1,2,3,4,6,7,8) ---
import vm from "node:vm";

const appSource = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const exportCode = appSource.slice(appSource.indexOf("let bulkExportRunning"),
  appSource.indexOf("\nfunction campaignLabel"));
assert.ok(exportCode.includes("async function undoLastExport"));

function exportHarness(api, options = {}) {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { textContent: "", innerHTML: "", disabled: false, open: true,
      classList: { add() {}, remove() {}, toggle() {} },
      showModal() { this.open = true; }, close() { this.open = false; } });
    return nodes.get(id);
  };
  const store = new Map(Object.entries(options.store || {}));
  const calls = { confirm: [], alert: [], open: [], shown: [] };
  const context = {
    state: { exportProductId: "p1", exportPaypayKind: null, exportBatch: { id: "b1" },
      pendingExportBatch: null, exportItem: { id: "i1", value: "https://example.test/x" } },
    $, api,
    writeClipboard: options.writeClipboard || (async () => {}),
    batchText: batch => (batch.items || []).map(item => item.value).join("\n"),
    showExportBatch: batch => { calls.shown.push(batch); $("exportActionDialog").close(); },
    openExportAction: () => {},
    loadWinningLists: async () => {},
    productContext: () => "商品",
    winningProduct: () => ({ product_name: "商品" }),
    localStorage: { getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) },
    LAST_EXPORT_BATCH_KEY: "last-export",
    confirm: message => { calls.confirm.push(message); return options.confirm !== false; },
    alert: message => calls.alert.push(message),
    window: { open: (...args) => calls.open.push(args) },
  };
  vm.createContext(context);
  vm.runInContext(exportCode, context);
  return { context, $, calls, store };
}
const deferred = () => { let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject }; };

test("直前の抽出取消は件数確認を挟み、二重押しできない", async () => {
  const gate = deferred(); let writes = 0;
  const store = { "last-export": JSON.stringify({ id: "b9", count: 1234 }) };
  const denied = exportHarness(async () => { writes++; }, { store, confirm: false });
  await denied.context.undoLastExport();
  assert.equal(writes, 0);
  assert.match(denied.calls.confirm[0], /1,234件/);

  const h = exportHarness(async () => { writes++; return gate.promise; }, { store });
  const first = h.context.undoLastExport();
  await h.context.undoLastExport();
  assert.equal(writes, 1);
  assert.equal(h.$("undoLastExport").disabled, true);
  assert.equal(h.$("undoLastExport").textContent, "取消中…");
  gate.resolve({ undone_count: 1234 }); await first;
  assert.equal(h.$("undoLastExport").disabled, false);
  assert.equal(h.$("undoLastExport").textContent, "直前の抽出を取消");
  assert.equal(h.store.has("last-export"), false);

  // legacy plain-id storage still works, without a count in the confirmation
  const legacy = exportHarness(async () => ({ undone_count: 3 }),
    { store: { "last-export": "plain-id" } });
  await legacy.context.undoLastExport();
  assert.doesNotMatch(legacy.calls.confirm[0], /件を/);
});

test("一括抽出は準備中表示のままダイアログを閉じず、二重開始できない", async () => {
  const gate = deferred(); let writes = 0;
  const h = exportHarness(async () => { writes++; return gate.promise; });
  const first = h.context.startBulkExport("received");
  await h.context.startBulkExport("received");
  assert.equal(writes, 1);
  assert.equal(h.$("exportActionDialog").open, true);
  assert.equal(h.$("exportActionMessage").textContent, "コピー準備中…");
  for (const id of ["exportBulk", "exportBulkAsc", "exportOneByOne", "exportActionClose"])
    assert.equal(h.$(id).disabled, true, id);
  gate.resolve({ batch: { id: "b2", items: [{ value: "x" }] } }); await first;
  assert.equal(h.calls.shown.length, 1);
  assert.equal(h.$("exportBulk").disabled, false);

  const failed = exportHarness(async () => { throw new Error("通信失敗"); });
  await failed.context.startBulkExport("received");
  assert.equal(failed.$("exportActionDialog").open, true);
  assert.match(failed.$("exportActionMessage").textContent, /一括コピーに失敗しました：通信失敗/);
  assert.equal(failed.$("exportBulk").disabled, false);
});

test("一括抽出のキャンセルと完了は競合せず、失敗でボタンが戻る", async () => {
  const gate = deferred(); let writes = 0;
  const h = exportHarness(async () => { writes++; return gate.promise; });
  const cancelling = h.context.cancelExportBatch();
  await h.context.completeExportBatch();
  await h.context.cancelExportBatch();
  assert.equal(writes, 1);
  for (const id of ["exportBatchAgain", "exportBatchCancel", "exportBatchComplete"])
    assert.equal(h.$(id).disabled, true, id);
  gate.reject(new Error("失敗")); await cancelling;
  assert.equal(h.$("exportBatchMessage").textContent, "失敗");
  for (const id of ["exportBatchAgain", "exportBatchCancel", "exportBatchComplete"])
    assert.equal(h.$(id).disabled, false, id);
});

test("1件抽出は二重に開けず、完了失敗で再試行できる", async () => {
  const h = exportHarness(async () => { throw new Error("記録失敗"); });
  await h.context.useCurrentExportItem();
  await h.context.useCurrentExportItem();
  assert.equal(h.calls.open.length, 1);
  assert.equal(h.$("exportItemOpen").disabled, true);
  assert.equal(h.$("exportItemComplete").disabled, false);
  const completing = h.context.completeCurrentExportItem();
  await h.context.completeCurrentExportItem();
  await completing;
  assert.equal(h.$("exportItemMessage").textContent, "記録失敗");
  assert.equal(h.$("exportItemComplete").disabled, false);
  assert.equal(h.$("exportItemStop").disabled, false);

  const copyFail = exportHarness(async () => ({}),
    { writeClipboard: async () => { throw new Error("コピー失敗"); } });
  copyFail.context.state.exportItem = { id: "i2", value: "CODE123" };
  await copyFail.context.useCurrentExportItem();
  assert.equal(copyFail.$("exportItemOpen").disabled, false);
  assert.equal(copyFail.$("exportItemComplete").disabled, false);
});

test("色はDataHub式で緑が残らず、無効と選択中の表示が統一されている", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  for (const green of ["#247f53", "#082116", "#8de2b2", "#7fe2a7", "#214c65", "#87d9c1", "#194f48", "#67bca7"])
    assert.ok(!styles.toLowerCase().includes(green), green);
  assert.match(styles, /--bg:#000;--panel:#161616;--line:#4a4a4a;--muted:#b8b8b8/);
  assert.match(styles, /\.success\{[^}]*border:1px solid #2e6aae;[^}]*background:#071b38;color:#9acbff\}/);
  assert.match(styles, /\.sync-sent\{color:#9acbff\}/);
  assert.match(styles, /button:disabled\{opacity:1;background:#1a1a1a;border-color:#3a3a3a;color:#777;cursor:not-allowed\}/);
  assert.doesNotMatch(styles, /button:disabled\{opacity:\.5/);
  for (const selected of [/\.tab-button\.active\{[^}]*border-color:var\(--yellow\);font-weight:800\}/,
      /\.winning-quick \[aria-pressed=true\]\{background:#204f81;border-color:#ffd740;color:#fff;font-weight:800\}/,
      /\.campaign-filters \[aria-pressed=true\]\{border-color:#ffd740;background:#204f81;color:#fff;font-weight:800\}/,
      /\.pricing-mode-grid button\[aria-pressed="true"\]\{border-color:#ffd740;background:#204f81;color:#fff;font-weight:800\}/,
      /\.provisional-mode-grid button\.is-selected \{background:#204f81;border-color:#ffd740;color:#fff;font-weight:800;\}/])
    assert.match(styles, selected);
  assert.match(appSource, /✓ 総数と商品別合計は一致しています/);
  // layout toggle reads as the action it performs, state kept in aria-label
  assert.match(appSource, /row\.layout_enabled \? '対象外にする' : '対象にする'/);
  assert.match(appSource, /配置換え対象です。押すと対象外にします/);
});
