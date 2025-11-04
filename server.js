// server.js — Google Sheets–driven Diamond Quote API (INR)
// Requires: npm i express cors node-fetch@3 csv-parse
// Run local (CMD): set "PRICES_CSV_URL=https://...&output=csv" && npm start

import express from "express";
import cors from "cors";
import fetch from "node-fetch";
import { parse } from "csv-parse/sync";

// ====== CONFIG ======
const PRICES_CSV_URL = process.env.PRICES_CSV_URL; // REQUIRED (Publish-to-web CSV URL)
const REFRESH_SECONDS = Number(process.env.REFRESH_SECONDS ?? 180); // cache window
const TOLERANCE_PCT = Number(process.env.TOLERANCE_PCT ?? 1);       // clarity total ±%
const MIN_SPREAD = Number(process.env.MIN_SPREAD ?? 0);             // optional min/ct multiplier (e.g., 0.01 = -1%)
const MAX_SPREAD = Number(process.env.MAX_SPREAD ?? 0);             // optional max/ct multiplier

// Canonical value sets
const CLARITIES = ["VVS","VS","SI1","SI2","SI3","I1","I2","I3"];
const CANON_COLORS = ["D–G","G–H"]; // EN DASH
const CANON_SIZES  = ["-2","+2-6.5","+6.5-11","+11-14","+14","1/5","1/4","1/3","3/8","1/2"];

// ====== STATE ======
let priceMap = new Map(); // key: `${color}|${size}|${clarity}` -> number (INR/ct)
let lastLoaded = null;
let etag = null;
let lastFetchTs = 0;

// ====== HELPERS ======
const norm = (s) => String(s ?? "").trim();
const stripCommas = (n) => Number(String(n ?? "").replace(/,/g, ""));
// Convert figure/en/em/minus dashes to ASCII hyphen
const toAsciiDash = (s) => norm(s).replace(/[\u2012\u2013\u2014\u2212]/g, "-");

// Flexible mapping: header variations → canonical keys
function mapHeaders(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const key = norm(k).toLowerCase().replace(/\s+/g, "");
    if (["colorrange","colourrange","color","colour"].includes(key)) out.colorRange = v;
    else if (["sizeband","size","sieve","band"].includes(key)) out.sizeBand = v;
    else if (["clarity","claritygrade","grade"].includes(key)) out.clarity = v;
    else if (["priceperctinr","price","pricepercaratinr","price_inr"].includes(key)) out.pricePerCtINR = v;
  }
  return out;
}

// Canonicalize color: accept "D-G" or "D–G", return EN DASH form
function canonColor(val) {
  const s = norm(val).toUpperCase().replace(/-/g, "–");
  return CANON_COLORS.includes(s) ? s : null;
}

// Canonicalize size: accept mixed dashes/spaces; return exact tokens
function canonSize(val) {
  let s = toAsciiDash(val).replace(/\s+/g, "");
  s = s.replace(/–/g, "-");
  const map = {
    "-2": "-2",
    "+2-6.5": "+2-6.5",
    "+6.5-11": "+6.5-11",
    "+11-14": "+11-14",
    "+14": "+14",
    "1/5": "1/5",
    "1/4": "1/4",
    "1/3": "1/3",
    "3/8": "3/8",
    "1/2": "1/2",
  };
  return map[s] || null;
}

const validClarity = (v) => CLARITIES.includes(norm(v).toUpperCase());

