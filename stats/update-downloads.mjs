// Daily download counter for gravitygames.dev (runs in GitHub Actions, no npm packages).
// Reads lifetime installs from Google Play's install reports (Cloud Storage bucket) and
// first-time downloads from Apple's Sales and Trends reports, then writes stats/downloads.json.
// Credentials come only from environment variables (GitHub Secrets); none are stored here.
//
//   PLAY_ACCESS_TOKEN          short-lived Google token from keyless GitHub sign-in (Workload
//                              Identity Federation, service account download-stats@gravity-balls-515519)
//   PLAY_SERVICE_ACCOUNT_JSON  (alternative) service-account JSON key
//   PLAY_REPORTS_BUCKET        optional, defaults to the account's bucket below
//   ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY (.p8 text), ASC_VENDOR_NUMBER
// Missing credentials for one store keep that store's last known number.
import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

const PACKAGE = "com.gravitygames.gravity";
const APPLE_ID = "6844021168";
const PLAY_BUCKET = "pubsite_prod_4983151811333522046"; // not secret: only readable with access
const APPLE_START = "2026-12-01";            // first day to count Apple downloads from
const APPLE_FIRST_DOWNLOAD = new Set(["1", "1F", "1T", "F1"]); // not updates (7) or re-downloads (3)
const OUT = new URL("./downloads.json", import.meta.url);
const DAILY = new URL("./apple-daily.json", import.meta.url);

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const readJson = (url, fallback) => { try { return JSON.parse(fs.readFileSync(url, "utf8")); } catch { return fallback; } };

// ---------- Google Play ----------
export function parseInstallsCsv(text) {
  // Play report CSVs are UTF-16LE with a header row. Returns rows as objects.
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  const head = lines.shift().split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
  return lines.map((l) => { const c = l.split(",").map((v) => v.replace(/^"|"$/g, "")); return Object.fromEntries(head.map((h, i) => [h, (c[i] || "").trim()])); });
}

export function playTotalFromMonths(months) {
  // months: [{ name, rows }]. Lifetime = sum of "Daily User Installs" over every day.
  let total = 0;
  for (const m of months) for (const r of m.rows) {
    const v = r["Daily User Installs"] ?? r["Install events"] ?? r["Daily Device Installs"] ?? "0";
    total += parseInt(v, 10) || 0;
  }
  return total;
}

async function googleToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/devstorage.read_only",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), sa.private_key);
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${body}.${b64url(sig)}` }) });
  if (!res.ok) throw new Error(`Google token ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token;
}

async function playInstalls() {
  const raw = process.env.PLAY_SERVICE_ACCOUNT_JSON, bucket = process.env.PLAY_REPORTS_BUCKET || PLAY_BUCKET;
  let token = process.env.PLAY_ACCESS_TOKEN;
  if (!token && raw) token = await googleToken(JSON.parse(raw));
  if (!token) { console.log("Play: no credentials, keeping last value"); return null; }
  const auth = { authorization: `Bearer ${token}` };
  const prefix = `stats/installs/installs_${PACKAGE}_`;
  const list = await fetch(`https://storage.googleapis.com/storage/v1/b/${bucket}/o?prefix=${encodeURIComponent(prefix)}`, { headers: auth });
  if (!list.ok) throw new Error(`Play list ${list.status}: ${await list.text()}`);
  const names = ((await list.json()).items || []).map((o) => o.name).filter((n) => n.endsWith("_overview.csv"));
  const months = [];
  for (const name of names) {
    const r = await fetch(`https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}?alt=media`, { headers: auth });
    if (!r.ok) throw new Error(`Play file ${name} ${r.status}`);
    months.push({ name, rows: parseInstallsCsv(new TextDecoder("utf-16le").decode(await r.arrayBuffer())) });
  }
  const total = playTotalFromMonths(months);
  console.log(`Play: ${names.length} monthly reports, ${total} installs`);
  return total;
}

// ---------- Apple ----------
export function appleUnitsFromTsv(tsv) {
  const lines = tsv.split(/\r?\n/).filter((l) => l.trim());
  const head = lines.shift().split("\t");
  const col = (n) => head.indexOf(n);
  const [ti, ui, ai] = [col("Product Type Identifier"), col("Units"), col("Apple Identifier")];
  let units = 0;
  for (const l of lines) {
    const c = l.split("\t");
    if (c[ai] === APPLE_ID && APPLE_FIRST_DOWNLOAD.has(c[ti])) units += parseInt(c[ui], 10) || 0;
  }
  return units;
}

function appleToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "ES256", kid: process.env.ASC_KEY_ID, typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: process.env.ASC_ISSUER_ID, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" }));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: process.env.ASC_PRIVATE_KEY, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64url(sig)}`;
}

async function appleDownloads() {
  const need = ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_PRIVATE_KEY", "ASC_VENDOR_NUMBER"];
  if (need.some((k) => !process.env[k])) { console.log("Apple: no credentials, keeping last value"); return null; }
  const daily = readJson(DAILY, {});
  const token = appleToken();
  const today = new Date();
  for (let d = new Date(APPLE_START + "T00:00:00Z"); d < today; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10);
    if (day in daily) continue;
    const ageDays = (today - d) / 86400000;
    const q = new URLSearchParams({ "filter[frequency]": "DAILY", "filter[reportType]": "SALES", "filter[reportSubType]": "SUMMARY",
      "filter[vendorNumber]": process.env.ASC_VENDOR_NUMBER, "filter[reportDate]": day, "filter[version]": "1_1" });
    const r = await fetch(`https://api.appstoreconnect.apple.com/v1/salesReports?${q}`, { headers: { authorization: `Bearer ${token}`, accept: "application/a-gzip" } });
    if (r.status === 404) { if (ageDays > 3) daily[day] = 0; continue; } // no sales that day, or not published yet
    if (!r.ok) throw new Error(`Apple ${day} ${r.status}: ${await r.text()}`);
    daily[day] = appleUnitsFromTsv(zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString("utf8"));
  }
  fs.writeFileSync(DAILY, JSON.stringify(daily, null, 1) + "\n");
  const total = Object.values(daily).reduce((a, b) => a + b, 0);
  console.log(`Apple: ${Object.keys(daily).length} days, ${total} downloads`);
  return total;
}

// ---------- main ----------
async function main() {
  const last = readJson(OUT, { android: 0, ios: 0 });
  let android = last.android, ios = last.ios, failed = false;
  try { const v = await playInstalls(); if (v !== null) android = v; } catch (e) { failed = true; console.error(String(e)); }
  try { const v = await appleDownloads(); if (v !== null) ios = v; } catch (e) { failed = true; console.error(String(e)); }
  const out = { updated: new Date().toISOString().slice(0, 10), android, ios, total: android + ios };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
  console.log(JSON.stringify(out));
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) main();
