/*
 * SmartCart — background script
 * Fetches live search results from other retailers and parses out
 * title/price/url. Retailers rotate their markup and some bot-block
 * automated fetches — every fetcher fails soft, and content.js falls
 * back to plain search links so the user always gets something.
 *
 * Safari runs this as a non-persistent background page, so DOMParser
 * is available (unlike a Chrome MV3 service worker).
 */

const api = typeof browser !== "undefined" ? browser : chrome;

const FETCH_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map(); // query -> { at, payload }

function searchLinks(q) {
  const e = encodeURIComponent(q);
  return [
    { retailer: "Google Shopping", url: `https://www.google.com/search?tbm=shop&q=${e}` },
    { retailer: "Amazon", url: `https://www.amazon.com/s?k=${e}` },
    { retailer: "eBay", url: `https://www.ebay.com/sch/i.html?_nkw=${e}` },
    { retailer: "Walmart", url: `https://www.walmart.com/search?q=${e}` },
    { retailer: "Target", url: `https://www.target.com/s?searchTerm=${e}` },
    { retailer: "Best Buy", url: `https://www.bestbuy.com/site/searchpage.jsp?st=${e}` }
  ];
}

async function fetchDoc(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      credentials: "omit",
      headers: { "Accept": "text/html,application/xhtml+xml" }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    return new DOMParser().parseFromString(html, "text/html");
  } finally {
    clearTimeout(timer);
  }
}

function parsePrice(text) {
  const m = (text || "").replace(/,/g, "").match(/\$?\s*(\d+(?:\.\d{1,2})?)/);
  return m ? parseFloat(m[1]) : null;
}

/* ---------------- per-retailer fetchers ---------------- */

async function searchEbay(q) {
  const doc = await fetchDoc(
    `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q)}&_sop=15&LH_BIN=1`);
  const out = [];
  for (const li of doc.querySelectorAll("li.s-item, li[data-viewport]")) {
    const titleEl = li.querySelector(".s-item__title, .s-card__title");
    const priceEl = li.querySelector(".s-item__price, .s-card__price");
    const linkEl = li.querySelector("a.s-item__link, a[href*='/itm/']");
    if (!titleEl || !priceEl || !linkEl) continue;
    const title = titleEl.textContent.trim();
    if (!title || /shop on ebay/i.test(title)) continue;
    out.push({
      retailer: "eBay",
      title,
      price: parsePrice(priceEl.textContent),
      url: linkEl.href.split("?")[0]
    });
    if (out.length >= 6) break;
  }
  return out;
}

async function searchAmazon(q) {
  const doc = await fetchDoc(`https://www.amazon.com/s?k=${encodeURIComponent(q)}`);
  const out = [];
  for (const div of doc.querySelectorAll('div[data-component-type="s-search-result"]')) {
    if (div.querySelector('[data-component-type="sp-sponsored-result"], .puis-sponsored-label-text')) continue;
    const titleEl = div.querySelector("h2 span");
    const priceEl = div.querySelector(".a-price .a-offscreen");
    const linkEl = div.querySelector("h2 a, a.a-link-normal[href*='/dp/']");
    if (!titleEl || !priceEl || !linkEl) continue;
    const href = linkEl.getAttribute("href") || "";
    out.push({
      retailer: "Amazon",
      title: titleEl.textContent.trim(),
      price: parsePrice(priceEl.textContent),
      url: href.startsWith("http") ? href : "https://www.amazon.com" + href.split("/ref=")[0]
    });
    if (out.length >= 6) break;
  }
  if (!out.length) throw new Error("no results parsed (likely bot-blocked)");
  return out;
}

async function searchBestBuy(q) {
  const doc = await fetchDoc(
    `https://www.bestbuy.com/site/searchpage.jsp?st=${encodeURIComponent(q)}`);
  const out = [];
  for (const li of doc.querySelectorAll(".sku-item, li.sku-item")) {
    const titleEl = li.querySelector("h4.sku-title a, .sku-header a");
    const priceEl = li.querySelector('[data-testid="customer-price"] span, .priceView-customer-price > span');
    if (!titleEl || !priceEl) continue;
    const href = titleEl.getAttribute("href") || "";
    out.push({
      retailer: "Best Buy",
      title: titleEl.textContent.trim(),
      price: parsePrice(priceEl.textContent),
      url: href.startsWith("http") ? href : "https://www.bestbuy.com" + href
    });
    if (out.length >= 6) break;
  }
  if (!out.length) throw new Error("no results parsed");
  return out;
}

