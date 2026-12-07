import { mkdir, writeFile } from "node:fs/promises";

const IPOS_URL = "https://www.ipoguru.in/api/v2/ipos";
const GMP_URL = "https://www.ipoguru.in/api/v2/gmp";
const API_KEY = process.env.IPO_KEY || process.env.IPOGURU_KEY;

if (!API_KEY) {
  console.error("Missing IPO_KEY environment variable.");
  process.exit(1);
}

const headers = {
  "X-API-KEY": API_KEY,
  Accept: "application/json",
};

const cleanDate = (d) => (d ? String(d).slice(0, 10) : null);

function addDays(isoDate, days) {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function parseNum(val) {
  if (val === null || val === undefined || val === "") return null;
  const cleaned = String(val).replace(/[₹%,+\s]/g, "");
  if (cleaned === "" || cleaned === "--" || cleaned === "-") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseIssueSizeCr(val) {
  if (val === null || val === undefined || val === "") return null;
  const matches = String(val).replace(/,/g, "").match(/\d+(\.\d+)?/g);
  if (!matches) return null;
  const n = Number(matches[matches.length - 1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extractGmp(gmpObj, priceMax) {
  if (!gmpObj || typeof gmpObj !== "object") {
    return { gmpPrice: null, gmpPercent: null };
  }
  const gmpPrice = parseNum(
    gmpObj.price ?? gmpObj.gmp ?? gmpObj.value ?? gmpObj.amount
  );
  let gmpPercent = parseNum(
    gmpObj.percentage ?? gmpObj.percent ?? gmpObj.gain_percent
  );
  if (gmpPercent === null && gmpPrice !== null && priceMax > 0) {
    gmpPercent = Number(((gmpPrice / priceMax) * 100).toFixed(1));
  }
  return { gmpPrice, gmpPercent };
}

function computeCategoryStats(type, issueSizeCr, priceMax, lotSize) {
  if (!priceMax || !lotSize) {
    return { sHni: null, bHni: null, reservedApps: null };
  }

  const isSME = String(type || "").toLowerCase() === "sme";
  const oneLotCost = lotSize * priceMax;

  // Mainboard retail min = 1 lot; SME individual min = 2 lots (> ₹2L)
  const retailMinLots = isSME && oneLotCost < 200000 ? 2 : 1;
  const retailMinQty = retailMinLots * lotSize;

  // sHNI: first lot multiple strictly exceeding ₹2,00,000 (min 3 lots on SME)
  const sHniLots = isSME
    ? Math.max(3, Math.floor(200000 / oneLotCost) + 1)
    : Math.floor(200000 / oneLotCost) + 1;
  const sHniQty = sHniLots * lotSize;
  const sHniAmount = Math.round(sHniLots * oneLotCost);

  // bHNI: first lot multiple strictly exceeding ₹10,00,000
  const bHniLots = Math.max(
    sHniLots + 1,
    Math.floor(1000000 / oneLotCost) + 1
  );
  const bHniQty = bHniLots * lotSize;
  const bHniAmount = Math.round(bHniLots * oneLotCost);

  let reservedApps = null;
  if (issueSizeCr && issueSizeCr > 0) {
    const totalShares = (issueSizeCr * 10000000) / priceMax;
    // Deduct ~5% typical market-maker portion on SME to approximate net issue
    const netShares = isSME ? totalShares * 0.95 : totalShares;

    // Under SEBI Reg 49(4A), both sHNI (5%) and bHNI (10%) max allottees
    // divide by the minimum NII allotment size (sHniQty)
    reservedApps = {
      retail35: Math.floor((netShares * 0.35) / retailMinQty),
      retail10: Math.floor((netShares * 0.10) / retailMinQty),
      sHni: Math.floor((netShares * 0.05) / sHniQty),
      bHni: Math.floor((netShares * 0.10) / sHniQty),
      isEstimate: true,
    };
  }

  return {
    sHni: { lots: sHniLots, qty: sHniQty, amount: sHniAmount },
    bHni: { lots: bHniLots, qty: bHniQty, amount: bHniAmount },
    reservedApps,
  };
}

const todayIST = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
}).format(new Date());

const res = await fetch(IPOS_URL, { headers });
if (!res.ok) {
  const body = await res.text();
  console.error(`IPO Guru /ipos error (${res.status}): ${body}`);
  process.exit(1);
}

const payload = await res.json();
const rawIpos = Array.isArray(payload.data) ? payload.data : [];

let gmpMap = new Map();
const hasNestedGmp = rawIpos.some(
  (i) => i.gmp && (i.gmp.price !== undefined || i.gmp.percentage !== undefined)
);
if (!hasNestedGmp) {
  const gmpRes = await fetch(GMP_URL, { headers });
  if (gmpRes.ok) {
    const gmpPayload = await gmpRes.json();
    const gmpRows = Array.isArray(gmpPayload.data) ? gmpPayload.data : [];
    for (const row of gmpRows) {
      if (row.slug) gmpMap.set(row.slug, row.gmp || row);
    }
  }
}

const activeIpos = rawIpos
  .filter((ipo) => !ipo.dates_tba && ipo.close_date)
  .map((ipo) => {
    const openDate = cleanDate(ipo.open_date);
    const closeDate = cleanDate(ipo.close_date);
    const allotmentDate = cleanDate(ipo.allotment_date);
    const refundDate = cleanDate(ipo.refund_date);
    const listingDate = cleanDate(ipo.listing_date);

    const refundUnblockDate =
      refundDate ||
      (allotmentDate ? addDays(allotmentDate, 1) : addDays(closeDate, 3));

    const listingUnblockDate =
      listingDate ||
      (refundDate ? addDays(refundDate, 1) : addDays(closeDate, 4));

    const priceMax = parseNum(ipo.price_max) || 0;
    const lotSize = parseNum(ipo.lot_size);
    const minInvestment =
      parseNum(ipo.min_investment) ||
      (lotSize && priceMax ? Math.round(lotSize * priceMax) : 0);

    const issueSizeCr = parseIssueSizeCr(ipo.issue_size);
    const issueSizeRaw = ipo.issue_size ? String(ipo.issue_size).trim() : null;

    const gmpSource = ipo.gmp || gmpMap.get(ipo.slug) || null;
    const { gmpPrice, gmpPercent } = extractGmp(gmpSource, priceMax);
    const estProfit =
      gmpPrice !== null && lotSize ? Math.round(gmpPrice * lotSize) : null;

    const { sHni, bHni, reservedApps } = computeCategoryStats(
      ipo.type,
      issueSizeCr,
      priceMax,
      lotSize
    );

    return {
      slug: ipo.slug,
      name: ipo.display_name || ipo.name,
      type: ipo.type || "Mainboard",
      status: ipo.status || "",
      openDate,
      closeDate,
      allotmentDate,
      refundDate,
      listingDate,
      refundUnblockDate,
      listingUnblockDate,
      priceBand: ipo.price_band || (priceMax ? `₹${priceMax}` : "TBA"),
      priceMax,
      lotSize,
      minInvestment,
      issueSizeCr,
      issueSizeRaw,
      sHni,
      bHni,
      reservedApps,
      gmpPrice,
      gmpPercent,
      estProfit,
      subscriptionTotal: ipo.subscription_total || null,
      webUrl: ipo.web_url || "https://www.ipoguru.in",
    };
  })
  .filter((ipo) => ipo.closeDate >= todayIST)
  .sort((a, b) => a.closeDate.localeCompare(b.closeDate));

const output = {
  updatedAtIST: new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  }),
  todayIST,
  count: activeIpos.length,
  ipos: activeIpos,
};

await mkdir("public", { recursive: true });
await writeFile("public/data.json", JSON.stringify(output, null, 2), "utf8");
console.log(`Saved ${activeIpos.length} open/upcoming IPOs to public/data.json`);
