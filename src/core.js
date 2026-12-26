import { gifteeBoxUrl } from "./giftee-box-url.js";

const GENERIC_NAMES = [
  /^商品名不明$/i,
  /^クーポン$/i,
  /^(?:セブン(?:-?イレブン)?|seven[ -]?eleven)\s*(?:クーポン|coupon)?$/i,
  /^(?:ファミリーマート|ファミマ|familymart)\s*(?:クーポン|coupon)?$/i,
  /^(?:ミスタードーナツ|ミスド)\s*(?:クーポン|ギフト|e?gift)?$/i,
  /^(?:スターバックス|starbucks)\s*(?:クーポン|ギフト|e?gift)?$/i,
];

export function normalizeText(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/[‐‑‒–—―-]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("ja-JP");
}

export function normalizeName(value) {
  return normalizeText(value)
    .replace(/[「」『』【】]/g, "")
    .replace(/\s*([・･/／])\s*/g, "$1");
}

export function normalizeSpecification(value) {
  return normalizeText(value)
    .replace(/\s*(ml|g|kg|l|本|個|枚)\b/gi, "$1")
    .replace(/ｍｌ/gi, "ml");
}

export function normalizeRedeemPlace(value) {
  const normalized = normalizeText(value).replace(/[・･\s-]/g, "");
  if (/^(?:セブンイレブン|7eleven)$/.test(normalized)) return "セブンイレブン";
  if (/^(?:ファミリーマート|ファミリマト|ファミマ|familymart)$/.test(normalized)) return "ファミリーマート";
  if (/^(?:ミスタードーナツ|ミスド)$/.test(normalized)) return "ミスタードーナツ";
  if (/^(?:スターバックス|starbucks)$/.test(normalized)) return "スターバックス";
  if (/^(?:ローソン|lawson)$/.test(normalized)) return "ローソン";
  return normalized;
}

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function isGenericName(value) {
  const candidate = String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim();
  return !candidate || GENERIC_NAMES.some(pattern => pattern.test(candidate));
}

export function codeCard(type) {
  if (type === "cokeon") return {
    sourceType: "cokeon", rawName: "Coke ON ドリンクチケット", normalizedName: "coke on ドリンクチケット",
    displayName: "Coke ON", redeemPlace: "Coke ON", specification: "cd+英数字12文字",
    conditions: { codeFormat: "cd+alnum12", kind: "code" }
  };
  if (type === "paypay") return {
    sourceType: "paypay", rawName: "PayPayギフトカード", normalizedName: "paypayギフトカード",
    displayName: "PayPay", redeemPlace: "PayPay", specification: "16文字英数字",
    conditions: { codeFormat: "alnum16", kind: "code" }
  };
  if (type === "amazon") return {
    sourceType: "amazon", rawName: "Amazonギフト券", normalizedName: "amazonギフト券",
    displayName: "Amazon", redeemPlace: "Amazon", specification: "4-6-4英数字14文字",
    conditions: { codeFormat: "alnum4-6-4", kind: "code" }
  };
  if (type === "quocardpay") return {
    sourceType: "quocardpay", rawName: "QUOカードPay", normalizedName: "quoカードpay",
    displayName: "QUOカードPay", redeemPlace: "QUOカードPay", specification: "バリューコードURL",
    conditions: { codeFormat: "quocardpay-url-alnum16", kind: "digital_gift" }
  };
  return null;
}

function normalizePayPayCode(value) {
  return value.replace(/-/g, "").toUpperCase();
}