async function searchWalmart(q) {
  // Walmart is aggressively bot-protected; parse the embedded Next.js JSON
  // when we get real HTML, otherwise fail soft to a search link.
  const doc = await fetchDoc(`https://www.walmart.com/search?q=${encodeURIComponent(q)}`);
  const script = doc.querySelector("script#__NEXT_DATA__");
  if (!script) throw new Error("bot-blocked");
  const data = JSON.parse(script.textContent);
  const stacks = data?.props?.pageProps?.initialData?.searchResult?.itemStacks || [];
  const out = [];
  for (const stack of stacks) {
    for (const item of stack.items || []) {
      if (!item.name || item.__typename === "AdPlaceholder") continue;
      const price = item.priceInfo?.linePrice || item.price?.priceString || item.priceInfo?.currentPrice?.priceString;
      out.push({
        retailer: "Walmart",
        title: item.name,
        price: parsePrice(String(price || "")),
        url: item.canonicalUrl ? "https://www.walmart.com" + item.canonicalUrl : `https://www.walmart.com/search?q=${encodeURIComponent(q)}`
      });
      if (out.length >= 6) return out;
    }
  }
  if (!out.length) throw new Error("no results parsed");
  return out;
}

const FETCHERS = [
  { host: "ebay.", name: "eBay", fn: searchEbay },
  { host: "amazon.", name: "Amazon", fn: searchAmazon },
  { host: "bestbuy.", name: "Best Buy", fn: searchBestBuy },
  { host: "walmart.", name: "Walmart", fn: searchWalmart }
];

async function runCompare(query, gtin, excludeHost) {
  const key = (gtin || query).toLowerCase();
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.payload;

  // A UPC/GTIN search is far more precise where supported (eBay handles it).
  const q = query;
  const active = FETCHERS.filter(f => !(excludeHost || "").includes(f.host.replace(/\.$/, "")));

  const settled = await Promise.allSettled(active.map(f => f.fn(gtin || q)));
  const results = [];
  const errors = [];
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") results.push(...s.value);
    else errors.push(active[i].name);
  });

  // If a GTIN search came back empty, retry those fetchers with the title.
  if (gtin && !results.length) {
    const retry = await Promise.allSettled(active.map(f => f.fn(q)));
    retry.forEach(s => { if (s.status === "fulfilled") results.push(...s.value); });
  }

  const payload = { results, errors, links: searchLinks(q) };
  cache.set(key, { at: Date.now(), payload });
  return payload;
}

/* ---------------- coupon offers (aggregator scrape) ---------------- */

const couponCache = new Map(); // domain -> { at, payload }

// CouponFollow keeps codes click-to-reveal, but titles, discounts,
// verified dates and success stats are in the listing page — enough to
// rank offers and deep-link the user straight to the reveal.
async function fetchCouponOffers(domain) {
  const doc = await fetchDoc(`https://couponfollow.com/site/${encodeURIComponent(domain)}`);
  const offers = [];
  for (const card of doc.querySelectorAll("article.offer-card")) {
    const title = (card.querySelector(".offer-title")?.textContent || "").trim();
    if (!title) continue;
    const discountText = (card.querySelector(".discount-box .text")?.textContent || "").trim();
    const discountSuffix = (card.querySelector(".discount-box .suffix")?.textContent || "").trim();
    const cid = card.getAttribute("data-cid") || card.getAttribute("data-id");
    offers.push({
      title,
      discount: discountText ? `${discountText} ${discountSuffix}`.trim() : "",
      hasCode: (card.getAttribute("data-has-code") || "").toLowerCase() === "true",
      verifiedOn: card.getAttribute("data-last-verified-on") || null,
      successCount: parseInt(card.getAttribute("data-catc-success") || "0", 10),
      recentSaving: parseFloat(card.getAttribute("data-recent-saving-amount") || "0"),
      revealUrl: cid ? `https://couponfollow.com/site/${domain}#C${cid}`
                     : `https://couponfollow.com/site/${domain}`
    });
    if (offers.length >= 10) break;
  }
  // Codes first, then most recently verified, then by proven success.
  offers.sort((a, b) =>
    (b.hasCode - a.hasCode) ||
    (Date.parse(b.verifiedOn || 0) || 0) - (Date.parse(a.verifiedOn || 0) || 0) ||
    b.successCount - a.successCount);
  return offers;
}

async function runCoupons(domain) {
  const cached = couponCache.get(domain);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.payload;
  let offers = [];
  let error = null;
  try {
    offers = await fetchCouponOffers(domain);
  } catch (e) {
    error = "couldn't reach coupon listings";
  }
  const payload = {
    offers,
    error,
    moreUrl: `https://couponfollow.com/site/${encodeURIComponent(domain)}`
  };
  couponCache.set(domain, { at: Date.now(), payload });
  return payload;
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "df-coupons") {
    runCoupons(msg.domain)
      .then(sendResponse)
      .catch(() => sendResponse({ offers: [], error: "coupon lookup failed", moreUrl: "" }));
    return true;
  }
  if (msg && msg.type === "df-compare") {
    runCompare(msg.query, msg.gtin, msg.excludeHost)
      .then(sendResponse)
      .catch(() => sendResponse({ results: [], errors: ["all retailers"], links: searchLinks(msg.query) }));
    return true; // async response
  }
  return false;
});
