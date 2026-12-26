// Screenshot intake: receive up to 30 screenshots as one group, keep the
// group listed, hand out the not-yet-extracted images as a ZIP, and
// delete the image data once handed out (extraction makes it useless).
import { validateCouponImage } from "./image-analysis.js";

export const MAX_SCREENSHOTS_PER_GROUP = 30;

const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export function parseScreenshotUpload(body) {
  const images = Array.isArray(body?.images) ? body.images : [];
  if (!images.length) return { error: "スクリーンショットが選択されていません" };
  if (images.length > MAX_SCREENSHOTS_PER_GROUP) {
    return { error: `一度に受け取れるのは${MAX_SCREENSHOTS_PER_GROUP}枚までです` };
  }
  const parsed = [];
  for (const [index, image] of images.entries()) {
    let dataUri;
    try { dataUri = validateCouponImage(image?.dataUri); }
    catch (error) { return { error: error.message }; }
    const match = dataUri.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/i);
    const contentType = match[1].toLowerCase();
    const rawName = String(image?.name || "").replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 80);
    const filename = rawName || `screenshot-${String(index + 1).padStart(2, "0")}.${EXTENSIONS[contentType]}`;
    parsed.push({ filename, contentType, dataBase64: match[2] });
  }
  return { images: parsed };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Minimal ZIP writer (store method, no compression): screenshots are
// already compressed image formats, so storing keeps this dependency-free.
export function buildZip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const usedNames = new Set();
  for (const entry of entries) {
    let name = entry.filename;
    if (usedNames.has(name)) {
      const dot = name.lastIndexOf(".");
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      let n = 2;
      while (usedNames.has(`${stem}-${n}${ext}`)) n++;
      name = `${stem}-${n}${ext}`;
    }
    usedNames.add(name);
    const nameBytes = encoder.encode(name);
    const data = base64ToBytes(entry.dataBase64);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 filenames
    local.setUint16(8, 0, true); // store
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, data);

    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, 0x02014b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 20, true);
    header.setUint16(8, 0x0800, true);
    header.setUint16(10, 0, true);
    header.setUint32(16, crc, true);
    header.setUint32(20, data.length, true);
    header.setUint32(24, data.length, true);
    header.setUint16(28, nameBytes.length, true);
    header.setUint32(42, offset, true);
    central.push(new Uint8Array(header.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const zip = new Uint8Array(all.reduce((sum, chunk) => sum + chunk.length, 0));
  let position = 0;
  for (const chunk of all) { zip.set(chunk, position); position += chunk.length; }
  return zip;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export async function receiveScreenshots(request, env) {
  const body = await request.json().catch(() => ({}));
  const parsed = parseScreenshotUpload(body);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const groupId = crypto.randomUUID();
  const now = new Date().toISOString();
  const statements = [
    env.DB.prepare("INSERT INTO screenshot_groups (id, total_count, extracted_count, created_at) VALUES (?, ?, 0, ?)")
      .bind(groupId, parsed.images.length, now),
    ...parsed.images.map(image => env.DB.prepare(
      "INSERT INTO screenshot_images (id, group_id, filename, content_type, data_base64, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), groupId, image.filename, image.contentType, image.dataBase64, now)),
  ];
  await env.DB.batch(statements);
  return json({ ok: true, groupId, count: parsed.images.length });
}

export async function listScreenshotGroups(env) {
  const { results } = await env.DB.prepare(
    `SELECT g.id, g.total_count, g.extracted_count, g.created_at,
       (SELECT COUNT(*) FROM screenshot_images i WHERE i.group_id = g.id) AS remaining_count
     FROM screenshot_groups g ORDER BY g.created_at DESC LIMIT 50`).all();
  return json({ ok: true, groups: results.map(row => ({
    id: row.id, totalCount: row.total_count, extractedCount: row.extracted_count,
    remainingCount: row.remaining_count, createdAt: row.created_at,
  })) });
}

// Hand out every remaining image (one group, or all groups when groupId
// is null) as a ZIP, then delete the handed-out image data so the
// unextracted count drops to match what was taken.
export async function downloadScreenshotZip(env, groupId) {
  const query = groupId
    ? env.DB.prepare("SELECT id, group_id, filename, data_base64 FROM screenshot_images WHERE group_id = ? ORDER BY created_at, filename").bind(groupId)
    : env.DB.prepare("SELECT id, group_id, filename, data_base64 FROM screenshot_images ORDER BY created_at, filename");
  const { results } = await query.all();
  if (!results.length) return json({ ok: false, error: "未抽出のスクリーンショットがありません" }, 404);
  const zip = buildZip(results.map(row => ({ filename: row.filename, dataBase64: row.data_base64 })));
  const perGroup = new Map();
  for (const row of results) perGroup.set(row.group_id, (perGroup.get(row.group_id) || 0) + 1);
  const statements = [];
  for (const [id, count] of perGroup) {
    statements.push(env.DB.prepare("DELETE FROM screenshot_images WHERE group_id = ?").bind(id));
    statements.push(env.DB.prepare("UPDATE screenshot_groups SET extracted_count = extracted_count + ? WHERE id = ?").bind(count, id));
  }
  await env.DB.batch(statements);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  return new Response(zip, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="screenshots-${stamp}.zip"`,
      "x-screenshot-count": String(results.length),
    },
  });
}
