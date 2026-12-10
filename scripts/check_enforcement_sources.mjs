#!/usr/bin/env node
// Daily check of the Taiwan official 科技執法 / 違停 / 區間 / 測速 open-data sources the app downloads.
// For each source: download, fingerprint (SHA-256 of the normalized body) and compare with the last run.
// Result -> Firestore appConfig/enforcementSources:
//   version            bumps by 1 whenever any source changed (the app re-downloads when it is newer)
//   forceVersion       maintainer flag: set it above the apps' value to make every app re-download
//   checkedAt          time of this run
//   sources.<key>      { name, hash, bytes, rows, ok, changedAt, checkedAt }
//
//   node check_enforcement_sources.mjs           # dry run: prints what changed
//   node check_enforcement_sources.mjs --apply   # writes Firestore
//
// Auth: GOOGLE_SERVICE_ACCOUNT_JSON (GitHub Actions secret) or, locally, the Firebase CLI login.

import { createHash, createSign } from "node:crypto";
import { execSync } from "node:child_process";
import { join } from "node:path";
import { createRequire } from "node:module";

const PROJECT = "roadsight-99928";
const DOC = "appConfig/enforcementSources";
const apply = process.argv.includes("--apply");
const UA = "RoadSight-iOS/1.0 (data freshness check)";

// Same URLs as SpeedCameraEnforcementService.swift (keys are what the app stores)
const SOURCES = [
  ["npa", "全國 警政署 測速照相", "https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/EA5E6FCD-B82D-43B7-A5CF-E9893253187E/resource/081CC0DB-BA0D-4316-81AE-A64CEEA685C6/download"],
  ["taipei", "臺北市 科技執法", "https://data.taipei/api/v1/dataset/4715904f-6ce1-41c2-8a68-3bc5303f3607?scope=resourceAquire&limit=1000"],
  ["newtaipei_parking", "新北市 違規停車", "https://data.ntpc.gov.tw/api/datasets/bb59a616-3572-4e92-9d09-01bf422057a6/json?page=0&size=1000"],
  ["newtaipei_average", "新北市 區間平均速率", "https://data.ntpc.gov.tw/api/datasets/27b97ad9-9dba-4ca9-b0ed-14b29000ffec/json?page=0&size=1000"],
  ["taoyuan", "桃園市 科技執法", "https://opendata.tycg.gov.tw/api/v1/dataset.api_access?rid=636bb62e-cc5b-4ad4-ac11-5849ad5c432d&format=json&limit=1000"],
  ["taichung", "臺中市 科技執法", "https://newdatacenter.taichung.gov.tw/api/v1/no-auth/resource.download?rid=2f64bc33-243b-4b97-9089-a5f3ed1d9298"],
  ["tainan", "臺南市 科技執法 (PDF)", "https://www.tnpd.gov.tw/Article/71d16651-5929-91c8-8a06-039fc3dbee6c"],
  ["kaohsiung_intersection", "高雄市 路口科技執法", "https://openapi.kcg.gov.tw/Api/Service/Get/fb29936f-c4ff-4fcf-8d22-24aa62a558cb"],
  ["kaohsiung_pedestrian", "高雄市 不停讓行人", "https://openapi.kcg.gov.tw/Api/Service/Get/d6903a09-3613-4caa-8575-59a049333d86"],
  ["kaohsiung_pedestrian_lease", "高雄市 租賃式不停讓行人", "https://openapi.kcg.gov.tw/Api/Service/Get/b026de91-efa3-46bb-8b95-4c20c8854936"],
  ["kaohsiung_traffic_bureau", "高雄市 交通局建置", "https://openapi.kcg.gov.tw/Api/Service/Get/e67e1f3d-94ca-461d-9e59-10bc10d6a0bf"],
  ["kaohsiung_lrt", "高雄市 輕軌沿線", "https://openapi.kcg.gov.tw/Api/Service/Get/47a810f7-8a2e-4d50-b25e-3f61da15b527"],
  ["kaohsiung_vehicle_type", "高雄市 限制車種", "https://openapi.kcg.gov.tw/Api/Service/Get/c2e51e35-9b1d-4391-bbe8-1a32b4cd88d8"],
  ["kaohsiung_station_parking", "高雄車站 違規停車", "https://data.kcg.gov.tw/Json/Get/6648df63-30ca-4d65-8a2b-783411308770"],
  ["hsinchu_city", "新竹市 科技執法", "https://odws.hccg.gov.tw/001/Upload/25/opendataback/9059/2006/51a0af55-4a9f-43fb-86cc-5ea09ab58bef.json"],
  ["keelung", "基隆市 科技執法", "https://www.klg.gov.tw/cht/upload/TechArea.csv"],
  ["yunlin", "雲林縣 科技執法", "https://opendata.yunlin.gov.tw/Common/OpenDataFileHit.ashx?fsn=D9684B6E150ED1D4"],
  ["pingtung", "屏東縣 科技執法", "https://www-ws.pthg.gov.tw/Upload/2015pthg/0/relfile/0/0/6a3e921a-ff5f-4de3-90ab-1d2094ad1170.json"],
  ["taitung_tech", "臺東縣 科技執法", "https://ttone.taitung.gov.tw/download?id=Rm4wfP%2FjkMwGPGfjlOnP9A%3D%3D"],
  ["taitung_average", "臺東縣 區間平均速率", "https://ttone.taitung.gov.tw/download?id=1njns06QXNg7c4Dq%2F%2F9aYA%3D%3D"],
  ["kinmen", "金門縣 科技執法", "https://ws.kinmen.gov.tw/001/Upload/0/relfile/0/0/9eaa309e-e67d-42ca-bd22-518d1dc39bb5.csv"],
];

