# SmartCart — shop smarter in Safari

A Safari Web Extension that watches your back while you shop. On any
product page it does three things:

1. **Finds the same product cheaper** — extracts the product's identity
   (brand, model, UPC/GTIN when the page exposes it) and live-searches
   eBay, Amazon, Best Buy, and Walmart from your browser. Genuine matches
   are shown sorted by price; retailers that block automated search
   degrade gracefully to one-click search links (Google Shopping, Target,
   and friends) instead of failing silently.
2. **Flags fake and scam listings** — scores every listing 0–100 using
   lookalike-domain detection (`nikeoutlet-sale.top`), scammy TLDs,
   replica keywords ("1:1", "AAA quality"), fake urgency widgets
   (countdowns, "only 2 left!"), sketchy payment methods, weak
   marketplace-seller reputation, missing return policies, and
   too-good-to-be-true pricing versus the live market median. The same
   vetting is applied to every comparison result, so suspicious "deals"
   are quarantined into a collapsed section — never recommended.
3. **Remembers and auto-tries coupon codes** — live offers for the
   current store are pulled from public aggregator listings (ranked by
   last-verified date), codes you save are remembered per-site forever,
   and on any checkout page one button tries your codes sequentially
   while **reading the order total before and after each attempt**. A
   code only counts as working if your total actually drops. The winner
   stays applied and is saved to your vault automatically.

Everything runs client-side. No accounts, no backend, no data leaves
your browser except the search/coupon page fetches themselves.

## Install (Mac, ~5 minutes, free)

Safari extensions must be wrapped in a Mac app. Apple ships a converter
that does this automatically.

1. Install Xcode from the App Store (free) if you don't have it.
2. Open Terminal, cd to wherever you cloned this repo, and run:

   ```
   xcrun safari-web-extension-converter SmartCart --macos-only --app-name SmartCart
   ```

3. Xcode opens the generated project. Press **Cmd+R** to build and run it
   once. The wrapper app launches — you can quit it immediately.
4. In Safari: **Settings → Advanced → check "Show features for web
   developers"**. Then allow unsigned extensions — on Safari 17+ this is
   **Settings → Developer tab → "Allow unsigned extensions"** (older
   Safari: Develop menu). It asks for your Mac password and resets when
   Safari fully quits — or sign the app with your free Apple ID in
   Xcode's Signing & Capabilities tab to make it stick.
5. **Safari → Settings → Extensions → enable SmartCart → Always Allow on
   Every Website** (it needs page access to scan listings and find promo
   fields).

Open any product page — the SmartCart badge appears bottom-right. Click
it for the verdict, price comparisons, and coupons.

## Run the tests

The fake-listing scoring engine has a Node test suite covering scam
shops, replica listings, bait pricing, and accessory-confusion cases:

```
node tests/test_detector.js
```

## Tuning the detection

All knobs live at the top of the relevant script — no code spelunking
needed:

- `scripts/fake-detector.js` — trusted retailer allowlist, imitated-brand
  list, replica/payment red-flag terms, scoring weights, match-similarity
  and bait-price thresholds.
- `scripts/coupon-finder.js` — promo-field/apply-button patterns,
  success/error text patterns, seed codes per site.
- `scripts/background.js` — retailer search endpoints and parsers,
  fetch timeout, cache TTL.

## Honest limitations

- Live price fetching depends on retailers tolerating in-browser
  requests. Some (Walmart especially) bot-block aggressively; SmartCart
  falls back to search links rather than pretending.
- Coupon aggregators keep full codes click-to-reveal, so offers link out
  for the reveal; the auto-try engine is what separates working codes
  from dead ones.
- Retailers rotate their markup. If a retailer's live results stop
  appearing, the parsers in `scripts/background.js` are the place to
  update selectors.
- Fake-listing scoring is heuristic. It catches the common patterns hard,
  but a "Looks legit" verdict is not a guarantee — it's one more signal.

## File map

```
manifest.json                 extension config (MV3)
scripts/fake-detector.js      fake-listing scoring engine + tunables
scripts/coupon-finder.js      promo-field detection + verified auto-try
scripts/content.js            product extraction, orchestration, badge UI
scripts/background.js         cross-retailer search + coupon offer fetching
popup/                        toolbar popup UI
tests/test_detector.js        Node test suite for the scoring engine
images/                       icons
```
