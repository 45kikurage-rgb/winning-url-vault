import test from "node:test";
import assert from "node:assert/strict";
import { gifteeBoxKey, gifteeBoxUrl } from "../src/giftee-box-url.js";
import { classifyValue } from "../src/core.js";

const uuidA = "11111111-2222-4333-8444-555555555555";
const canonicalA = `https://g4b.giftee.biz/giftee_boxes/${uuidA}`;

test("giftee Box URLは末尾ルートやクエリを落として正規形になる", () => {
  assert.equal(gifteeBoxUrl(canonicalA), canonicalA);
  assert.equal(gifteeBoxUrl(`${canonicalA}/home`), canonicalA);
  assert.equal(gifteeBoxUrl(`${canonicalA}/gifts`), canonicalA);
  assert.equal(gifteeBoxUrl(`${canonicalA}/`), canonicalA);
  assert.equal(gifteeBoxUrl(`${canonicalA}?utm_source=test#fragment`), canonicalA);
  assert.equal(gifteeBoxUrl(`https://g4b.giftee.biz/giftee_boxes/${uuidA.toUpperCase()}/home`), canonicalA);
  assert.equal(gifteeBoxKey(`${canonicalA}/home`), uuidA);
});

test("giftee Box以外は正規化対象にならない", () => {
  assert.equal(gifteeBoxUrl(`https://example.com/giftee_boxes/${uuidA}`), null);
  assert.equal(gifteeBoxUrl("https://g4b.giftee.biz/giftee_boxes/not-a-uuid"), null);
  assert.equal(gifteeBoxUrl("https://g4b.giftee.biz/giftee_boxes/"), null);
  assert.equal(gifteeBoxUrl(`http://g4b.giftee.biz/giftee_boxes/${uuidA}`), null);
  assert.equal(gifteeBoxUrl(`https://user:pass@g4b.giftee.biz/giftee_boxes/${uuidA}`), null);
  assert.equal(gifteeBoxUrl(`https://g4b.giftee.biz:8443/giftee_boxes/${uuidA}`), null);
  assert.equal(gifteeBoxUrl("not a url"), null);
  assert.equal(gifteeBoxKey(`https://wallet.example.test/${uuidA}`), null);
});

test("取り込み判定では通常形と/home付きが同じ券になる", () => {
  const plain = classifyValue(canonicalA);
  const home = classifyValue(`${canonicalA}/home`);
  assert.equal(plain.type, "url");
  assert.equal(plain.canonicalValue, canonicalA);
  assert.equal(home.canonicalValue, plain.canonicalValue);
  assert.equal(home.storedValue, canonicalA);
  assert.equal(home.hostname, "g4b.giftee.biz");
});
