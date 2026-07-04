/*
 * SmartCart — content script
 * Product pages: extracts product identity, gets cross-retailer prices,
 * scores the listing for fake signals. Cart/checkout pages: finds the
 * promo-code field and offers saved/seeded coupons with verified
 * auto-try. Renders the floating badge + panel for both.
 */

(() => {
  "use strict";
  if (window.top !== window) return;

  const api = typeof browser !== "undefined" ? browser : chrome;
  const D = window.DFDetector;
  const C = window.DFCoupons;
  const DOMAIN = D.baseDomain(location.hostname);

  const state = {
    productPage: false,
    product: null,      // { title, brand, price, currency, gtin, query }
    analysis: null,     // from dfAnalyzePage (+ price anomaly)
    results: [],        // vetted cheaper/equal offers
    hidden: [],         // quarantined suspicious results
    links: [],          // always-works search links
    errors: [],         // retailers we couldn't fetch live
    loading: false,
    coupons: null,      // { offers, error, moreUrl } from background
    vault: [],          // user-saved codes for this domain
    promoField: false,  // a coupon input exists on this page
    tryStatus: null     // live auto-try progress / result text
  };

  /* ---------------- product extraction ---------------- */

  function readJsonLdProduct() {
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data;
      try { data = JSON.parse(s.textContent); } catch { continue; }
      const nodes = [];
      const walk = n => {
        if (!n || typeof n !== "object") return;
        if (Array.isArray(n)) return n.forEach(walk);
        nodes.push(n);
        if (n["@graph"]) walk(n["@graph"]);
      };
      walk(data);
      const prod = nodes.find(n => {
        const t = n["@type"];
        return t === "Product" || (Array.isArray(t) && t.includes("Product"));
      });
      if (!prod) continue;
      const offer = Array.isArray(prod.offers) ? prod.offers[0] : prod.offers || {};
      return {
        title: prod.name || "",
        brand: (prod.brand && (prod.brand.name || prod.brand)) || "",
        price: D.parsePrice(offer.price || offer.lowPrice),
        currency: offer.priceCurrency || "USD",
        gtin: prod.gtin13 || prod.gtin12 || prod.gtin || prod.mpn || null,
        reviewCount: prod.aggregateRating
          ? parseInt(prod.aggregateRating.reviewCount || prod.aggregateRating.ratingCount || 0, 10)
          : null
      };
    }
    return null;
  }

  function text(sel) {
    const el = document.querySelector(sel);
    return el ? el.textContent.trim() : "";
  }

  function extractAmazon() {
    const title = text("#productTitle");
    if (!title) return null;
    const price = D.parsePrice(text(".a-price .a-offscreen"));
    const seller = text("#sellerProfileTriggerId") || text("#merchant-info a") || "";
    const shipsFromAmazon = /ships from\s+amazon|sold by\s+amazon/i
      .test(text("#merchant-info") + text("#fulfillerInfoFeature_feature_div"));
    return {
      title, price, currency: "USD", gtin: null,
      brand: text("#bylineInfo").replace(/^(visit the|brand:)\s*/i, "").replace(/\s+store$/i, ""),
      sellerName: seller,
      isMarketplaceThirdParty: !!seller && !shipsFromAmazon,
      reviewCount: parseInt((text("#acrCustomerReviewText").match(/[\d,]+/) || ["0"])[0].replace(/,/g, ""), 10) || null
    };
  }

  function extractEbay() {
    const title = text("h1.x-item-title__mainTitle") || text("h1[data-testid='x-item-title']");
    if (!title) return null;
    const sellerBlock = document.querySelector(".x-sellercard-atf__info, [data-testid='x-sellercard-atf']");
    let feedbackPct = null, feedbackCount = null;
    if (sellerBlock) {
      const pct = sellerBlock.textContent.match(/([\d.]+)%\s*positive/i);
      if (pct) feedbackPct = parseFloat(pct[1]);
      const cnt = sellerBlock.textContent.match(/\(([\d,]+)\)/);
      if (cnt) feedbackCount = parseInt(cnt[1].replace(/,/g, ""), 10);
    }
    return {
      title,
      price: D.parsePrice(text(".x-price-primary")),
      currency: "USD", gtin: null, brand: "",
      sellerName: sellerBlock ? (sellerBlock.querySelector("a, span") || {}).textContent : "",
      sellerFeedbackPct: feedbackPct,
      sellerFeedbackCount: feedbackCount,
      isMarketplaceThirdParty: true
    };
  }

  function looksLikeProductUrl() {
    const p = location.pathname;
    return /\/(dp|gp\/product)\//.test(p) ||      // amazon
      p.startsWith("/itm/") ||                    // ebay
      p.startsWith("/ip/") ||                     // walmart
      p.startsWith("/listing/") ||                // etsy, grailed
      p.startsWith("/products/") ||               // depop, shopify shops
      /-p-\d+/.test(p) ||                         // shein
      /\/site\/.+\.p($|\?)/.test(p) ||            // bestbuy
      /\/p\//.test(p);                            // target and many shops
  }

  function extractProduct() {
    const host = location.hostname;
    let info = null;
    if (/amazon\./.test(host)) info = extractAmazon();
    else if (/ebay\./.test(host)) info = extractEbay();
    const ld = readJsonLdProduct();
    if (ld) info = Object.assign({}, ld, info || {});
    if (!info && looksLikeProductUrl()) {
      const h1 = text("h1");
      if (h1) info = { title: h1, price: null, currency: "USD", gtin: null, brand: "" };
    }
    if (!info || !info.title) return null;

    // Build a clean search query: brand + first meaningful chunk of title.
    let q = info.title.split(/[|,(\-–—]/)[0].trim();
    if (info.brand && !q.toLowerCase().includes(info.brand.toLowerCase())) {
      q = info.brand + " " + q;
    }
    info.query = q.split(/\s+/).slice(0, 9).join(" ");
    return info;
  }

  /* ---------------- coupon vault ---------------- */

  async function loadVault() {
    try {
      const stored = await api.storage.local.get("couponVault");
      const vault = (stored && stored.couponVault) || {};
      state.vault = vault[DOMAIN] || [];
    } catch { state.vault = []; }
  }

  async function saveVault() {
    try {
      const stored = await api.storage.local.get("couponVault");
      const vault = (stored && stored.couponVault) || {};
      vault[DOMAIN] = state.vault;
      await api.storage.local.set({ couponVault: vault });
    } catch { }
  }

  function tryCodes() {
    // Vault first (user-confirmed sources), then seeds, deduped.
    return [...new Set([...state.vault, ...C.seedsFor(DOMAIN)])];
  }

  async function fetchCoupons() {
    if (state.coupons) return;
    try {
      state.coupons = await api.runtime.sendMessage({ type: "df-coupons", domain: DOMAIN });
    } catch {
      state.coupons = { offers: [], error: "coupon lookup failed", moreUrl: "" };
    }
    render();
  }

  async function runAutoTry() {
    const codes = tryCodes();
    if (!codes.length) {
      state.tryStatus = "No codes to try yet — save one below or reveal one from the offers.";
      render();
      return;
    }
    state.tryStatus = "Starting…";
    render();
    const res = await C.autoTry(codes, msg => {
      state.tryStatus = msg;
      const el = shadow && shadow.getElementById("df-try-status");
      if (el) el.textContent = msg;
    });
    if (res.error) state.tryStatus = `Couldn't auto-try: ${res.error}`;
    else if (res.best) {
      state.tryStatus = `✓ ${res.best.code} works — total now $${res.best.total.toFixed(2)}. Left it applied.`;
      if (!state.vault.includes(res.best.code)) {
        state.vault.unshift(res.best.code);
        saveVault();
      }
    } else {
      const rejected = res.tried.length;
      state.tryStatus = `None of ${rejected} code${rejected > 1 ? "s" : ""} lowered the total. Field cleared.`;
    }
    render();
  }

  /* ---------------- UI (shadow DOM badge + panel) ---------------- */

  let shadowHost = null, shadow = null;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, "SF Pro Text", Helvetica, sans-serif; }
    .badge {
      position: fixed; bottom: 18px; right: 18px; z-index: 2147483646;
      display: flex; align-items: center; gap: 8px;
      padding: 10px 14px; border-radius: 22px; cursor: pointer;
      background: #101418; color: #fff; font-size: 13px; font-weight: 600;
      box-shadow: 0 4px 18px rgba(0,0,0,.35); border: 1px solid rgba(255,255,255,.12);
      transition: transform .15s ease;
    }
    .badge:hover { transform: scale(1.04); }
    .dot { width: 10px; height: 10px; border-radius: 50%; flex: none; }
    .ok { background: #30d158; } .caution { background: #ffd60a; } .risk { background: #ff453a; }
    .panel {
      position: fixed; bottom: 66px; right: 18px; z-index: 2147483646;
      width: 360px; max-height: 66vh; overflow-y: auto; border-radius: 14px;
      background: #16191d; color: #f2f2f4; font-size: 13px; line-height: 1.45;
      box-shadow: 0 10px 34px rgba(0,0,0,.5); border: 1px solid rgba(255,255,255,.1);
      display: none;
    }
    .panel.open { display: block; }
    .sec { padding: 12px 14px; border-bottom: 1px solid rgba(255,255,255,.08); }
    .sec:last-child { border-bottom: none; }
    .hdr { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; opacity: .55; margin-bottom: 7px; }
    .verdict { display: inline-flex; align-items: center; gap: 7px; font-weight: 700; font-size: 14px; }
    .reasons { margin: 8px 0 0; padding-left: 16px; }
    .reasons li { margin: 3px 0; opacity: .85; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 7px 0; }
    .row + .row { border-top: 1px solid rgba(255,255,255,.06); }
    .row a { color: #6db2ff; text-decoration: none; font-weight: 600; }
    .row .t { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .9; }
    .price { font-weight: 700; color: #30d158; flex: none; }
    .muted { opacity: .55; font-size: 12px; }
    .linkrow a { display: inline-block; margin: 3px 8px 3px 0; color: #6db2ff; text-decoration: none; }
    .hiddenHdr { cursor: pointer; user-select: none; }
    .hiddenList { display: none; }
    .hiddenList.open { display: block; }
    .flag { color: #ff9f0a; font-size: 12px; }
    .spin { opacity: .6; font-style: italic; }
    .chip {
      display: inline-flex; align-items: center; gap: 6px;
      background: #23334a; color: #cfe3ff; border-radius: 14px;
      padding: 4px 10px; margin: 3px 6px 3px 0; font-weight: 700; font-size: 12px;
      cursor: pointer; border: 1px solid rgba(109,178,255,.35);
    }
    .chip .x { opacity: .5; font-weight: 400; }
    .chip:hover { background: #2b405d; }
    .tryBtn {
      display: block; width: 100%; margin-top: 8px; padding: 8px 0;
      background: #0a84ff; color: #fff; border: none; border-radius: 9px;
      font-size: 13px; font-weight: 700; cursor: pointer;
    }
    .tryBtn:hover { background: #2a94ff; }
    .status { margin-top: 7px; font-size: 12px; color: #ffd60a; }
    .addRow { display: flex; gap: 6px; margin-top: 8px; }
    .addRow input {
      flex: 1; padding: 6px 9px; border-radius: 8px; font-size: 12px;
      border: 1px solid rgba(255,255,255,.2); background: #0f1216; color: #fff;
    }
    .addRow button {
      padding: 6px 12px; border-radius: 8px; border: none; cursor: pointer;
      background: #2c313a; color: #fff; font-weight: 600;
    }
    .offer { padding: 7px 0; }
    .offer + .offer { border-top: 1px solid rgba(255,255,255,.06); }
    .offer .d { color: #30d158; font-weight: 800; margin-right: 6px; }
    .offer .meta { font-size: 11.5px; opacity: .55; }
  `;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g,
      c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function verdictLabel(v) {
    return v === "risk" ? "High risk — likely fake"
      : v === "caution" ? "Caution — check the flags"
      : "Looks legit";
  }

  function couponsSectionHtml() {
    const cp = state.coupons;
    const offers = (cp && cp.offers) || [];
    const offersHtml = offers.slice(0, 5).map(o => {
      const when = o.verifiedOn ? new Date(o.verifiedOn) : null;
      const meta = [
        o.hasCode ? "code" : "deal",
        when && !isNaN(when) ? `verified ${when.toLocaleDateString()}` : null,
        o.successCount ? `${o.successCount} recent uses` : null
      ].filter(Boolean).join(" · ");
      return `<div class="offer">
        ${o.discount ? `<span class="d">${esc(o.discount)}</span>` : ""}${esc(o.title)}
        <a href="${esc(o.revealUrl)}" target="_blank" rel="noopener noreferrer">Reveal ↗</a>
        <div class="meta">${esc(meta)}</div>
      </div>`;
    }).join("");

    const vaultHtml = state.vault.length
      ? state.vault.map(c =>
          `<span class="chip" data-code="${esc(c)}">${esc(c)} <span class="x" data-del="${esc(c)}">✕</span></span>`).join("")
      : `<span class="muted">No saved codes for ${esc(DOMAIN)} yet.</span>`;

    return `
      <div class="sec">
        <div class="hdr">Coupons for ${esc(DOMAIN)}</div>
        <div>${vaultHtml}</div>
        <div class="addRow">
          <input id="df-code-input" placeholder="Save a code you found…" maxlength="24">
          <button id="df-code-save">Save</button>
        </div>
        ${state.promoField
          ? `<button class="tryBtn" id="df-try">Auto-try my codes (${tryCodes().length}) — verifies the total drops</button>`
          : `<div class="muted" style="margin-top:8px">Codes auto-fill and auto-try once you're on a page with a promo box (cart/checkout).</div>`}
        ${state.tryStatus ? `<div class="status" id="df-try-status">${esc(state.tryStatus)}</div>` : ""}
        ${offersHtml ? `<div class="hdr" style="margin-top:12px">Live offers</div>${offersHtml}` : ""}
        ${cp && cp.error ? `<div class="muted" style="margin-top:6px">${esc(cp.error)}</div>` : ""}
        ${cp && !offersHtml && !cp.error ? `<div class="muted" style="margin-top:6px">No public offers found right now.</div>` : ""}
        ${cp && cp.moreUrl ? `<div style="margin-top:6px"><a href="${esc(cp.moreUrl)}" target="_blank" rel="noopener noreferrer" style="color:#6db2ff;text-decoration:none">All offers ↗</a></div>` : ""}
      </div>`;
  }

  function render() {
    if (!shadowHost) {
      shadowHost = document.createElement("div");
      shadowHost.id = "smartcart-root";
      document.documentElement.appendChild(shadowHost);
      shadow = shadowHost.attachShadow({ mode: "open" });
    }
    const a = state.analysis || { verdict: "ok", reasons: [], score: 0 };
    const cheaper = state.product
      ? state.results.filter(r => state.product.price == null || (r.price != null && r.price < state.product.price))
      : [];

    const badgeText = state.loading ? "Scanning…"
      : state.productPage && a.verdict !== "ok" ? verdictLabel(a.verdict).split(" —")[0]
      : cheaper.length ? `${cheaper.length} cheaper`
      : state.promoField ? "Coupons" : "SmartCart";

    let productSections = "";
    if (state.productPage) {
      const resultsHtml = state.results.length
        ? state.results.map(r => `
            <div class="row">
              <span class="t" title="${esc(r.title)}">${esc(r.retailer)} — ${esc(r.title)}</span>
              <span class="price">$${esc(r.price != null ? r.price.toFixed(2) : "?")}</span>
              <a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">View</a>
            </div>`).join("")
        : `<div class="muted">${state.loading ? '<span class="spin">Searching other retailers…</span>'
            : "No live matches found — use the search links below."}</div>`;

      const hiddenHtml = state.hidden.length ? `
        <div class="sec">
          <div class="hdr hiddenHdr" id="df-hidden-toggle">⚠︎ ${state.hidden.length} suspicious result${state.hidden.length > 1 ? "s" : ""} hidden — click to view</div>
          <div class="hiddenList" id="df-hidden-list">
            ${state.hidden.map(r => `
              <div class="row">
                <span class="t" title="${esc(r.title)}">${esc(r.retailer)} — ${esc(r.title)}</span>
                <span class="flag">${esc(r.flagReason)}</span>
              </div>`).join("")}
          </div>
        </div>` : "";

      const linksHtml = state.links.map(l =>
        `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.retailer)} ↗</a>`).join("");

      productSections = `
        <div class="sec">
          <div class="hdr">This listing</div>
          <div class="verdict"><span class="dot ${a.verdict}"></span>${esc(verdictLabel(a.verdict))} <span class="muted">(risk ${a.score}/100)</span></div>
          ${a.reasons.length ? `<ul class="reasons">${a.reasons.map(r => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
        </div>
        <div class="sec">
          <div class="hdr">Same product elsewhere${state.product.price != null ? ` (this page: $${state.product.price.toFixed(2)})` : ""}</div>
          ${resultsHtml}
          ${state.errors.length ? `<div class="muted" style="margin-top:6px">Couldn't check live: ${esc(state.errors.join(", "))}</div>` : ""}
        </div>
        ${hiddenHtml}
        <div class="sec linkrow">
          <div class="hdr">Search it yourself</div>
          ${linksHtml}
        </div>`;
    }

    shadow.innerHTML = `
      <style>${CSS}</style>
      <div class="badge" id="df-badge">
        <span class="dot ${state.productPage ? a.verdict : "ok"}"></span>${esc(badgeText)}
      </div>
      <div class="panel" id="df-panel">
        ${productSections}
        ${couponsSectionHtml()}
      </div>
    `;

    const panel = shadow.getElementById("df-panel");
    if (state._panelOpen) panel.classList.add("open");
    shadow.getElementById("df-badge").addEventListener("click", () => {
      state._panelOpen = panel.classList.toggle("open");
      if (!state.coupons) fetchCoupons();
    });
    const ht = shadow.getElementById("df-hidden-toggle");
    if (ht) ht.addEventListener("click", () => {
      shadow.getElementById("df-hidden-list").classList.toggle("open");
    });
    const tryBtn = shadow.getElementById("df-try");
    if (tryBtn) tryBtn.addEventListener("click", runAutoTry);
    const saveBtn = shadow.getElementById("df-code-save");
    if (saveBtn) saveBtn.addEventListener("click", () => {
      const input = shadow.getElementById("df-code-input");
      const code = (input.value || "").trim().toUpperCase();
      if (!code) return;
      if (!state.vault.includes(code)) { state.vault.unshift(code); saveVault(); }
      state._panelOpen = true;
      render();
    });
    shadow.querySelectorAll(".chip").forEach(chip => {
      chip.addEventListener("click", e => {
        const del = e.target.getAttribute && e.target.getAttribute("data-del");
        if (del) {
          state.vault = state.vault.filter(c => c !== del);
          state._panelOpen = true;
          saveVault(); render();
          return;
        }
        const code = chip.getAttribute("data-code");
        if (!C.fillCode(code)) {
          navigator.clipboard && navigator.clipboard.writeText(code).catch(() => { });
          state.tryStatus = `${code} copied — paste it in the promo box at checkout.`;
          state._panelOpen = true;
          render();
        }
      });
    });
  }

  /* ---------------- orchestration ---------------- */

  function analyze() {
    const p = state.product;
    const pageInfo = {
      url: location.href,
      title: p.title,
      price: p.price,
      sellerName: p.sellerName,
      sellerFeedbackPct: p.sellerFeedbackPct,
      sellerFeedbackCount: p.sellerFeedbackCount,
      reviewCount: p.reviewCount,
      isMarketplaceThirdParty: p.isMarketplaceThirdParty,
      bodyText: document.body ? document.body.innerText.slice(0, 200000) : ""
    };
    state.analysis = D.analyzePage(pageInfo);
  }

  async function compare() {
    state.loading = true;
    render();
    let resp = null;
    try {
      resp = await api.runtime.sendMessage({
        type: "df-compare",
        query: state.product.query,
        gtin: state.product.gtin,
        excludeHost: location.hostname
      });
    } catch { /* background asleep or messaging failed */ }
    state.loading = false;
    if (!resp) { render(); return; }

    state.links = resp.links || [];
    state.errors = resp.errors || [];

    const raw = (resp.results || []).filter(r => r.price != null || r.title);
    const median = D.median(raw.map(r => r.price).concat(state.product.price || []));
    const kept = [], hidden = [];
    for (const r of raw) {
      const vet = D.vetResult(r, state.product.query, median);
      if (vet.keep) kept.push(r);
      else if (vet.suspicious) hidden.push(Object.assign({ flagReason: vet.reason }, r));
    }
    kept.sort((x, y) => (x.price ?? 1e12) - (y.price ?? 1e12));
    state.results = kept.slice(0, 8);
    state.hidden = hidden.slice(0, 8);

    D.applyPriceAnomaly(state.analysis, state.product.price, kept.map(r => r.price));
    render();
  }

  function getStateForPopup() {
    return {
      productPage: state.productPage,
      product: state.product && {
        title: state.product.title,
        price: state.product.price,
        query: state.product.query
      },
      analysis: state.analysis,
      results: state.results,
      hidden: state.hidden,
      links: state.links,
      errors: state.errors,
      loading: state.loading,
      domain: DOMAIN,
      coupons: state.coupons,
      vault: state.vault,
      promoField: state.promoField
    };
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === "df-get-state") {
      sendResponse(getStateForPopup());
      return false;
    }
    if (msg && msg.type === "df-fetch-coupons") {
      fetchCoupons().then(() => sendResponse(getStateForPopup()));
      return true;
    }
    if (msg && msg.type === "df-save-code") {
      const code = (msg.code || "").trim().toUpperCase();
      if (code && !state.vault.includes(code)) { state.vault.unshift(code); saveVault(); }
      sendResponse(getStateForPopup());
      return false;
    }
    return false;
  });

  // Watch for a promo field appearing (checkout pages, SPA navigation).
  function watchPromoField() {
    let debounce = null;
    const scan = () => {
      const found = !!C.findPromoField();
      if (found !== state.promoField) {
        state.promoField = found;
        if (found) {
          loadVault().then(() => { render(); fetchCoupons(); });
        } else {
          render();
        }
      }
    };
    scan();
    const mo = new MutationObserver(() => {
      clearTimeout(debounce);
      debounce = setTimeout(scan, 800);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  }

  async function initProduct() {
    const product = extractProduct();
    if (!product) return;
    state.productPage = true;
    state.product = product;
    analyze();

    let autoBadge = true;
    try {
      const stored = await api.storage.local.get("autoBadge");
      if (stored && stored.autoBadge === false) autoBadge = false;
    } catch { }
    if (autoBadge) render();
    compare();
    fetchCoupons();
  }

  async function boot() {
    await loadVault();
    watchPromoField();

    // Many retail pages hydrate late; retry extraction briefly.
    let attempts = 0;
    const tick = () => {
      attempts++;
      if (state.productPage) return;
      const found = extractProduct();
      if (found) { initProduct(); return; }
      if (attempts < 5) setTimeout(tick, 1200);
    };
    tick();
  }

  boot();
})();
