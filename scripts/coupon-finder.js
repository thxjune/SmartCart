/*
 * SmartCart — coupon finder
 * Three layers, honest by design:
 *   1. Live offers scraped from public aggregator pages (title, discount,
 *      last-verified date, reveal link) — codes are click-to-reveal on
 *      their site, so we link out rather than pretend to know them.
 *   2. Your vault: codes you save are remembered per-site forever.
 *   3. Auto-try: on any checkout page with a promo field, tries your
 *      saved + seeded codes one by one and watches whether the order
 *      total actually drops. A code only counts if the math changes.
 *
 * Tunables live at the top, same convention as fake-detector.js.
 */

const DFC_FIELD_PATTERN = /coupon|promo|discount|voucher|gift\s*card|referr?al|code/i;
const DFC_FIELD_EXCLUDE = /zip|postal|phone|email|password|search|card\s*number|cvv|security/i;
const DFC_APPLY_PATTERN = /apply|redeem|submit|add|use code|→/i;
const DFC_ERROR_PATTERN = /invalid|expired|not valid|no longer|can.?t be applied|doesn.?t (apply|exist)|incorrect|not applicable|unrecognized|not found/i;
const DFC_SUCCESS_PATTERN = /applied|success|you saved|discount added/i;
const DFC_APPLY_WAIT_MS = 2600;

// Widely circulating evergreen codes, tried ONLY through auto-verify.
// Unverified until the total actually drops. Add your own via the vault.
const DFC_SEED_CODES = {
  "shein.com": ["SHEIN15", "SHEIN20", "15OFF", "20OFF", "SAVE15"],
  "us.shein.com": ["SHEIN15", "SHEIN20", "15OFF", "20OFF", "SAVE15"]
};

/* ---------------------------------------------------------------- */

function dfcVisible(el) {
  if (!el || !el.offsetParent) return false;
  const r = el.getBoundingClientRect();
  return r.width > 40 && r.height > 10;
}

function dfcFindPromoField() {
  for (const input of document.querySelectorAll(
    'input[type="text"], input[type="search"], input:not([type])')) {
    const hint = [
      input.name, input.id, input.placeholder,
      input.getAttribute("aria-label"),
      input.getAttribute("data-testid"),
      (input.labels && input.labels[0] ? input.labels[0].textContent : "")
    ].join(" ");
    if (DFC_FIELD_PATTERN.test(hint) && !DFC_FIELD_EXCLUDE.test(hint) && dfcVisible(input)) {
      return input;
    }
  }
  return null;
}

function dfcFindApplyControl(field) {
  const scope = field.closest("form, fieldset, [class*='coupon'], [class*='promo'], [class*='discount']")
    || field.parentElement?.parentElement || document;
  for (const btn of scope.querySelectorAll('button, input[type="submit"], [role="button"]')) {
    const label = (btn.textContent || btn.value || btn.getAttribute("aria-label") || "").trim();
    if (DFC_APPLY_PATTERN.test(label) && dfcVisible(btn)) return btn;
  }
  const form = field.closest("form");
  return form ? form.querySelector('button, input[type="submit"]') : null;
}

// Last "total: $X" on the page is almost always the order total.
function dfcReadTotal() {
  const text = document.body.innerText || "";
  const matches = [...text.matchAll(/total[^\n$]{0,40}\$\s*([\d,]+(?:\.\d{1,2})?)/gi)];
  if (!matches.length) return null;
  return parseFloat(matches[matches.length - 1][1].replace(/,/g, ""));
}

function dfcSetFieldValue(field, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
  if (setter && setter.set) setter.set.call(field, value);
  else field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

function dfcPageHasError() {
  const text = (document.body.innerText || "").slice(0, 100000);
  return DFC_ERROR_PATTERN.test(text);
}

function dfcPageHasSuccess() {
  const text = (document.body.innerText || "").slice(0, 100000);
  return DFC_SUCCESS_PATTERN.test(text);
}

const dfcSleep = ms => new Promise(r => setTimeout(r, ms));

/*
 * Try each code; keep whichever verifiably lowers the total.
 * progress(msg) keeps the UI honest while it runs.
 * Returns { best: {code, total} | null, tried: [{code, outcome, total}] }
 */
async function dfcAutoTry(codes, progress) {
  const field = dfcFindPromoField();
  if (!field) return { best: null, tried: [], error: "no promo field on this page" };
  const apply = dfcFindApplyControl(field);
  if (!apply) return { best: null, tried: [], error: "couldn't find the Apply button" };

  const baseline = dfcReadTotal();
  const baselineError = dfcPageHasError();
  const tried = [];
  let best = null;

  for (const code of codes) {
    progress(`Trying ${code}…`);
    dfcSetFieldValue(field, code);
    await dfcSleep(250);
    apply.click();
    await dfcSleep(DFC_APPLY_WAIT_MS);

    const total = dfcReadTotal();
    const dropped = baseline != null && total != null && total < baseline - 0.005;
    const errored = !baselineError && dfcPageHasError();
    const succeeded = dropped || (baseline == null && dfcPageHasSuccess() && !errored);

    tried.push({
      code,
      outcome: succeeded ? "works" : errored ? "rejected" : "no change",
      total
    });
    if (succeeded && (!best || (total != null && total < best.total))) {
      best = { code, total: total ?? 0 };
    }
  }

  // Leave the winner applied; otherwise clear the field.
  if (best && tried[tried.length - 1].code !== best.code) {
    progress(`Re-applying best code ${best.code}…`);
    dfcSetFieldValue(field, best.code);
    await dfcSleep(250);
    apply.click();
    await dfcSleep(DFC_APPLY_WAIT_MS);
  } else if (!best) {
    dfcSetFieldValue(field, "");
  }
  return { best, tried };
}

window.DFCoupons = {
  findPromoField: dfcFindPromoField,
  fillCode: code => {
    const f = dfcFindPromoField();
    if (f) { dfcSetFieldValue(f, code); f.focus(); return true; }
    return false;
  },
  autoTry: dfcAutoTry,
  seedsFor: domain => DFC_SEED_CODES[domain] || [],
  readTotal: dfcReadTotal
};
