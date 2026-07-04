const api = typeof browser !== "undefined" ? browser : chrome;
const content = document.getElementById("content");
const autoBadge = document.getElementById("autoBadge");

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function verdictLabel(v) {
  return v === "risk" ? "High risk — likely fake"
    : v === "caution" ? "Caution — check the flags"
    : "Looks legit";
}

function couponsCard(s) {
  const cp = s.coupons;
  const vault = s.vault || [];
  const offers = (cp && cp.offers) || [];
  return `
    <div class="card">
      <div class="hdr">Coupons for ${esc(s.domain || "this site")}</div>
      <div>${vault.length
        ? vault.map(c => `<span class="chip" data-code="${esc(c)}">${esc(c)}</span>`).join("")
        : `<span class="muted">No saved codes yet — save one below.</span>`}</div>
      <div class="addRow">
        <input id="codeInput" placeholder="Save a code you found…" maxlength="24">
        <button id="codeSave">Save</button>
      </div>
      ${s.promoField
        ? `<p class="muted" style="margin:8px 0 0">This page has a promo box — use the on-page SmartCart badge to auto-try your codes.</p>`
        : ""}
      ${offers.length ? `<div class="hdr" style="margin-top:10px">Live offers</div>` + offers.slice(0, 5).map(o => `
        <div class="row">
          <span class="t" title="${esc(o.title)}">${o.discount ? `<b>${esc(o.discount)}</b> · ` : ""}${esc(o.title)}</span>
          <a href="${esc(o.revealUrl)}" target="_blank" rel="noopener noreferrer">Reveal</a>
        </div>`).join("") : ""}
      ${cp && cp.error ? `<p class="muted" style="margin:6px 0 0">${esc(cp.error)}</p>` : ""}
      ${cp && cp.moreUrl ? `<p style="margin:6px 0 0"><a href="${esc(cp.moreUrl)}" target="_blank" rel="noopener noreferrer" style="color:#0a84ff;text-decoration:none">All offers ↗</a></p>` : ""}
    </div>`;
}

function wireCoupons(tabId) {
  const saveBtn = document.getElementById("codeSave");
  if (saveBtn) saveBtn.addEventListener("click", async () => {
    const code = (document.getElementById("codeInput").value || "").trim();
    if (!code) return;
    const s = await api.tabs.sendMessage(tabId, { type: "df-save-code", code });
    render(s, tabId);
  });
  document.querySelectorAll(".chip[data-code]").forEach(chip => {
    chip.addEventListener("click", () => {
      navigator.clipboard.writeText(chip.getAttribute("data-code")).catch(() => { });
      chip.textContent = "Copied!";
      setTimeout(() => { chip.textContent = chip.getAttribute("data-code"); }, 900);
    });
  });
}

function render(s, tabId) {
  if (!s || (!s.productPage && !s.domain)) {
    content.innerHTML = `<div class="card"><p class="muted" style="margin:4px 0">
      This doesn't look like a product page. Open a product listing
      (Amazon, eBay, Walmart, any store) and SmartCart will scan it
      automatically.</p></div>`;
    return;
  }
  if (!s.productPage) {
    content.innerHTML = couponsCard(s);
    wireCoupons(tabId);
    return;
  }
  const a = s.analysis || { verdict: "ok", reasons: [], score: 0 };
  const results = s.results || [];
  const hidden = s.hidden || [];
  const links = s.links || [];

  content.innerHTML = `
    <div class="card">
      <div class="hdr">This listing</div>
      <div class="verdict"><span class="dot ${esc(a.verdict)}"></span>
        ${esc(verdictLabel(a.verdict))} <span class="muted">(risk ${a.score}/100)</span></div>
      ${a.reasons.length ? `<ul class="reasons">${a.reasons.map(r => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
    </div>
    <div class="card">
      <div class="hdr">Same product elsewhere${s.product && s.product.price != null ? ` (here: $${s.product.price.toFixed(2)})` : ""}</div>
      ${results.length ? results.map(r => `
        <div class="row">
          <span class="t" title="${esc(r.title)}">${esc(r.retailer)} — ${esc(r.title)}</span>
          <span class="price">$${esc(r.price != null ? r.price.toFixed(2) : "?")}</span>
          <a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">View</a>
        </div>`).join("")
        : `<p class="muted" style="margin:4px 0">${s.loading ? "Searching other retailers…" : "No live matches — try the links below."}</p>`}
      ${s.errors && s.errors.length ? `<p class="muted" style="margin:6px 0 0">Couldn't check live: ${esc(s.errors.join(", "))}</p>` : ""}
    </div>
    ${hidden.length ? `
    <div class="card">
      <div class="hdr">⚠︎ Hidden suspicious results (${hidden.length})</div>
      ${hidden.map(r => `
        <div class="row">
          <span class="t" title="${esc(r.title)}">${esc(r.retailer)} — ${esc(r.title)}</span>
          <span class="flag">${esc(r.flagReason)}</span>
        </div>`).join("")}
    </div>` : ""}
    <div class="card linkrow">
      <div class="hdr">Search it yourself</div>
      ${links.map(l => `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.retailer)} ↗</a>`).join("")}
    </div>
    ${couponsCard(s)}
  `;
  wireCoupons(tabId);
}

async function init() {
  try {
    const stored = await api.storage.local.get("autoBadge");
    autoBadge.checked = !(stored && stored.autoBadge === false);
  } catch { }
  autoBadge.addEventListener("change", () => {
    api.storage.local.set({ autoBadge: autoBadge.checked });
  });

  try {
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    if (!tabs.length) return render(null);
    const tabId = tabs[0].id;
    let state = await api.tabs.sendMessage(tabId, { type: "df-get-state" });
    render(state, tabId);
    if (state && !state.coupons) {
      state = await api.tabs.sendMessage(tabId, { type: "df-fetch-coupons" });
      render(state, tabId);
    }
  } catch {
    render(null);
  }
}

init();