// Keys whose values change on every request without the data changing
const VOLATILE = /^(time|timestamp|updatetime|update_time|updated|generated|servertime|requesttime|_?ts)$/i;

function stripVolatile(v) {
  if (Array.isArray(v)) return v.map(stripVolatile);
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v).sort()) if (!VOLATILE.test(k)) out[k] = stripVolatile(v[k]);
    return out;
  }
  return v;
}

/// Fingerprint + row estimate. JSON: canonical form without volatile keys. HTML page (Tainan):
/// only the PDF links (the page has view counters). Everything else (CSV / PDF): bytes as is.
function fingerprint(key, buf) {
  const text = buf.toString("utf8").replace(/^﻿/, "");
  let canon = null, rows = null;
  if (key === "tainan") {
    const links = [...text.matchAll(/href="([^"]+\.pdf)"/gi)].map((m) => m[1]).sort();
    canon = links.join("\n");
    rows = links.length;
  } else {
    try {
      const json = JSON.parse(text);
      // Only the records: wrappers carry per-request ids / times (e.g. Kaohsiung `id`)
      const arr = Array.isArray(json) ? json
        : (json?.result?.results ?? json?.results ?? json?.data ?? json?.Data ?? null);
      canon = JSON.stringify(stripVolatile(Array.isArray(arr) ? arr : json));
      if (Array.isArray(arr)) rows = arr.length;
    } catch {
      if (/^%PDF/.test(text)) canon = null;
      else {
        canon = text.replace(/\r\n/g, "\n").trim();
        rows = Math.max(0, canon.split("\n").length - 1);
      }
    }
  }
  const hash = createHash("sha256").update(canon ?? buf).digest("hex").slice(0, 32);
  return { hash, rows };
}

async function download(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45_000);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: ctrl.signal, redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

// ---------- auth ----------
async function accessToken() {
  const sa = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (sa) {
    const key = JSON.parse(sa);
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
      iss: key.client_email, scope: "https://www.googleapis.com/auth/datastore",
      aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
    })}`;
    const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key).toString("base64url");
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
    });
    const j = await res.json();
    if (!j.access_token) throw new Error(`token: ${JSON.stringify(j)}`);
    return j.access_token;
  }
  // Local: Firebase CLI login (same as upload_noise_cameras.mjs)
  const fbRoot = join(execSync("npm root -g").toString().trim(), "firebase-tools", "lib");
  const require = createRequire(import.meta.url);
  const auth = require(join(fbRoot, "auth.js"));
  const scopes = require(join(fbRoot, "scopes.js"));
  const account = auth.getGlobalDefaultAccount();
  if (!account?.tokens?.refresh_token) throw new Error("Not signed in: run `firebase login` first");
  return (await auth.getAccessToken(account.tokens.refresh_token, [scopes.CLOUD_PLATFORM])).access_token;
}

// ---------- Firestore REST value helpers ----------
const base = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === "boolean") return { booleanValue: v };
  if (Number.isInteger(v)) return { integerValue: String(v) };
  if (typeof v === "number") return { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toValue(x)])) } };
}
function fromValue(v) {
  if (!v) return null;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("stringValue" in v) return v.stringValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return new Date(v.timestampValue);
  if ("mapValue" in v) return Object.fromEntries(Object.entries(v.mapValue.fields ?? {}).map(([k, x]) => [k, fromValue(x)]));
  return null;
}

// ---------- main ----------
const token = await accessToken();
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const prevRes = await fetch(`${base}/${DOC}`, { headers });
const prev = prevRes.ok ? fromValue({ mapValue: { fields: (await prevRes.json()).fields ?? {} } }) : {};
const prevSources = prev.sources ?? {};
const now = new Date();

const results = await Promise.all(SOURCES.map(async ([key, name, url]) => {
  const old = prevSources[key] ?? {};
  try {
    const buf = await download(url);
    const { hash, rows } = fingerprint(key, buf);
    const changed = old.hash !== hash;
    return [key, { name, hash, bytes: buf.length, rows, ok: true, checkedAt: now,
                   changedAt: changed ? now : (old.changedAt ?? now) }, changed, null];
  } catch (e) {
    // Keep the last good state; only mark this run as failed
    return [key, { ...old, name, ok: false, checkedAt: now }, false, `${e.message ?? e}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`];
  }
}));

const changedKeys = results.filter((r) => r[2]).map((r) => r[0]);
const version = (prev.version ?? 0) + (changedKeys.length ? 1 : 0);
for (const [key, s, changed, err] of results) {
  console.log(`${changed ? "CHANGED" : err ? "FAILED " : "same   "} ${key.padEnd(28)} ${String(s.rows ?? "-").padStart(5)} rows ${String(s.bytes ?? "-").padStart(8)} B ${err ?? ""}`);
}
console.log(`version ${prev.version ?? 0} -> ${version} (${changedKeys.length} changed)`);

if (!apply) {
  console.log("dry run: add --apply to write Firestore");
  process.exit(0);
}
const doc = {
  version,
  forceVersion: prev.forceVersion ?? 0,
  checkedAt: now,
  lastChangeAt: changedKeys.length ? now : (prev.lastChangeAt ?? now),
  sources: Object.fromEntries(results.map(([k, s]) => [k, s])),
};
const res = await fetch(`${base}/${DOC}`, {
  method: "PATCH", headers,
  body: JSON.stringify({ fields: toValue(doc).mapValue.fields }),
});
if (!res.ok) throw new Error(`write failed: ${res.status} ${await res.text()}`);
console.log(`wrote ${DOC}`);
