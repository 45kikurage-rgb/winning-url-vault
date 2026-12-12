// A giftee Box ticket is identified by the UUID in its URL. The same box can
// arrive with a trailing route such as /home or /gifts (for example when the
// URL was copied from the browser address bar after a redirect); those forms
// are the same ticket and must not be stored or exported as separate items.
const GIFTEE_BOX_PATH = /^\/giftee_boxes\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:\/.*)?$/;

export function gifteeBoxKey(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "g4b.giftee.biz" ||
        url.username || url.password || (url.port && url.port !== "443")) return null;
    const match = url.pathname.match(GIFTEE_BOX_PATH);
    return match ? match[1].toLowerCase() : null;
  } catch { return null; }
}

// Canonical form without the trailing route, query, or hash.
export function gifteeBoxUrl(value) {
  const key = gifteeBoxKey(value);
  return key ? `https://g4b.giftee.biz/giftee_boxes/${key}` : null;
}
