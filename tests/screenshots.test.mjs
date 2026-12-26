import test from "node:test";
import assert from "node:assert/strict";
import { parseScreenshotUpload, buildZip, crc32 } from "../src/screenshots.js";

const png = "data:image/png;base64,iVBORw0KGgo=";

test("screenshot upload accepts up to 30 images as one group", () => {
  const parsed = parseScreenshotUpload({ images: [{ name: "a.png", dataUri: png }, { dataUri: png }] });
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.images.length, 2);
  assert.equal(parsed.images[0].filename, "a.png");
  assert.equal(parsed.images[1].filename, "screenshot-02.png");
  assert.equal(parseScreenshotUpload({ images: [] }).error, "スクリーンショットが選択されていません");
  assert.match(parseScreenshotUpload({ images: Array(31).fill({ dataUri: png }) }).error, /30枚まで/);
  assert.match(parseScreenshotUpload({ images: [{ dataUri: "data:text/plain;base64,AAAA" }] }).error, /PNG・JPEG・WebP/);
});

test("zip stores entries with crc and deduplicates names", () => {
  const zip = buildZip([
    { filename: "a.png", dataBase64: "aGVsbG8=" },
    { filename: "a.png", dataBase64: "d29ybGQ=" },
  ]);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint32(14, true), crc32(new TextEncoder().encode("hello")));
  const text = new TextDecoder().decode(zip);
  assert.ok(text.includes("a.png"));
  assert.ok(text.includes("a-2.png"));
  assert.equal(view.getUint16(zip.length - 22 + 10, true), 2);
});
