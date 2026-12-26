import test from "node:test";
import assert from "node:assert/strict";
import { classifyValue, codeCard, expiryOptionalConditions, extractInputValues, extractValues, isGenericName, normalizeAnalysis, normalizeName, normalizeRedeemPlace } from "../src/core.js";

test("日本語の長音を商品名と利用先で保持する", () => {
  assert.equal(normalizeName("男梅サワー 350ml"), "男梅サワー 350ml");
  assert.equal(normalizeRedeemPlace("ファミリーマート"), "ファミリーマート");
  assert.equal(normalizeRedeemPlace("ファミリマト"), "ファミリーマート");
});

test("汎用名は解析成功として扱わない", () => {
  for (const name of ["セブン-イレブン クーポン", "セブンイレブン クーポン", "ファミリーマート クーポン", "商品名不明"]) {
    assert.equal(isGenericName(name), true, name);
  }
  assert.equal(isGenericName("セブンカフェ カフェラテ 300ml"), false);
});

test("全必須情報がそろった結果だけ有効になる", () => {
  const valid = normalizeAnalysis({ status:"ok", site:"seven", kind:"coupon", product:"セブンカフェ カフェラテ", capacity:"300ml", size:"other", redeemPlace:"セブン-イレブン", expiresOn:"2026-10-31" });
  assert.equal(valid.valid, true);
  const noExpiry = normalizeAnalysis({ status:"ok", site:"seven", kind:"coupon", product:"セブンカフェ カフェラテ", capacity:"300ml", size:"other", redeemPlace:"セブン-イレブン" });
  assert.equal(noExpiry.valid, false);
  assert.match(noExpiry.reason, /使用期限/);
});

test("PayPayギフトカードは使用期限なしでも有効になる", () => {
  const paypay = normalizeAnalysis({ status:"ok", site:"paypay", kind:"gift", brand:"PayPay", product:"PayPayギフトカード", size:"none", redeemPlace:"PayPay", expiresOn:null });
  assert.equal(paypay.valid, true);
  assert.equal(paypay.expiresOn, "");
  assert.equal(paypay.displayName, "PayPayギフトカード");
});

test("容量・利用先・商品条件の差は別の照合キーになる", () => {
  const base = { status:"ok", site:"seven", kind:"coupon", product:"対象商品", size:"other", redeemPlace:"セブンイレブン", expiresOn:"2026-10-31" };
  const a = normalizeAnalysis({ ...base, capacity:"350ml" });
  const b = normalizeAnalysis({ ...base, capacity:"500ml" });
  const c = normalizeAnalysis({ ...base, capacity:"350ml", site:"familymart", redeemPlace:"ファミリーマート" });
  assert.notEqual(a.matchKey, b.matchKey);
  assert.notEqual(a.matchKey, c.matchKey);
});

test("表示名は照合キーへ入らない", () => {
  const input = { status:"ok", site:"seven", kind:"coupon", product:"正式商品名 350ml", capacity:"350ml", size:"350", redeemPlace:"セブンイレブン", expiresOn:"2026-10-31" };
  const a = normalizeAnalysis(input);
  const b = normalizeAnalysis({ ...input, display_name:"短縮表示" });
  assert.equal(a.matchKey, b.matchKey);
});

test("Coke ONとPayPayの現行形式を分離判定する", () => {
  const coke = classifyValue("cdAb12Cd34Ef56");
  assert.equal(coke.type, "cokeon");
  assert.equal(coke.storedValue, "https://c.cocacola.co.jp/spn/app/cp/couponcode.html?couponcode=cdAb12Cd34Ef56");
  assert.equal(classifyValue("ABCD-EFGH-IJKL-MNOP").type, "paypay");
  assert.equal(classifyValue("ABCDEFGHIJKLMNOP").type, "paypay");
  assert.equal(classifyValue("https://giftcard.paypay.ne.jp/card/example").type, "paypay");
});

