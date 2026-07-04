/*
 * SmartCart — fake listing detector
 *
 * All tunable knobs live at the top of this file (same convention as
 * GatewayBlock's youtube-adblock.js): trusted domains, red-flag terms,
 * and scoring weights. Adjust these lists to tune sensitivity.
 *
 * Scoring: each signal adds points to a 0–100 risk score.
 *   0–24  = "ok"      (looks legit)
 *   25–54 = "caution" (something is off — read the reasons)
 *   55+   = "risk"    (high risk of a fake/scam listing)
 */

const DF_TRUSTED_DOMAINS = [
  "amazon.com", "amazon.ca", "amazon.co.uk", "walmart.com", "target.com",
  "bestbuy.com", "costco.com", "homedepot.com", "lowes.com", "ebay.com",
  "etsy.com", "apple.com", "nike.com", "adidas.com", "samsung.com",
  "newegg.com", "bhphotovideo.com", "wayfair.com", "macys.com",
  "nordstrom.com", "sephora.com", "ulta.com", "gamestop.com", "rei.com",
  "dickssportinggoods.com", "chewy.com", "zappos.com", "shein.com",
  "aliexpress.com", "temu.com"
];

// Brands whose lookalike domains scammers commonly register.
const DF_BRAND_NAMES = [
  "amazon", "walmart", "target", "bestbuy", "costco", "apple", "nike",
  "adidas", "samsung", "sony", "lego", "rolex", "gucci", "louisvuitton",
  "rayban", "oakley", "northface", "yeti", "dyson", "stanley", "ugg",
  "newbalance", "jordan", "supreme", "pandora", "michaelkors", "coach"
];

const DF_SUSPICIOUS_TLDS = [
  ".top", ".shop", ".icu", ".xyz", ".club", ".online", ".buzz", ".live",
  ".vip", ".site", ".store", ".bid", ".loan", ".win", ".date", ".stream"
];

const DF_REPLICA_TERMS = [
  "replica", "1:1", "aaa quality", "aaa+", "mirror quality", "ua quality",
  "unauthorized authentic", "inspired by", "copy of", "same as original",
  "factory seconds", "oem quality", "dupe for", "knockoff", "knock-off"
];

const DF_PAYMENT_FLAGS = [
  "western union", "moneygram", "wire transfer only", "zelle only",
  "cashapp only", "venmo only", "bitcoin only", "crypto only",
  "gift card payment", "pay by gift card"
];

const DF_ACCESSORY_TERMS = [
  "case for", "cover for", "compatible with", "designed for", "fits ",
  "replacement for", "case cover", "screen protector", "charging cable",
  "charger for", "strap for", "band for", "skin for", "stand for",
  "holder for", "mount for", "adapter for", "tips for", "ear tips"
];

const DF_URGENCY_PATTERNS = [
  /only\s+\d+\s+left/i,
  /\d+\s+people\s+(are\s+)?(viewing|looking)/i,
  /offer\s+ends\s+in/i,
  /hurry[^a-z]/i,
  /flash\s+sale\s+ends/i,
  /\b\d{1,2}:\d{2}(:\d{2})?\s*(left|remaining)/i
];

const DF_WEIGHTS = {
  lookalikeDomain: 40,
  suspiciousTld: 25,
  hugeDiscountClaim: 20,
  urgencyTheater: 12,
  replicaTerms: 35,
  paymentFlags: 30,
  noHttps: 15,
  weakSeller: 18,
  unreviewedSuperlatives: 10,
  noPolicyPages: 12,
  priceTooGoodVsMarket: 30,
  trustedDomainCredit: -35
};

// Comparison results whose title matches the query worse than this are
// treated as a different product and dropped (0..1 token overlap).
const DF_MIN_MATCH_SIMILARITY = 0.35;

// A result priced below this fraction of the median comparable price is
// quarantined as "too good to be true".
const DF_PRICE_FLOOR_RATIO = 0.42;

/* ------------------------------------------------------------------ */

const DF_STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "for", "with", "of", "in", "on", "to",
  "new", "by", "at", "from", "is", "are", "it", "its", "this", "that",
  "pack", "set", "pcs", "piece", "pieces", "count", "size", "color"
]);

function dfTokens(text) {
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter(t => t.length > 1 && !DF_STOPWORDS.has(t));
}