export function classifyValue(raw, cokeOnBaseUrl = "https://c.cocacola.co.jp/spn/app/cp/couponcode.html?couponcode=") {
  const text = String(raw || "").normalize("NFKC").trim();
  if (!text) return null;
  if (/^cd[A-Za-z0-9]{12}$/.test(String(raw || "").trim())) {
    const code = String(raw).trim();
    return { type: "cokeon", canonicalValue: code, storedValue: `${cokeOnBaseUrl}${encodeURIComponent(code)}`, code };
  }
  if (/^[A-Za-z0-9]{16}$/.test(text) || /^[A-Za-z0-9]{4}(?:-[A-Za-z0-9]{4}){3}$/.test(text)) {
    const code = normalizePayPayCode(text);
    return { type: "paypay", canonicalValue: code, storedValue: text, code: text };
  }
  // Amazonギフト券 claim codes are 4-6-4 alphanumeric groups. The amount and
  // expiry cannot be read from the code itself, so it lands on a code card
  // priced by unit price, like PayPay codes.
  if (/^[A-Za-z0-9]{4}-[A-Za-z0-9]{6}-[A-Za-z0-9]{4}$/.test(text)) {
    const code = text.toUpperCase();
    return { type: "amazon", canonicalValue: code, storedValue: code, code };
  }
  try {
    const url = new URL(text);
    if (url.protocol !== "https:") return { type: "unknown", canonicalValue: text, storedValue: text, reason: "HTTPS以外のURL" };
    // Official Coke ON links identify the same ticket as its case-sensitive code.
    // Keep the original URL for the user's manual charge; never follow it here.
    if (url.hostname === "c.cocacola.co.jp" && !url.username && !url.password && (!url.port || url.port === "443") &&
        ["/spn/app/cp/linegift.html", "/spn/app/cp/couponcode.html"].includes(url.pathname)) {
      const originalUrl = new URL(String(raw || "").trim());
      const codes = originalUrl.searchParams.getAll("couponcode");
      if (codes.length === 1 && /^cd[A-Za-z0-9]{12}$/.test(codes[0])) {
        return { type:"cokeon", canonicalValue:codes[0], storedValue:String(raw).trim(), code:codes[0] };
      }
      return { type:"unknown", canonicalValue:text, storedValue:text, reason:"Coke ONクーポンコードの形式が不正です" };
    }
    url.hash = "";
    if (url.hostname === "giftcard.paypay.ne.jp") {
      return { type: "paypay", canonicalValue: url.href, storedValue: url.href, code: "" };
    }
    if (url.hostname.toLowerCase() === "br.quocardpay.jp") {
      const match = url.pathname.match(/^\/card\/([A-Za-z0-9]{16})\/?$/);
      if (match) {
        const cleanUrl = `https://br.quocardpay.jp/card/${match[1]}`;
        return { type: "quocardpay", canonicalValue: cleanUrl, storedValue: cleanUrl, code: match[1] };
      }
    }
    // giftee Box URLs identify the ticket by UUID; a trailing route such as
    // /home is the same ticket, so store only the canonical form.
    const gifteeBox = gifteeBoxUrl(text);
    if (gifteeBox) {
      return { type: "url", canonicalValue: gifteeBox, storedValue: gifteeBox, hostname: "g4b.giftee.biz" };
    }
    return { type: "url", canonicalValue: url.href, storedValue: url.href, hostname: url.hostname };
  } catch {
    return { type: "unknown", canonicalValue: text, storedValue: text, reason: "未対応の入力形式" };
  }
}

export function extractInputValues(body, limit = 5000) {
  const values = Array.isArray(body?.values) ? body.values : [];
  const text = typeof body?.text === "string" ? body.text : "";
  const tokens = [...values];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const urls = trimmed.match(/https:\/\/[^\s<>"']+/gi);
    if (urls?.length) tokens.push(...urls.map(value => value.replace(/[.,;、。\])}]+$/, "")));
    else tokens.push(trimmed);
  }
  return tokens.map(value => String(value).trim()).filter(Boolean).slice(0, limit);
}

export function extractValues(body) {
  return [...new Set(extractInputValues(body, 5000))];
}