test("Amazonギフト券の4-6-4コードを専用カードとして判定する", () => {
  const amazon = classifyValue("ABCD-EFGHIJ-KLMN");
  assert.equal(amazon.type, "amazon");
  assert.equal(amazon.code, "ABCD-EFGHIJ-KLMN");
  assert.equal(amazon.canonicalValue, "ABCD-EFGHIJ-KLMN");
  assert.equal(amazon.storedValue, "ABCD-EFGHIJ-KLMN");

  // Lowercase input is the same ticket.
  assert.equal(classifyValue("abcd-efghij-klmn").canonicalValue, amazon.canonicalValue);

  // Neighbouring shapes stay with their own types or unknown.
  assert.equal(classifyValue("ABCD-EFGH-IJKL-MNOP").type, "paypay");
  assert.equal(classifyValue("ABCDEFGHIJKLMN").type, "unknown");
  assert.equal(classifyValue("ABCD-EFGHI-KLMN").type, "unknown");

  const card = codeCard("amazon");
  assert.equal(card.rawName, "Amazonギフト券");
  assert.equal(card.displayName, "Amazon");
  assert.equal(card.conditions.codeFormat, "alnum4-6-4");
});

test("QUOカードPayのバリューコードURLを専用カードとして判定する", () => {
  const quo = classifyValue("https://br.quocardpay.jp/card/A1B2C3D4E5F6G7H8");
  assert.equal(quo.type, "quocardpay");
  assert.equal(quo.code, "A1B2C3D4E5F6G7H8");
  assert.equal(quo.canonicalValue, "https://br.quocardpay.jp/card/A1B2C3D4E5F6G7H8");

  const tracked = classifyValue("https://br.quocardpay.jp/card/A1B2C3D4E5F6G7H8?source=line#gift");
  assert.equal(tracked.type, "quocardpay");
  assert.equal(tracked.canonicalValue, quo.canonicalValue);

  assert.equal(classifyValue("https://br.quocardpay.jp/help").type, "url");
});

test("受信テキストはURL抽出と入力内重複排除を行う", () => {
  const values = extractValues({ text:"https://example.com/a\nhttps://example.com/a\ncdAb12Cd34Ef56" });
  assert.deepEqual(values, ["https://example.com/a", "cdAb12Cd34Ef56"]);
  assert.deepEqual(extractInputValues({ text:"https://example.com/a\nhttps://example.com/a" }),
    ["https://example.com/a", "https://example.com/a"]);
});


test("えらべるPayは残高が違っても同じ判定グループになる", () => {
  const base = {
    status:"ok", site:"giftee_box", kind:"box", boxCategory:"eraberu_pay",
    groupName:"えらべるPay", redeemPlace:"giftee Box", size:"none"
  };
  const a = normalizeAnalysis({ ...base, balance:411, balanceUnit:"ポイント" });
  const b = normalizeAnalysis({ ...base, balance:1000, balanceUnit:"ポイント" });
  assert.equal(a.valid, true);
  assert.equal(a.rawName, "えらべるPay");
  assert.equal(a.specification, "");
  assert.equal(a.expiresOn, "");
  assert.equal(a.matchKey, b.matchKey);
});

test("giftee Boxは残高ポイントごとに別判定グループになる", () => {
  const base = {
    status:"ok", site:"giftee_box", kind:"box", boxCategory:"giftee_box",
    groupName:"giftee Box", redeemPlace:"giftee Box", size:"none", balanceUnit:"ポイント"
  };
  const a = normalizeAnalysis({ ...base, balance:500, groupSpecification:"500ポイント" });
  const b = normalizeAnalysis({ ...base, balance:1000, groupSpecification:"1000ポイント" });
  assert.equal(a.valid, true);
  assert.equal(a.rawName, "giftee Box");
  assert.equal(a.specification, "500ポイント");
  assert.equal(b.specification, "1000ポイント");
  assert.notEqual(a.matchKey, b.matchKey);
});

test("期限なし許可はgiftee Box本体だけに限定する", () => {
  const gift = normalizeAnalysis({
    status:"ok", site:"giftee_box", kind:"gift", product:"交換済みギフト",
    brand:"ブランド", redeemPlace:"ブランド", size:"none"
  });
  assert.equal(gift.valid, false);
  assert.match(gift.reason, /使用期限/);
});

test("期限が読めないサイトだけ期限任意になる", () => {
  assert.equal(expiryOptionalConditions({ site: "paypay", kind: "gift" }), true);
  assert.equal(expiryOptionalConditions({ site: "zozo", kind: "gift" }), true);
  assert.equal(expiryOptionalConditions({ site: "giftee_box", kind: "box" }), true);
  assert.equal(expiryOptionalConditions({ site: "giftee_box", kind: "coupon" }), false);
  assert.equal(expiryOptionalConditions({ site: "seven", kind: "coupon" }), false);
  assert.equal(expiryOptionalConditions(null), false);
  assert.equal(expiryOptionalConditions({}), false);
});
