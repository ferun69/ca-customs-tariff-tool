#!/usr/bin/env node
/**
 * Download the official Government of Canada recalls open data and build
 * data/recalls.sqlite with an FTS5 index.
 *
 *   node scripts/build_data.mjs           # use cached JSON/CSV if present
 *   node scripts/build_data.mjs --force   # re-download, then rebuild
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(ROOT, "data");
const JSON_PATH = join(DATA_DIR, "HCRSAMOpenData.json");
const CSV_PATH = join(DATA_DIR, "HCRSAMOpenData.csv");
const DB_PATH = join(DATA_DIR, "recalls.sqlite");
const JSON_URL = "https://recalls-rappels.canada.ca/sites/default/files/opendata-donneesouvertes/HCRSAMOpenData.json";
const CSV_URL = "https://recalls-rappels.canada.ca/sites/default/files/opendata-donneesouvertes/HCRSAMOpenData.csv";

const ORG_LABELS = {
  TC: "Transport Canada",
  CFIA: "Canadian Food Inspection Agency",
  "Medical devices": "Health Canada — Medical devices",
  "Consumer product safety": "Health Canada — Consumer product safety",
  "Drugs and health products": "Health Canada — Drugs and health products",
  "Communications and Public Affairs Branch": "Health Canada — Communications and Public Affairs Branch",
  "Marketed health products": "Health Canada — Marketed health products",
  "Controlled substances and cannabis": "Health Canada — Controlled substances and cannabis",
  HC: "Health Canada",
};

const force = process.argv.includes("--force") || process.env.FORCE_REFRESH === "1";

function log(msg) {
  console.error(msg);
}

async function download(url, dest) {
  log("Downloading " + url);
  const res = await fetch(url, { headers: { "user-agent": "canada-recalls-safety-alerts/1.0 (open-data indexer)" } });
  if (!res.ok) throw new Error("Download failed " + res.status + " " + res.statusText + " for " + url);
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(dest, buf);
  const lastModified = res.headers.get("last-modified");
  log("Saved " + dest + " (" + buf.length + " bytes)" + (lastModified ? ", Last-Modified: " + lastModified : ""));
  return { bytes: buf.length, lastModified, sha256: createHash("sha256").update(buf).digest("hex") };
}

function parseCsv(text) {
  const rows = [];
  let i = 0;
  const s = text.replace(/^\uFEFF/, "");
  const len = s.length;
  function parseRow() {
    const cols = [];
    let cur = "";
    let inQuotes = false;
    while (i < len) {
      const c = s[i];
      if (inQuotes) {
        if (c === '"') {
          if (s[i + 1] === '"') { cur += '"'; i += 2; continue; }
          inQuotes = false; i++; continue;
        }
        cur += c; i++; continue;
      }
      if (c === '"') { inQuotes = true; i++; continue; }
      if (c === ",") { cols.push(cur); cur = ""; i++; continue; }
      if (c === "\n") { i++; cols.push(cur); return cols; }
      if (c === "\r") { i++; continue; }
      cur += c; i++;
    }
    if (cur.length || cols.length) { cols.push(cur); return cols; }
    return null;
  }
  const header = parseRow();
  if (!header) return [];
  while (i < len) {
    const cols = parseRow();
    if (!cols) break;
    if (cols.length === 1 && cols[0] === "") continue;
    const rec = {};
    for (let k = 0; k < header.length; k++) rec[header[k]] = cols[k] ?? "";
    rows.push(rec);
  }
  return rows;
}

function normalizeRecord(raw) {
  const nid = String(raw.NID ?? raw.nid ?? "").trim();
  if (!nid) return null;
  const archivedRaw = String(raw.Archived ?? raw.archived ?? "0").trim();
  const archived = archivedRaw === "1" || archivedRaw.toLowerCase() === "true" ? 1 : 0;
  const lastUpdated = raw["Last updated"] ?? raw.last_updated ?? null;
  const last = lastUpdated == null || String(lastUpdated).trim() === "" ? null : String(lastUpdated).trim().slice(0, 10);
  const product = raw.Product ?? raw.product;
  const recallClass = String(raw["Recall class"] ?? raw.recall_class ?? "").trim();
  const organization = String(raw.Organization ?? raw.organization ?? "").trim();
  return {
    nid,
    title: String(raw.Title ?? raw.title ?? "").trim(),
    url: String(raw.URL ?? raw.url ?? "").trim(),
    organization,
    organization_label: ORG_LABELS[organization] ?? organization,
    product: product == null || String(product).trim() === "" ? null : String(product).trim(),
    issue: String(raw.Issue ?? raw.issue ?? "").trim() || null,
    what_you_should_do: String(raw["What you should do"] ?? raw.what_you_should_do ?? "").trim() || null,
    category: String(raw.Category ?? raw.category ?? "").trim() || null,
    recall_class: recallClass && recallClass !== "--" ? recallClass : null,
    last_updated: last,
    archived,
  };
}

async function loadRecords() {
  mkdirSync(DATA_DIR, { recursive: true });
  let source = "json";
  let downloadMeta = { bytes: 0, lastModified: null, sha256: null };

  const needJson = force || !existsSync(JSON_PATH);
  if (needJson) {
    try {
      downloadMeta = await download(JSON_URL, JSON_PATH);
    } catch (err) {
      log("JSON download failed: " + (err?.message ?? err) + ". Trying CSV fallback.");
      downloadMeta = await download(CSV_URL, CSV_PATH);
      source = "csv";
    }
  } else {
    const buf = readFileSync(JSON_PATH);
    downloadMeta = {
      bytes: buf.length,
      lastModified: statSync(JSON_PATH).mtime.toISOString(),
      sha256: createHash("sha256").update(buf).digest("hex"),
    };
    log("Using cached " + JSON_PATH + " (" + buf.length + " bytes)");
  }

  if (source === "json" && existsSync(JSON_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(JSON_PATH, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("JSON root is not an array");
      return { records: parsed.map(normalizeRecord).filter(Boolean), source: "json", downloadMeta, sourceUrl: JSON_URL };
    } catch (err) {
      log("JSON parse failed: " + (err?.message ?? err) + ". Trying CSV fallback.");
    }
  }

  if (force || !existsSync(CSV_PATH)) {
    downloadMeta = await download(CSV_URL, CSV_PATH);
  }
  const csvRecords = parseCsv(readFileSync(CSV_PATH, "utf8")).map(normalizeRecord).filter(Boolean);
  return { records: csvRecords, source: "csv", downloadMeta, sourceUrl: CSV_URL };
}

function buildDb(records, meta) {
  if (existsSync(DB_PATH)) unlinkSync(DB_PATH);
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = OFF;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE recalls (
      nid TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      organization TEXT NOT NULL,
      organization_label TEXT NOT NULL,
      product TEXT,
      issue TEXT,
      what_you_should_do TEXT,
      category TEXT,
      recall_class TEXT,
      last_updated TEXT,
      archived INTEGER NOT NULL
    );
    CREATE INDEX idx_recalls_org ON recalls(organization);
    CREATE INDEX idx_recalls_org_label ON recalls(organization_label);
    CREATE INDEX idx_recalls_category ON recalls(category);
    CREATE INDEX idx_recalls_class ON recalls(recall_class);
    CREATE INDEX idx_recalls_updated ON recalls(last_updated);
    CREATE INDEX idx_recalls_archived ON recalls(archived);
    CREATE VIRTUAL TABLE recalls_fts USING fts5(
      nid,
      title,
      product,
      issue,
      category,
      organization,
      organization_label,
      what_you_should_do,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);

  const insert = db.prepare(`
    INSERT INTO recalls (
      nid, title, url, organization, organization_label, product, issue,
      what_you_should_do, category, recall_class, last_updated, archived
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO recalls_fts (
      nid, title, product, issue, category, organization, organization_label, what_you_should_do
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN");
  let inserted = 0;
  for (const r of records) {
    insert.run(
      r.nid, r.title, r.url, r.organization, r.organization_label, r.product, r.issue,
      r.what_you_should_do, r.category, r.recall_class, r.last_updated, r.archived,
    );
    insertFts.run(
      r.nid, r.title, r.product ?? "", r.issue ?? "", r.category ?? "",
      r.organization, r.organization_label, r.what_you_should_do ?? "",
    );
    inserted++;
  }
  db.exec("COMMIT");

  const dates = records.map((r) => r.last_updated).filter(Boolean).sort();
  const active = records.filter((r) => r.archived === 0).length;
  const archived = records.filter((r) => r.archived === 1).length;
  const builtAt = new Date().toISOString();
  const metaRows = {
    source_url: meta.sourceUrl,
    source_format: meta.source,
    source_sha256: meta.downloadMeta.sha256 ?? "",
    source_bytes: String(meta.downloadMeta.bytes ?? 0),
    source_last_modified: meta.downloadMeta.lastModified ?? "",
    record_count: String(inserted),
    active_count: String(active),
    archived_count: String(archived),
    dataset_last_updated: dates.at(-1) ?? "",
    dataset_first_updated: dates[0] ?? "",
    built_at: builtAt,
    schema_version: "1",
    attribution: "Contains information licensed under the Open Government Licence – Canada. Source: Government of Canada recalls and safety alerts open data.",
  };
  const putMeta = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
  for (const [k, v] of Object.entries(metaRows)) putMeta.run(k, v);

  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();
  return { inserted, active, archived, lastUpdated: dates.at(-1) ?? null, builtAt };
}

const t0 = Date.now();
const loaded = await loadRecords();
if (!loaded.records.length) {
  console.error("No recall records parsed from official data.");
  process.exit(1);
}
const built = buildDb(loaded.records, loaded);
const ms = Date.now() - t0;
log(JSON.stringify({
  ok: true,
  records: built.inserted,
  active: built.active,
  archived: built.archived,
  dataset_last_updated: built.lastUpdated,
  source: loaded.source,
  db: DB_PATH,
  build_ms: ms,
}, null, 2));
