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

// Optional fallback: fetch /api/v2/gmp if any live IPO lacks nested GMP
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

    // Tight unblock = refund_date (T+2); Safe unblock = listing_date (T+3)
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

    const gmpSource = ipo.gmp || gmpMap.get(ipo.slug) || null;
    const { gmpPrice, gmpPercent } = extractGmp(gmpSource, priceMax);
    const estProfit =
      gmpPrice !== null && lotSize ? Math.round(gmpPrice * lotSize) : null;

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
      lotSize,
      minInvestment,
      gmpPrice,
      gmpPercent,
      estProfit,
      webUrl: ipo.web_url || "https://www.ipoguru.in",
    };
  })
  // Keep only IPOs you can still apply to (closing today or later)
  .filter((ipo) => ipo.closeDate >= todayIST)
  .sort((a, b) => a.closeDate.localeCompare(b.closeDate));

if (rawIpos.length > 0) {
  console.log("Sample raw GMP object:", JSON.stringify(rawIpos[0].gmp));
}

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