// Tickets whose expiry cannot be read at recognition time: giftee Box
// (expiry lives inside the box) and PayPay gift-card OneLinks (amount and
// expiry only exist inside the PayPay app). Every stage that would otherwise
// require an expiry must consult this single rule.
export function expiryOptionalConditions(conditions) {
  return (conditions?.site === "giftee_box" && conditions?.kind === "box")
    || conditions?.site === "paypay"
    || conditions?.site === "zozo";
}

export function normalizeAnalysis(result) {
  const site = normalizeText(result?.site || "");
  const kind = normalizeText(result?.kind || "coupon");
  const boxCategory = normalizeText(result?.boxCategory || "");
  const isGifteeBox = site === "giftee_box" && kind === "box";
  const isEraberuPay = isGifteeBox && boxCategory === "eraberu_pay";
  const isAmountSplitGifteeBox = isGifteeBox && boxCategory === "giftee_box";

  const fallbackName = String(result?.product || result?.boxName || "").normalize("NFKC").replace(/\s+/g, " ").trim();
  const rawName = String(
    isEraberuPay ? (result?.groupName || "えらべるPay")
      : isAmountSplitGifteeBox ? (result?.groupName || "giftee Box")
        : (result?.groupName || fallbackName)
  ).normalize("NFKC").replace(/\s+/g, " ").trim();

  const expiresOn = String(result?.expiresOn || "").trim();
  const redeemPlace = normalizeRedeemPlace(result?.redeemPlace || result?.merchant || result?.brand || "");

  let specificationSource = result?.capacity || (result?.size && !["none", "unknown", "mixed"].includes(result.size) ? result.size : "");
  if (isEraberuPay) specificationSource = "";
  if (isAmountSplitGifteeBox) {
    const balance = Number(result?.balance);
    specificationSource = result?.groupSpecification
      || (Number.isFinite(balance) && balance >= 0 ? `${balance}${result?.balanceUnit || "ポイント"}` : "");
  }
  const specification = normalizeSpecification(specificationSource);
  const normalizedName = normalizeName(rawName);

  const conditions = {
    brand: normalizeText(result?.brand || ""),
    kind,
    site,
    size: normalizeText(result?.size || "none")
  };
  if (isGifteeBox) conditions.boxCategory = boxCategory || "other";

  const reasons = [];
  if (result?.status !== "ok") reasons.push(result?.status === "used" ? "使用済みクーポンの商品を特定できません" : result?.message || "解析結果が未確定です");
  if (isGenericName(rawName)) reasons.push("正式商品名ではなく汎用名しか取得できませんでした");
  if (!redeemPlace) reasons.push("利用先がありません");
  if ((!expiresOn || !/^20\d{2}-\d{2}-\d{2}$/.test(expiresOn)) && !expiryOptionalConditions({ site, kind })) reasons.push("使用期限がありません");
  if (["unknown", "mixed"].includes(result?.size)) reasons.push("容量・規格が確定していません");
  if (!site) reasons.push("解析元サイトがありません");

  const requiredConditions = stableJson(conditions);
  const matchKey = [normalizedName, specification, redeemPlace, requiredConditions].join("\u001f");
  return {
    valid: reasons.length === 0,
    reason: [...new Set(reasons)].join(" / "),
    rawName, normalizedName, displayName: rawName.slice(0, 32), redeemPlace,
    specification, expiresOn, requiredConditions, matchKey,
    imageDataUri: /^data:image\/(?:png|jpeg|webp);base64,/i.test(result?.productImageDataUri || "")
      && result.productImageDataUri.length <= 1_500_000 ? result.productImageDataUri : null
  };
}


// Analyzer results can carry the product image twice (a data URI and a raw
// base64 copy, together several hundred KB per URL). The image itself is
// kept once on the product/pending record, never per item: every path that
// persists an analysis onto an item must drop both keys first, the same
// removal the staged finalize applies in SQL.
export function stripAnalysisImages(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (!("productImageDataUri" in value) && !("imageBase64" in value)) return value;
  const copy = { ...value };
  delete copy.productImageDataUri;
  delete copy.imageBase64;
  return copy;
}
