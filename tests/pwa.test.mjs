import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../public/", import.meta.url);

async function text(name) {
  return readFile(new URL(name, root), "utf8");
}

function pngSize(buffer) {
  assert.equal(buffer.subarray(1, 4).toString(), "PNG");
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test("PWA manifests expose the Android share target", async () => {
  const manifest = JSON.parse(await text("manifest.json"));
  const alternate = JSON.parse(await text("manifest.webmanifest"));
  assert.deepEqual(alternate, manifest);
  assert.equal(manifest.name, "Aruno-Ticket");
  assert.equal(manifest.short_name, "Aruno-Ticket");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.background_color, "#000000");
  assert.equal(manifest.theme_color, "#000000");
  assert.deepEqual(manifest.share_target, {
    action: "/share",
    method: "POST",
    enctype: "multipart/form-data",
    params: { title: "title", text: "text", url: "url" }
  });
  assert.ok(manifest.icons.some(icon => icon.sizes === "192x192" && icon.purpose === "any"));
  assert.ok(manifest.icons.some(icon => icon.sizes === "512x512" && icon.purpose === "any"));
  assert.ok(manifest.icons.every(icon => icon.purpose === "any"));
});

test("PWA icon files have the declared dimensions", async () => {
  for (const [name, width] of [["icon-any-192.png", 192], ["icon-any-512.png", 512]]) {
    const size = pngSize(await readFile(new URL(name, root)));
    assert.deepEqual(size, { width, height: width });
  }
});

test("service worker handles POST shares and precaches the receiving screen", async () => {
  const worker = await text("sw.js");
  assert.match(worker, /request\.method === "POST"/);
  assert.match(worker, /url\.pathname === "\/share"/);
  assert.match(worker, /request\.formData\(\)/);
  assert.match(worker, /"\/share\.html"/);
  assert.match(worker, /"\/manifest\.json"/);
});

test("both launch pages register or reference the PWA", async () => {
  const index = await text("index.html");
  const app = await text("app.js");
  const share = await text("share.html");
  assert.match(index, /rel="manifest" href="\/manifest\.json"/);
  assert.match(app, /serviceWorker\.register\("\/sw\.js"\)/);
  assert.match(share, /type="module" src="\/share\.js\?v=20261115-reliability"/);
  assert.match(share, /src="\/icon-any-512\.png\?v=home-t-20261122"/);
});

