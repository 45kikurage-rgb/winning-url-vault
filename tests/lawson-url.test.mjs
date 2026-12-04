import test from "node:test";
import assert from "node:assert/strict";
import { lawsonLoginUrl, lawsonCampaignKey } from "../src/lawson-url.js";

const couponA = "https://apli.lawson.jp/ldcp/coupon/?campaignId=camp123&encDataCode=QUJDREVGR0hJSg==";
const couponB = "https://apli.lawson.jp/ldcp/coupon/?campaignId=camp123&encDataCode=MTIzNDU2Nzg5MA==";
const otherCampaign = "https://apli.lawson.jp/ldcp/coupon/?campaignId=other999&encDataCode=QUJDREVGR0hJSg==";

test("LDCPのログインURL変換は従来どおり動く", () => {
  assert.equal(lawsonLoginUrl(couponA), "https://apli.lawson.jp/ldcp/login/?campaignId=camp123&encDataCode=QUJDREVGR0hJSg==");
  assert.equal(lawsonLoginUrl("https://example.com/ldcp/coupon/?campaignId=camp123&encDataCode=QUJDREVGR0hJSg=="), null);
});

test("同じキャンペーンのLDCPは同じグループキーになり、別キャンペーンや対象外URLは分かれる", () => {
  assert.equal(lawsonCampaignKey(couponA), "ldcp:camp123");
  assert.equal(lawsonCampaignKey(couponB), "ldcp:camp123");
  assert.equal(lawsonCampaignKey(otherCampaign), "ldcp:other999");
  assert.equal(lawsonCampaignKey("https://coupon.sej.co.jp/order/cpnsp_03.do?hansoku_id=x"), null);
  assert.equal(lawsonCampaignKey("not a url"), null);
  assert.equal(lawsonCampaignKey("https://apli.lawson.jp/ldcp/coupon/?campaignId=camp123"), null);
});