// Jaccard-ish similarity weighted toward the shorter token set, so a
// short query matching inside a long listing title still scores well.
function dfSimilarity(a, b) {
  const ta = new Set(dfTokens(a));
  const tb = new Set(dfTokens(b));
  if (!ta.size || !tb.size) return 0;
  let overlap = 0;
  for (const t of ta) if (tb.has(t)) overlap++;
  return overlap / Math.min(ta.size, tb.size);
}

function dfBaseDomain(hostname) {
  const parts = (hostname || "").toLowerCase().replace(/^www\./, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  // crude eTLD handling for co.uk-style suffixes
  const twoPart = parts.slice(-2).join(".");
  if (["co.uk", "com.au", "co.jp", "com.br", "co.nz"].includes(twoPart)) {
    return parts.slice(-3).join(".");
  }
  return twoPart;
}

function dfEditDistance(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[m][n];
}

function dfMedian(nums) {
  const s = nums.filter(n => Number.isFinite(n) && n > 0).sort((x, y) => x - y);
  if (!s.length) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function dfParsePrice(text) {
  if (typeof text === "number") return text;
  const m = (text || "").replace(/,/g, "").match(/(\d+(?:\.\d{1,2})?)/);
  return m ? parseFloat(m[1]) : null;
}

/*
 * Analyze the page the user is currently on.
 * `info` comes from content.js extraction:
 *   { url, title, price, sellerName, sellerFeedbackPct, sellerFeedbackCount,
 *     reviewCount, bodyText, isMarketplaceThirdParty }
 * Returns { score, verdict, reasons: [string] }
 */
function dfAnalyzePage(info) {
  const reasons = [];
  let score = 0;
  const url = new URL(info.url);
  const domain = dfBaseDomain(url.hostname);
  const trusted = DF_TRUSTED_DOMAINS.includes(domain);
  const body = (info.bodyText || "").toLowerCase().slice(0, 200000);
  const title = (info.title || "").toLowerCase();

  const bareName = domain.split(".")[0].replace(/[-_0-9]/g, "");
  for (const brand of DF_BRAND_NAMES) {
    if (bareName === brand) continue; // it IS the brand's own domain
    if (bareName.includes(brand) || dfEditDistance(bareName, brand) <= 1) {
      if (!trusted) {
        score += DF_WEIGHTS.lookalikeDomain;
        reasons.push(`Domain "${domain}" imitates the brand "${brand}" — classic fake-store pattern`);
      }
      break;
    }
  }

  if (!trusted && DF_SUSPICIOUS_TLDS.some(t => domain.endsWith(t))) {
    score += DF_WEIGHTS.suspiciousTld;
    reasons.push(`"${domain}" uses a domain ending common among throwaway scam stores`);
  }

  const discount = body.match(/(\d{2,3})\s*%\s*off/);
  if (discount && parseInt(discount[1], 10) >= 70 && !trusted) {
    score += DF_WEIGHTS.hugeDiscountClaim;
    reasons.push(`Advertises ${discount[1]}% off — extreme discounts are the #1 fake-shop lure`);
  }

  const urgencyHits = DF_URGENCY_PATTERNS.filter(p => p.test(body)).length;
  if (urgencyHits >= 2) {
    score += DF_WEIGHTS.urgencyTheater;
    reasons.push("Multiple fake-urgency widgets (countdowns, 'only N left', 'people viewing')");
  }

  const replicaHit = DF_REPLICA_TERMS.find(t => title.includes(t) || body.includes(t));
  if (replicaHit) {
    score += DF_WEIGHTS.replicaTerms;
    reasons.push(`Listing text contains "${replicaHit}" — signals a counterfeit/replica product`);
  }

  const payHit = DF_PAYMENT_FLAGS.find(t => body.includes(t));
  if (payHit) {
    score += DF_WEIGHTS.paymentFlags;
    reasons.push(`Sketchy payment method mentioned: "${payHit}" — no buyer protection`);
  }

  if (url.protocol !== "https:") {
    score += DF_WEIGHTS.noHttps;
    reasons.push("Page is not using HTTPS — never enter payment details here");
  }

  if (info.sellerFeedbackPct != null && info.sellerFeedbackPct < 95) {
    score += DF_WEIGHTS.weakSeller;
    reasons.push(`Seller feedback is only ${info.sellerFeedbackPct}% positive`);
  } else if (info.sellerFeedbackCount != null && info.sellerFeedbackCount < 10) {
    score += DF_WEIGHTS.weakSeller;
    reasons.push(`Seller has almost no track record (${info.sellerFeedbackCount} ratings)`);
  }
  if (info.isMarketplaceThirdParty && /^[a-z]*[0-9]{3,}[a-z0-9-]*$/i.test(info.sellerName || "")) {
    score += DF_WEIGHTS.weakSeller;
    reasons.push(`Third-party seller "${info.sellerName}" has a throwaway-style name`);
  }

  if ((info.reviewCount === 0 || info.reviewCount == null) &&
      /(best\s*seller|top\s*rated|#1\s*rated)/i.test(body) && !trusted) {
    score += DF_WEIGHTS.unreviewedSuperlatives;
    reasons.push('Claims "best seller / top rated" but has no reviews');
  }

  if (!trusted) {
    const hasPolicy = /return policy|refund policy|contact us|about us/i.test(body);
    if (!hasPolicy) {
      score += DF_WEIGHTS.noPolicyPages;
      reasons.push("No visible return policy or contact info on an unknown store");
    }
  }

  // Marketplace trust only offsets weak circumstantial signals — it must
  // never wash out hard evidence like replica terms or a shady seller.
  if (trusted && score < 25) {
    score += DF_WEIGHTS.trustedDomainCredit;
    reasons.push(`${domain} is a recognized major retailer`);
  } else if (trusted) {
    reasons.push(`${domain} is a major retailer, but this specific listing raised flags`);
  }

  score = Math.max(0, Math.min(100, score));
  const verdict = score >= 55 ? "risk" : score >= 25 ? "caution" : "ok";
  return { score, verdict, reasons, domain, trusted };
}

/*
 * Add a market-price sanity check once cross-retailer results exist.
 * Mutates/extends an analysis from dfAnalyzePage.
 */
function dfApplyPriceAnomaly(analysis, ownPrice, comparablePrices) {
  const median = dfMedian(comparablePrices);
  if (!median || !ownPrice) return analysis;
  analysis.marketMedian = median;
  if (ownPrice < median * DF_PRICE_FLOOR_RATIO && !analysis.trusted) {
    analysis.score = Math.min(100, analysis.score + DF_WEIGHTS.priceTooGoodVsMarket);
    analysis.reasons.push(
      `Price ($${ownPrice}) is far below the market median ($${median.toFixed(2)}) — too good to be true`
    );
    analysis.verdict = analysis.score >= 55 ? "risk" : analysis.score >= 25 ? "caution" : "ok";
  }
  return analysis;
}

/*
 * Vet one cross-retailer search result before showing it to the user.
 * Returns { keep, suspicious, reason }
 */
function dfVetResult(result, query, medianPrice) {
  const sim = dfSimilarity(result.title, query);
  if (sim < DF_MIN_MATCH_SIMILARITY) {
    return { keep: false, suspicious: false, reason: "different product" };
  }
  const t = (result.title || "").toLowerCase();
  // Accessories share the product's brand tokens ("case for AirPods Pro")
  // and can sneak past similarity — catch them before the price checks
  // mislabel a cheap case as a bait listing.
  const q = query.toLowerCase();
  const accessory = DF_ACCESSORY_TERMS.find(term => t.includes(term) && !q.includes(term));
  if (accessory) {
    return { keep: false, suspicious: false, reason: "different product (accessory)" };
  }
  const replicaHit = DF_REPLICA_TERMS.find(term => t.includes(term));
  if (replicaHit) {
    return { keep: false, suspicious: true, reason: `contains "${replicaHit}"` };
  }
  if (medianPrice && result.price && result.price < medianPrice * DF_PRICE_FLOOR_RATIO) {
    return { keep: false, suspicious: true, reason: "price far below market — likely fake or bait" };
  }
  return { keep: true, suspicious: false, reason: "" };
}

// Expose for content.js (both run in the same isolated world).
window.DFDetector = {
  baseDomain: dfBaseDomain,
  analyzePage: dfAnalyzePage,
  applyPriceAnomaly: dfApplyPriceAnomaly,
  vetResult: dfVetResult,
  similarity: dfSimilarity,
  median: dfMedian,
  parsePrice: dfParsePrice
};
