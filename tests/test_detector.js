// Smoke tests for SmartCart's fake-listing scoring.
global.window = {};
require(require("path").join(__dirname, "..", "scripts", "fake-detector.js"));
const D = global.window.DFDetector;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}  ->  ${detail}`); }
}

// 1. Legit Amazon listing should be low risk.
let a = D.analyzePage({
  url: "https://www.amazon.com/dp/B0EXAMPLE",
  title: "Sony WH-1000XM5 Wireless Headphones",
  price: 328, reviewCount: 41231,
  bodyText: "Sony WH-1000XM5 industry leading noise canceling. Return policy. Contact us."
});
check("legit Amazon page scores ok", a.verdict === "ok", `verdict=${a.verdict} score=${a.score} ${a.reasons}`);

// 2. Classic fake shop: lookalike brand domain, junk TLD, huge discount, urgency.
let b = D.analyzePage({
  url: "https://nikeoutlet-sale.top/p/air-jordan-1",
  title: "Air Jordan 1 Retro High",
  price: 39, reviewCount: 0,
  bodyText: "85% off flash sale ends in 12:44 left. Only 2 left! 37 people viewing. Best seller. Pay by gift card accepted."
});
check("fake shop flagged high risk", b.verdict === "risk", `verdict=${b.verdict} score=${b.score}`);
check("fake shop has multiple reasons", b.reasons.length >= 3, b.reasons.join(" | "));

// 3. Replica-term listing on a marketplace.
let c = D.analyzePage({
  url: "https://www.ebay.com/itm/12345",
  title: "Rolex Submariner 1:1 AAA quality mirror quality watch",
  price: 120,
  sellerFeedbackPct: 88, sellerFeedbackCount: 4,
  isMarketplaceThirdParty: true,
  bodyText: "replica watch best quality"
});
check("replica listing flagged", c.verdict !== "ok", `verdict=${c.verdict} score=${c.score}`);

// 4. Price anomaly: $80 item where market median is $320.
let d = D.analyzePage({
  url: "https://randomgadgetstore.shop/p/headphones",
  title: "Sony WH-1000XM5 Headphones",
  price: 80,
  bodyText: "Great headphones. Contact us. Return policy."
});
D.applyPriceAnomaly(d, 80, [310, 320, 335, 299]);
check("too-good-to-be-true price raises risk",
  d.reasons.some(r => r.includes("too good")), `score=${d.score} ${d.reasons.join(" | ")}`);

// 5. Result vetting: accessory must be dropped as a different product.
let v1 = D.vetResult(
  { title: "Silicone Case Cover for AirPods Pro 2", price: 8.99 },
  "Apple AirPods Pro 2nd Generation", 200);
check("accessory dropped (not same product)", !v1.keep && !v1.suspicious, JSON.stringify(v1));

// 6. Result vetting: replica result quarantined.
let v2 = D.vetResult(
  { title: "Apple AirPods Pro 2 1:1 replica top quality", price: 45 },
  "Apple AirPods Pro 2nd Generation", 200);
check("replica result quarantined", !v2.keep && v2.suspicious, JSON.stringify(v2));

// 7. Result vetting: absurdly cheap result quarantined.
let v3 = D.vetResult(
  { title: "Apple AirPods Pro 2nd Generation Wireless Earbuds", price: 19.99 },
  "Apple AirPods Pro 2nd Generation", 200);
check("bait price quarantined", !v3.keep && v3.suspicious, JSON.stringify(v3));

// 8. Result vetting: genuine match kept.
let v4 = D.vetResult(
  { title: "Apple AirPods Pro (2nd Generation) with MagSafe Case", price: 189 },
  "Apple AirPods Pro 2nd Generation", 200);
check("genuine cheaper match kept", v4.keep, JSON.stringify(v4));

// 9. Similarity sanity.
check("similarity high for same product",
  D.similarity("Sony WH-1000XM5 Wireless Noise Canceling Headphones", "Sony WH-1000XM5 Headphones Black") > 0.5, "");
check("similarity low for different product",
  D.similarity("Sony WH-1000XM5 Headphones", "USB C Charging Cable 6ft") < 0.2, "");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
