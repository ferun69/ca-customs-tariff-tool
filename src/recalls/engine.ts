/**
 * Core engine for Canada Recalls & Safety Alerts Lookup.
 * Reads the local SQLite index built by scripts/build_data.mjs from the official
 * Government of Canada recalls open data. No network calls at query time.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export class ToolError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

type Row = Record<string, any>;

export const VERSION = "1.0.0";

const ORG_ALIASES: Record<string, string[]> = {
  TC: ["tc", "transport canada", "transport", "vehicles", "vehicle recalls"],
  CFIA: ["cfia", "canadian food inspection agency", "food inspection", "food"],
  "Medical devices": ["medical devices", "medical device", "md", "devices"],
  "Consumer product safety": ["consumer product safety", "consumer products", "cps", "consumer"],
  "Drugs and health products": ["drugs and health products", "drugs", "drug", "health products"],
  "Communications and Public Affairs Branch": ["communications and public affairs branch", "cpab", "communications"],
  "Marketed health products": ["marketed health products", "mhp"],
  "Controlled substances and cannabis": ["controlled substances and cannabis", "cannabis", "controlled substances"],
  HC: ["hc", "health canada"],
};

const CLASS_ALIASES: Record<string, string[]> = {
  "class 1": ["class 1", "class i", "class1", "1"],
  "class 2": ["class 2", "class ii", "class2", "2"],
  "class 3": ["class 3", "class iii", "class3", "3"],
  "type i": ["type i", "type 1", "typei"],
  "type ii": ["type ii", "type 2", "typeii"],
  "type iii": ["type iii", "type 3", "typeiii"],
};

function defaultDbPath(): string {
  if (process.env.RECALLS_DB_PATH) return resolve(process.env.RECALLS_DB_PATH);
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [
    join(here, "..", "..", "data", "recalls.sqlite"),
    join(here, "..", "..", "..", "data", "recalls.sqlite"),
    join(here, "..", "data", "recalls.sqlite"),
    join(process.cwd(), "data", "recalls.sqlite"),
  ]) {
    if (existsSync(c)) return c;
  }
  return join(process.cwd(), "data", "recalls.sqlite");
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) throw new ToolError("INVALID_INPUT", "Expected a number, got " + JSON.stringify(value));
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "y"].includes(s)) return true;
  if (["0", "false", "no", "n"].includes(s)) return false;
  throw new ToolError("INVALID_INPUT", "Expected a boolean, got " + JSON.stringify(value));
}

function parseDate(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new ToolError("INVALID_DATE", field + " must be YYYY-MM-DD, got " + JSON.stringify(value));
  }
  return s;
}

function normalizeText(s: string): string {
  return s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function tokens(s: string): string[] {
  return normalizeText(s).split(/\s+/).filter((t) => t.length > 1 || /^\d+$/.test(t));
}

function ftsQuery(raw: string, mode: "and" | "or"): string {
  const toks = tokens(raw).map((t) => t.replace(/"/g, ""));
  if (!toks.length) return "";
  const parts = toks.map((t) => '"' + t + '"*');
  return parts.join(mode === "and" ? " AND " : " OR ");
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysAgo(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

export class RecallEngine {
  db: DatabaseSync;
  meta: Record<string, string>;

  constructor(dbPath = defaultDbPath()) {
    if (!existsSync(dbPath)) {
      throw new ToolError("DATA_MISSING", "Recall database not found at " + dbPath + ". Run npm run build:data.");
    }
    this.db = new DatabaseSync(dbPath, { readOnly: true });
    this.meta = {};
    for (const row of this.db.prepare("SELECT key, value FROM meta").all() as Row[]) {
      this.meta[row.key] = row.value;
    }
  }

  close() {
    this.db.close();
  }

  datasetInfo() {
    return {
      record_count: Number(this.meta.record_count ?? 0),
      active_count: Number(this.meta.active_count ?? 0),
      archived_count: Number(this.meta.archived_count ?? 0),
      dataset_last_updated: this.meta.dataset_last_updated || null,
      built_at: this.meta.built_at || null,
      source_url: this.meta.source_url || null,
      source_format: this.meta.source_format || null,
      source_sha256: this.meta.source_sha256 || null,
      attribution: this.meta.attribution,
    };
  }

  private resolveAgency(input?: string): string[] | undefined {
    if (!input || !String(input).trim()) return undefined;
    const q = normalizeText(String(input));
    const hits = new Set<string>();
    for (const [org, aliases] of Object.entries(ORG_ALIASES)) {
      if (normalizeText(org) === q || aliases.includes(q) || aliases.some((a) => a.includes(q) || q.includes(a))) {
        hits.add(org);
      }
    }
    // Health Canada is an umbrella over several HC organizations.
    if (q === "health canada" || q === "hc" || q === "sante canada") {
      for (const org of Object.keys(ORG_ALIASES)) {
        if (org !== "TC" && org !== "CFIA") hits.add(org);
      }
    }
    if (!hits.size) {
      // Fall back to substring match against stored organization values.
      const rows = this.db.prepare("SELECT DISTINCT organization FROM recalls").all() as Row[];
      for (const r of rows) {
        if (normalizeText(r.organization).includes(q) || normalizeText(ORG_ALIASES[r.organization]?.[0] ?? "").includes(q)) {
          hits.add(r.organization);
        }
      }
    }
    if (!hits.size) {
      throw new ToolError("UNKNOWN_AGENCY", "Unknown agency/department '" + input + "'. Try CFIA, Transport Canada, TC, Medical devices, Consumer product safety, Drugs, Health Canada.");
    }
    return [...hits];
  }

  private resolveClass(input?: string): string[] | undefined {
    if (!input || !String(input).trim()) return undefined;
    const q = normalizeText(String(input));
    for (const [canonical, aliases] of Object.entries(CLASS_ALIASES)) {
      if (canonical === q || aliases.includes(q)) {
        // Return stored variants that start with the canonical label.
        const like = canonical.replace(/\b\w/g, (c) => c.toUpperCase()).replace("Class", "Class").replace("Type", "Type");
        const stored = canonical.startsWith("class")
          ? "Class " + canonical.slice(-1)
          : canonical === "type i" ? "Type I" : canonical === "type ii" ? "Type II" : "Type III";
        return [stored, like];
      }
    }
    return [String(input).trim()];
  }

  private mapRow(row: Row, extra: Record<string, unknown> = {}) {
    return {
      id: row.nid,
      nid: row.nid,
      title: row.title,
      url: row.url,
      official_url: row.url,
      organization: row.organization,
      agency: row.organization_label,
      department: row.organization_label,
      product: row.product,
      issue: row.issue,
      what_you_should_do: row.what_you_should_do,
      category: row.category,
      recall_class: row.recall_class,
      last_updated: row.last_updated,
      archived: Boolean(row.archived),
      ...extra,
    };
  }

  private summary(row: Row, extra: Record<string, unknown> = {}) {
    return {
      id: row.nid,
      title: row.title,
      product: row.product,
      issue: row.issue,
      agency: row.organization_label,
      organization: row.organization,
      category: row.category,
      recall_class: row.recall_class,
      last_updated: row.last_updated,
      archived: Boolean(row.archived),
      official_url: row.url,
      ...extra,
    };
  }

  searchRecalls(args: {
    query?: string;
    agency?: string;
    department?: string;
    category?: string;
    recall_class?: string;
    date_from?: string;
    date_to?: string;
    include_archived?: boolean;
    limit?: number;
    offset?: number;
  }) {
    const query = (args.query ?? "").trim();
    const includeArchived = asBool(args.include_archived, true);
    const limit = clampInt(args.limit, 20, 1, 100);
    const offset = clampInt(args.offset, 0, 0, 100000);
    const dateFrom = parseDate(args.date_from, "date_from");
    const dateTo = parseDate(args.date_to, "date_to");
    const agencies = this.resolveAgency(args.agency ?? args.department);
    const classes = this.resolveClass(args.recall_class);
    const category = args.category?.trim();

    const where: string[] = [];
    const params: any[] = [];
    if (!includeArchived) where.push("r.archived = 0");
    if (agencies) {
      where.push("r.organization IN (" + agencies.map(() => "?").join(",") + ")");
      params.push(...agencies);
    }
    if (category) {
      where.push("LOWER(IFNULL(r.category, '')) LIKE ?");
      params.push("%" + category.toLowerCase() + "%");
    }
    if (classes) {
      where.push("(" + classes.map(() => "LOWER(IFNULL(r.recall_class, '')) LIKE ?").join(" OR ") + ")");
      for (const c of classes) params.push("%" + c.toLowerCase() + "%");
    }
    if (dateFrom) {
      where.push("r.last_updated IS NOT NULL AND r.last_updated >= ?");
      params.push(dateFrom);
    }
    if (dateTo) {
      where.push("r.last_updated IS NOT NULL AND r.last_updated <= ?");
      params.push(dateTo);
    }

    // Exact NID lookup short-circuit when the query is a recall number.
    if (/^\d{3,}$/.test(query)) {
      const row = this.db.prepare("SELECT * FROM recalls WHERE nid = ?").get(query) as Row | undefined;
      if (row) {
        const filteredOut =
          (!includeArchived && row.archived) ||
          (agencies && !agencies.includes(row.organization)) ||
          (category && !(row.category ?? "").toLowerCase().includes(category.toLowerCase())) ||
          (dateFrom && (!row.last_updated || row.last_updated < dateFrom)) ||
          (dateTo && (!row.last_updated || row.last_updated > dateTo));
        const results = filteredOut ? [] : [this.summary(row, { score: 1 })];
        return {
          query,
          total: results.length,
          limit,
          offset,
          include_archived: includeArchived,
          results,
          dataset: this.datasetInfo(),
        };
      }
    }

    const filterSql = where.length ? " AND " + where.join(" AND ") : "";
    let rows: Row[] = [];
    let total = 0;

    if (query) {
      const runMatch = (mode: "and" | "or") => {
        const match = ftsQuery(query, mode);
        if (!match) return { rows: [] as Row[], total: 0 };
        const countSql = `
          SELECT COUNT(*) AS n
          FROM recalls_fts
          JOIN recalls r ON r.nid = recalls_fts.nid
          WHERE recalls_fts MATCH ? ${filterSql}
        `;
        const n = (this.db.prepare(countSql).get(match, ...params) as Row).n as number;
        const sql = `
          SELECT r.*, bm25(recalls_fts) AS rank
          FROM recalls_fts
          JOIN recalls r ON r.nid = recalls_fts.nid
          WHERE recalls_fts MATCH ? ${filterSql}
          ORDER BY rank ASC, r.last_updated DESC, r.nid DESC
          LIMIT ? OFFSET ?
        `;
        return { rows: this.db.prepare(sql).all(match, ...params, limit, offset) as Row[], total: n };
      };
      try {
        ({ rows, total } = runMatch("and"));
        if (total === 0) ({ rows, total } = runMatch("or"));
      } catch (err: any) {
        throw new ToolError("SEARCH_FAILED", "Full-text search failed: " + String(err?.message ?? err));
      }
    } else {
      const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
      total = (this.db.prepare("SELECT COUNT(*) AS n FROM recalls r " + whereSql).get(...params) as Row).n as number;
      rows = this.db.prepare(
        "SELECT r.* FROM recalls r " + whereSql + " ORDER BY r.last_updated DESC, r.nid DESC LIMIT ? OFFSET ?",
      ).all(...params, limit, offset) as Row[];
    }

    return {
      query: query || null,
      total,
      limit,
      offset,
      include_archived: includeArchived,
      filters: {
        agency: args.agency ?? args.department ?? null,
        category: category ?? null,
        recall_class: args.recall_class ?? null,
        date_from: dateFrom ?? null,
        date_to: dateTo ?? null,
      },
      results: rows.map((r) => this.summary(r, query ? { score: typeof r.rank === "number" ? Number((-r.rank).toFixed(4)) : null } : {})),
      dataset: this.datasetInfo(),
    };
  }

  getRecall(args: { id?: string; recall_id?: string; nid?: string }) {
    const id = String(args.id ?? args.recall_id ?? args.nid ?? "").trim();
    if (!id) throw new ToolError("INVALID_INPUT", "Provide a recall id (NID), e.g. '83051'.");
    const row = this.db.prepare("SELECT * FROM recalls WHERE nid = ?").get(id) as Row | undefined;
    if (!row) throw new ToolError("NOT_FOUND", "No recall found with id '" + id + "'.");
    return {
      result: this.mapRow(row),
      dataset: this.datasetInfo(),
    };
  }

  recentRecalls(args: {
    days?: number;
    agency?: string;
    department?: string;
    category?: string;
    include_archived?: boolean;
    limit?: number;
    offset?: number;
  }) {
    const days = clampInt(args.days, 30, 1, 365);
    const includeArchived = asBool(args.include_archived, true);
    const limit = clampInt(args.limit, 20, 1, 100);
    const offset = clampInt(args.offset, 0, 0, 100000);
    const agencies = this.resolveAgency(args.agency ?? args.department);
    const category = args.category?.trim();
    const from = daysAgo(days);

    const where = ["r.last_updated IS NOT NULL", "r.last_updated >= ?"];
    const params: any[] = [from];
    if (!includeArchived) where.push("r.archived = 0");
    if (agencies) {
      where.push("r.organization IN (" + agencies.map(() => "?").join(",") + ")");
      params.push(...agencies);
    }
    if (category) {
      where.push("LOWER(IFNULL(r.category, '')) LIKE ?");
      params.push("%" + category.toLowerCase() + "%");
    }
    const whereSql = "WHERE " + where.join(" AND ");
    const total = (this.db.prepare("SELECT COUNT(*) AS n FROM recalls r " + whereSql).get(...params) as Row).n as number;
    const rows = this.db.prepare(
      "SELECT r.* FROM recalls r " + whereSql + " ORDER BY r.last_updated DESC, r.nid DESC LIMIT ? OFFSET ?",
    ).all(...params, limit, offset) as Row[];

    return {
      days,
      date_from: from,
      date_to: todayUtc(),
      total,
      limit,
      offset,
      include_archived: includeArchived,
      results: rows.map((r) => this.summary(r)),
      dataset: this.datasetInfo(),
    };
  }

  private scoreMatch(query: string, row: Row): number {
    const q = normalizeText(query);
    if (!q) return 0;
    if (q === String(row.nid)) return 1;
    const title = normalizeText(row.title ?? "");
    const product = normalizeText(row.product ?? "");
    const hay = (title + " " + product + " " + normalizeText(row.issue ?? "")).trim();
    if (title === q || product === q) return 0.98;
    if (title.includes(q) || product.includes(q)) return 0.92;
    const qTokens = tokens(query);
    if (!qTokens.length) return 0;
    const hayTokens = new Set(tokens(hay));
    const matched = qTokens.filter((t) => hayTokens.has(t) || [...hayTokens].some((h) => h.startsWith(t) || t.startsWith(h)));
    const overlap = matched.length / qTokens.length;
    if (overlap === 1) return 0.8;
    if (overlap >= 0.66) return 0.62;
    if (overlap >= 0.5) return 0.48;
    if (overlap > 0) return Number((0.25 + 0.2 * overlap).toFixed(3));
    return 0.15;
  }

  checkProductRecall(args: {
    products?: string[];
    items?: string[];
    queries?: string[];
    include_archived?: boolean;
    limit?: number;
  }) {
    const raw = args.products ?? args.items ?? args.queries;
    if (!Array.isArray(raw) || raw.length < 1) {
      throw new ToolError("INVALID_INPUT", "Provide products: an array of 1-50 product names, brands, or model identifiers.");
    }
    if (raw.length > 50) {
      throw new ToolError("INVALID_INPUT", "Batch check accepts 1-50 products, got " + raw.length + ".");
    }
    const includeArchived = asBool(args.include_archived, true);
    const perItem = clampInt(args.limit, 5, 1, 10);

    const items = raw.map((entry, index) => {
      const query = String(entry ?? "").trim();
      if (!query) {
        return { index, query, matched: false, confidence: 0, match_count: 0, matches: [], error: "Empty product query" };
      }
      const search = this.searchRecalls({ query, include_archived: includeArchived, limit: Math.max(perItem, 8), offset: 0 });
      const scored = search.results
        .map((r) => {
          const row = this.db.prepare("SELECT * FROM recalls WHERE nid = ?").get(r.id) as Row;
          const confidence = this.scoreMatch(query, row);
          return { ...this.summary(row), confidence: Number(confidence.toFixed(3)) };
        })
        .filter((m) => m.confidence >= 0.35)
        .sort((a, b) => b.confidence - a.confidence || String(b.last_updated ?? "").localeCompare(String(a.last_updated ?? "")))
        .slice(0, perItem);
      const top = scored[0];
      return {
        index,
        query,
        matched: scored.length > 0,
        confidence: top?.confidence ?? 0,
        match_count: scored.length,
        matches: scored,
      };
    });

    return {
      item_count: items.length,
      matched_count: items.filter((i) => i.matched).length,
      unmatched_count: items.filter((i) => !i.matched).length,
      include_archived: includeArchived,
      items,
      dataset: this.datasetInfo(),
    };
  }

  recallStats() {
    const byAgency = this.db.prepare(`
      SELECT organization, organization_label AS agency, COUNT(*) AS count,
             SUM(CASE WHEN archived = 0 THEN 1 ELSE 0 END) AS active,
             SUM(CASE WHEN archived = 1 THEN 1 ELSE 0 END) AS archived
      FROM recalls
      GROUP BY organization, organization_label
      ORDER BY count DESC
    `).all() as Row[];
    const byCategory = this.db.prepare(`
      SELECT IFNULL(category, '(none)') AS category, COUNT(*) AS count
      FROM recalls
      GROUP BY category
      ORDER BY count DESC
      LIMIT 40
    `).all() as Row[];
    const byClass = this.db.prepare(`
      SELECT IFNULL(recall_class, '(none)') AS recall_class, COUNT(*) AS count
      FROM recalls
      GROUP BY recall_class
      ORDER BY count DESC
    `).all() as Row[];
    const recentFrom = daysAgo(30);
    const recent30 = (this.db.prepare(
      "SELECT COUNT(*) AS n FROM recalls WHERE last_updated IS NOT NULL AND last_updated >= ?",
    ).get(recentFrom) as Row).n as number;

    return {
      total: Number(this.meta.record_count ?? 0),
      active: Number(this.meta.active_count ?? 0),
      archived: Number(this.meta.archived_count ?? 0),
      recent_30_days: recent30,
      recent_30_days_from: recentFrom,
      dataset_last_updated: this.meta.dataset_last_updated || null,
      built_at: this.meta.built_at || null,
      by_agency: byAgency.map((r) => ({
        organization: r.organization,
        agency: r.agency,
        count: r.count,
        active: r.active,
        archived: r.archived,
      })),
      by_category: byCategory,
      by_recall_class: byClass,
      dataset: this.datasetInfo(),
    };
  }
}
