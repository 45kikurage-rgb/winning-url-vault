// Display-only: totals never become product matching conditions.
export function analysisAmount(item) {
  const summary = item?.analysis_amount_summary;
  if (!summary) return "";
  const amounts = summary.totals.map(({ total, unit }) =>
    `${total.toLocaleString("ja-JP", { maximumFractionDigits: 10 })}${unit}`);
  const total = amounts.length ? `合計 ${amounts.join(" / ")}` : "合計金額未取得";
  return summary.unknownCount > 0
    ? `${total}（金額未取得 ${summary.unknownCount}件／全${summary.itemCount}件）`
    : `${total}（${summary.itemCount}件分）`;
}

function requiredConditions(item) {
  try { return JSON.parse(item?.required_conditions || "null"); } catch { return null; }
}

export function isEraberuPay(item) {
  const conditions = requiredConditions(item);
  return conditions?.site === "giftee_box" && conditions?.kind === "box"
    && conditions?.boxCategory === "eraberu_pay";
}

// QUOカードPay cards are created two ways: the code card for
// br.quocardpay.jp/card/<16 alnum> URLs (codeFormat condition, items are
// value_type='quocardpay') and analyzer-judged QUO pages (site condition,
// items are value_type='url'). Both carry the balance on the card page.
export function isQuoCardPay(item) {
  const conditions = requiredConditions(item);
  return conditions?.codeFormat === "quocardpay-url-alnum16"
    || conditions?.site === "quocardpay";
}

// Which balance recheck a winning card supports, or null.
export function balanceRecheckKind(item) {
  if (isEraberuPay(item)) return "eraberu_pay";
  if (isQuoCardPay(item)) return "quocardpay";
  return null;
}

// Mirror of expiryOptionalConditions in src/core.js: tickets whose expiry
// cannot be read (giftee Box, PayPay gift-card links) show no expiry field.
export function isExpiryOptional(item) {
  let conditions;
  try { conditions = JSON.parse(item?.required_conditions || "null"); } catch { return false; }
  return (conditions?.site === "giftee_box" && conditions?.kind === "box")
    || conditions?.site === "paypay"
    || conditions?.site === "zozo";
}
