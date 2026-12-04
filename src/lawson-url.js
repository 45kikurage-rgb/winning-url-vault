// Grouping key for "the same coupon campaign": LDCP URLs that share a
// campaignId are the same coupon kind issued to different accounts; only
// encDataCode differs per ticket. Returns null for non-LDCP values.
export function lawsonCampaignKey(value) {
  if (!lawsonLoginUrl(value)) return null;
  try {
    const campaign = new URL(value).searchParams.get("campaignId");
    return campaign ? `ldcp:${campaign}` : null;
  } catch { return null; }
}

// Keep coupon credentials and query bytes intact; change only the known route.
export function lawsonLoginUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "apli.lawson.jp" ||
        url.username || url.password || (url.port && url.port !== "443") ||
        !/^\/ldcp\/(?:coupon|login)\/?$/.test(url.pathname)) return null;
    const campaigns = url.searchParams.getAll("campaignId");
    const codes = url.searchParams.getAll("encDataCode");
    if (campaigns.length !== 1 || !/^[A-Za-z0-9_-]{1,100}$/.test(campaigns[0]) ||
        codes.length !== 1 || !/^[A-Za-z0-9_+\/-]{8,512}={0,2}$/.test(codes[0])) return null;
    return String(value).replace(/(https:\/\/[^/?#]+)\/ldcp\/coupon(?=\/?(?:[?#]|$))/, "$1/ldcp/login");
  } catch { return null; }
}
