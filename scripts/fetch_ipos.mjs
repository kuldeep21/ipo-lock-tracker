import { mkdir, writeFile } from "node:fs/promises";

const API_URL = "https://www.ipoguru.in/api/v2/ipos";
const API_KEY = process.env.IPO_KEY;

if (!API_KEY) {
  console.error("Missing IPO_KEY environment variable.");
  process.exit(1);
}

const cleanDate = (d) => (d ? String(d).slice(0, 10) : null);

function addDays(isoDate, days) {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

const todayIST = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
}).format(new Date());

const res = await fetch(API_URL, {
  headers: {
    "X-API-KEY": API_KEY,
    Accept: "application/json",
  },
});

if (!res.ok) {
  const body = await res.text();
  console.error(`IPO Guru API error (${res.status}): ${body}`);
  process.exit(1);
}

const payload = await res.json();
const rawIpos = Array.isArray(payload.data) ? payload.data : [];

const activeIpos = rawIpos
  .filter((ipo) => !ipo.dates_tba && ipo.close_date)
  .map((ipo) => {
    const openDate = cleanDate(ipo.open_date);
    const closeDate = cleanDate(ipo.close_date);
    const allotmentDate = cleanDate(ipo.allotment_date);
    const refundDate = cleanDate(ipo.refund_date);
    const listingDate = cleanDate(ipo.listing_date);

    // Safe lock-end defaults to listing_date (buffer against slow bank UPI release)
    const safeUnblockDate =
      listingDate ||
      refundDate ||
      (allotmentDate ? addDays(allotmentDate, 2) : addDays(closeDate, 5));

    const tightUnblockDate =
      refundDate ||
      (allotmentDate ? addDays(allotmentDate, 1) : safeUnblockDate);

    const minInvestment =
      Number(ipo.min_investment) ||
      (ipo.lot_size && ipo.price_max
        ? Number(ipo.lot_size) * Number(ipo.price_max)
        : 0);

    const gmpObj = ipo.gmp && typeof ipo.gmp === "object" ? ipo.gmp : null;
    const gmpValue = gmpObj?.gmp ?? gmpObj?.value ?? gmpObj?.amount ?? null;
    const gmpPercent =
      gmpObj?.gain_percent ?? gmpObj?.est_gain_percent ?? gmpObj?.percent ?? null;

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
      safeUnblockDate,
      tightUnblockDate,
      priceBand: ipo.price_band || (ipo.price_max ? `₹${ipo.price_max}` : "TBA"),
      lotSize: ipo.lot_size || null,
      minInvestment,
      gmpValue,
      gmpPercent,
      webUrl: ipo.web_url || "https://www.ipoguru.in",
    };
  })
  // Keep IPOs whose funds are still locked today or opening in the future
  .filter((ipo) => ipo.safeUnblockDate >= todayIST)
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
console.log(`Saved ${activeIpos.length} active/upcoming IPOs to public/data.json`);