test("スマホ一覧は独立した未抽出ボタン・設定・終了領域と固定タブを備える", async () => {
  const index = await text("index.html"), app = await text("app.js"), styles = await text("styles.css"), sw = await text("sw.js");
  for (const id of ['winningSearch','winningClosed','winningClosedCounts','winningFiltersDialog','settingsReassign','settingsRecheck','balanceRecheckDialog','exportActionContext','exportItemContext','exportBatchContext','unitPriceInput']) assert.ok(index.includes(`id="${id}"`));
  assert.match(index, /class="main-tabs"/);
  assert.match(app, /<span>未抽出<\/span><strong>/);
  assert.match(app, /data-method-product/);
  assert.match(app, /抽出済み.*exported_count/);
  assert.match(app, /Boolean\(winningView.query.trim\(\) && selected.closed.length\)/);
  assert.match(app, /前回取得した一覧を表示しています/);
  assert.match(styles, /\.main-tabs\{position:fixed;[\s\S]*bottom:0/);
  assert.match(styles, /env\(safe-area-inset-bottom/);
  assert.match(styles, /\.product-actions button\{min-height:44px/);
  assert.match(sw, /winning-view.js/);
});

test("全タブ共通の固定ヘッダーと中央スクロール、コンパクトなURL入力欄を備える", async () => {
  const index = await text("index.html");
  const app = await text("app.js");
  const styles = await text("styles.css");
  assert.match(index, /id="headerMonthlyRevenue"/);
  assert.match(index, /id="headerDailyRevenue"/);
  assert.match(app, /api\("\/api\/revenue\/summary"\)/);
  assert.match(app, /document\.body\.dataset\.activeTab = selected/);
  assert.match(styles, /data-operation-mode="production"\]\{height:100dvh;overflow:hidden/);
  assert.match(styles, /env\(safe-area-inset-top/);
  assert.match(styles, /\.tab-page:not\(\.hidden\)\{flex:1 1 auto;min-height:0;overflow-y:auto/);
  assert.match(styles, /\.receive textarea\{height:clamp\(120px,22dvh,190px\)/);
  assert.doesNotMatch(styles, /data-active-tab="receive"\][^\{]*h1/);
});

test("受信完了表示を自動で閉じ、仕分けカードと当選リストの重複表示を省く", async () => {
  const index = await text("index.html");
  const app = await text("app.js");
  const styles = await text("styles.css");
  assert.match(app, /job\.status === "completed"[\s\S]*setTimeout/);
  assert.match(app, /state\.dismissedJobId = job\.id/);
  assert.doesNotMatch(app, /coupon-foot"><strong>\$\{Number\(card\.count/);
  assert.doesNotMatch(index, /id="refreshWinningLists"/);
  assert.match(styles, /\.receive\.panel\{margin:14px 0 0/);
});

test("未判定URLを1件ずつ画像で判定する画面を備える", async () => {
  const index = await text("index.html");
  const app = await text("app.js");
  assert.match(index, /id="imageAnalysisDialog"/);
  assert.match(index, /id="pasteCouponImage"/);
  assert.match(index, /id="couponImageFile"[^>]*accept="image\/png,image\/jpeg,image\/webp"/);
  assert.match(app, /data-image-unresolved/);
  assert.match(app, /navigator\.clipboard\?\.read/);
  assert.match(app, /\/image-analyze/);
  assert.match(app, /\/image-confirm/);
  assert.match(app, /この1件を確定/);
  assert.doesNotMatch(app, /unresolved\.items\.slice\(0,\s*10\)/);
});


test("1件ずつ抽出はAndroid/PWAでnoopenerの戻り値を失敗判定しない", async () => {
  const app = await text("app.js");
  assert.match(app, /window\.open\(state\.exportItem\.value, "_blank", "noopener"\);/);
  assert.doesNotMatch(app, /if \(!opened\) throw new Error\("URLを開けませんでした"\)/);
  assert.match(app, /URLを開きました。確認後「抽出済み・次へ」を押してください。/);
});

test("一時的な通信エラーでカードを消さず復帰時に再取得する", async () => {
  const index = await text("index.html");
  const app = await text("app.js");
  const sw = await text("sw.js");
  assert.match(index, /id="sortingLoadStatus"/);
  assert.match(index, /id="retrySortingLoad"/);
  assert.match(app, /if \(!state\.cardsLoaded\) \$\("cards"\)\.innerHTML/);
  assert.doesNotMatch(app, /\$\("cards"\)\.innerHTML = `<div class="empty error">\$\{esc\(error\.message\)\}<\/div>`/);
  assert.match(app, /document\.addEventListener\("visibilitychange"/);
  assert.match(app, /window\.addEventListener\("focus"/);
  assert.match(app, /document\.hidden/);
  assert.match(sw, /network-read\.js/);
});


test("端末限定ログインUIはローカル非抽出鍵・登録手順とCookie認証を使う",async()=>{
  const index=await text("index.html");
  const app=await text("app.js");
  const device=await text("device-login.js");
  const sw=await text("sw.js");
  assert.match(index,/id="deviceSetupButton"/);
  assert.match(index,/id="devicePairingHash"/);
  assert.match(index,/DEVICE_PAIRING_SHA256/);
  assert.match(app,/loginWithDeviceKey/);
  assert.match(app,/finishDevicePairing/);
  assert.match(device,/generateKey\(\{name:"ECDSA",namedCurve:"P-256"\},false/);
  assert.match(device,/indexedDB/);
  assert.match(device,/\/api\/auth\/device\/verify/);
  assert.doesNotMatch(device,/localStorage/);
  assert.match(sw,/\/device-login\.js/);
});

test("起動直後はログイン画面を出さず、認証結果が出てから切り替える", async () => {
  const index = await text("index.html");
  const app = await text("app.js");
  assert.match(index, /id="bootSplash"/);
  assert.match(index, /id="loginScreen" class="login-screen hidden"/);
  assert.match(app, /function showLogin\(message = ""\) \{\n  state\.authenticated = false;\n  \$\("bootSplash"\)\.classList\.add\("hidden"\)/);
  assert.match(app, /function showApp\(mode\) \{\n  state\.authenticated = true;\n  setMode\(mode\);\n  \$\("bootSplash"\)\.classList\.add\("hidden"\)/);
});

test("1000件抽出ボタンはえらべるPayのカードだけに未抽出件数付きで表示される", async () => {
  const index = await text("index.html"), app = await text("app.js");
  assert.match(index, /<button id="exportBulk1000" class="hidden">1000件抽出<\/button>/);
  assert.match(app, /item\.output_method === "wallet" && remaining > 0/);
  assert.match(app, /Math\.min\(1000, remaining\)\.toLocaleString\(\)\}件抽出（未抽出\$\{remaining\.toLocaleString\(\)\}件）/);
  assert.match(app, /\$\("exportBulk1000"\)\.onclick = \(\) => startBulkExport\("received", 1000\);/);
});