// ====== LOADER (tolerant, cached) ======
async function loadCsvPrices(force = false) {
  if (!PRICES_CSV_URL) throw new Error("PRICES_CSV_URL is not set");

  const now = Date.now();
  if (!force && now - lastFetchTs < REFRESH_SECONDS * 1000 && priceMap.size > 0) return;
  lastFetchTs = now;

  const headers = {};
  if (etag) headers["If-None-Match"] = etag;

  const res = await fetch(PRICES_CSV_URL, { headers });
  if (res.status === 304) return; // unchanged
  if (!res.ok) throw new Error(`CSV fetch failed: ${res.status}`);

  const csv = await res.text();
  etag = res.headers.get("etag") || etag;

  // Parse CSV (header row required)
  const rows = parse(csv, { columns: true, skip_empty_lines: true, trim: true });

  const m = new Map();
  let rejected = 0;
  const firstErrors = [];

  for (const r of rows) {
    const rr = mapHeaders(r);

    const color = canonColor(rr.colorRange);
    const size  = canonSize(rr.sizeBand);
    const clar  = norm(rr.clarity).toUpperCase();
    const price = stripCommas(rr.pricePerCtINR);

    let reason = "";
    if (!color) reason = `bad colorRange "${rr.colorRange}"`;
    else if (!size) reason = `bad sizeBand "${rr.sizeBand}"`;
    else if (!validClarity(clar)) reason = `bad clarity "${rr.clarity}"`;
    else if (!Number.isFinite(price) || price <= 0) reason = `bad price "${rr.pricePerCtINR}"`;

    if (reason) {
      rejected++;
      if (firstErrors.length < 5) firstErrors.push({ row: r, reason });
      continue;
    }
    m.set(`${color}|${size}|${clar}`, price);
  }

  if (m.size === 0) {
    console.error("[prices] All rows rejected. First issues:", firstErrors);
    throw new Error("CSV parsed but no valid rows found");
  }

  priceMap = m;
  lastLoaded = new Date().toISOString();
  console.log(`[prices] loaded ${m.size} rows, rejected ${rejected} @ ${lastLoaded}`);
}

// Initial load + periodic refresh
await loadCsvPrices(true);
setInterval(() => {
  loadCsvPrices().catch(e => console.error("[prices] refresh error:", e.message));
}, Math.max(REFRESH_SECONDS, 30) * 1000);

// ====== API ======
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(cors({ origin: true }));

app.get("/health", async (_req, res) => {
  try { await loadCsvPrices(); } catch {}
  res.json({ ok: true, lastLoaded, rows: priceMap.size, refreshSeconds: REFRESH_SECONDS });
});

app.get("/config", (_req, res) => {
  res.json({
    currency: "INR",
    tolerancePct: TOLERANCE_PCT,
    colorRanges: CANON_COLORS,
    sizeBands: CANON_SIZES,
    clarities: CLARITIES
  });
});

app.post("/quote", async (req, res) => {
  try {
    await loadCsvPrices();
    const { input } = req.body || {};
    if (!input) return res.status(400).json({ error: "Missing input" });

    const parcelWeightCt = Number(input.parcelWeightCt || 0);
    const colorRangeRaw  = input.colorRange;
    const sizeBandRaw    = input.sizeBand;
    const d              = input.clarityDist || {};

    if (!(parcelWeightCt > 0)) return res.status(400).json({ error: "parcelWeightCt must be > 0" });

    const colorRange = canonColor(colorRangeRaw);
    if (!colorRange) return res.status(400).json({ error: `Invalid colorRange "${colorRangeRaw}"` });

    const sizeBand = canonSize(sizeBandRaw);
    if (!sizeBand) return res.status(400).json({ error: `Invalid sizeBand "${sizeBandRaw}"` });

    // Validate clarity mix
    let total = 0;
    const dist = {};
    for (const c of CLARITIES) {
      const v = Number(d[c] || 0);
      if (v < 0 || v > 100) return res.status(400).json({ error: `clarityDist.${c} out of range` });
      total += v; dist[c] = v;
    }
    if (Math.abs(total - 100) > TOLERANCE_PCT) {
      return res.status(400).json({ error: `Clarity total must be 100% ± ${TOLERANCE_PCT}%`, totalPct: total });
    }

    // Weighted INR/ct from sheet
    let perCt = 0;
    for (const c of CLARITIES) {
      const key = `${colorRange}|${sizeBand}|${c}`;
      const price = priceMap.get(key);
      if (!price) return res.status(400).json({ error: `Missing price for ${key} in sheet` });
      perCt += (dist[c] / 100) * price;
    }

    const minPerCt = perCt * (1 - MIN_SPREAD);
    const maxPerCt = perCt * (1 + MAX_SPREAD);

    res.json({
      minOffer: Math.round(minPerCt * parcelWeightCt),
      maxOffer: Math.round(maxPerCt * parcelWeightCt),
      perCt: Math.round(perCt),
      breakdown: {
        parcelWeightCt,
        colorRange,
        sizeBand,
        clarityDist: dist,
        minPerCt: Math.round(minPerCt),
        maxPerCt: Math.round(maxPerCt),
        source: { url: PRICES_CSV_URL, lastLoaded }
      }
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
});

// ====== START ======
const PORT = process.env.PORT || 8787;
app.listen(PORT, () => console.log(`Sheets Quote API on :${PORT}`));
