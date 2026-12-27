/**
 * Core screening engine for Canadian sanctions and listed terrorist entities.
 * Reads the local SQLite index built by scripts/build_data.py. No network calls.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { combinedScore, normalizeName, tokenize } from "./normalize.js";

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

export interface NameRow {
  entry_id: string;
  name: string;
  name_normalized: string;
  name_kind: "primary" | "alias";
  tokens: string[];
}

export interface ScreenHit {
  match_score: number;
  matched_name: string;
  matched_on: "primary" | "alias";
  list_source: string;
  list_source_name: string;
  entity_type: string;
  primary_name: string;
  regime: string | null;
  country: string | null;
  item_number: string | null;
  date_listed: string | null;
  entry_id: string;
  schedule: string | null;
}

const DISCLAIMER =
  "Informational screening against official Canadian lists (Global Affairs Canada SEMA/JVCFOA and Public Safety Canada listed terrorist entities). Not legal advice and not a determination that a person or entity is sanctioned.";

function defaultDbPath(): string {
  if (process.env.SANCTIONS_DB_PATH) return resolve(process.env.SANCTIONS_DB_PATH);
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [
    join(here, "..", "..", "data", "sanctions.sqlite"),
    join(here, "..", "..", "..", "data", "sanctions.sqlite"),
    join(here, "..", "data", "sanctions.sqlite"),
    join(process.cwd(), "data", "sanctions.sqlite"),
  ]) {
    if (existsSync(c)) return c;
  }
  return join(process.cwd(), "data", "sanctions.sqlite");
}

function roundScore(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function parseMetaValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export class SanctionsEngine {
  db: DatabaseSync;
  meta: Record<string, any>;
  names: NameRow[];
  entriesById: Map<string, Row>;

  constructor(dbPath = defaultDbPath()) {
    if (!existsSync(dbPath)) {
      throw new ToolError(
        "DATA_MISSING",
        "Sanctions SQLite index not found at " + dbPath + ". Run npm run build:data first.",
      );
    }
    this.db = new DatabaseSync(dbPath, { readOnly: true });
    this.meta = {};
    for (const row of this.db.prepare("SELECT key, value FROM meta").all() as Row[]) {
      this.meta[row.key] = parseMetaValue(String(row.value));
    }
    this.entriesById = new Map();
    for (const row of this.db.prepare("SELECT * FROM entries").all() as Row[]) {
      this.entriesById.set(row.entry_id, row);
    }
    this.names = (this.db.prepare("SELECT entry_id, name, name_normalized, name_kind, tokens FROM names").all() as Row[]).map(
      (r) => ({
        entry_id: r.entry_id,
        name: r.name,
        name_normalized: r.name_normalized,
        name_kind: r.name_kind,
        tokens: String(r.tokens || "").split(" ").filter(Boolean),
      }),
    );
  }

  close() {
    this.db.close();
  }

  health() {
    return {
      status: "ok",
      server: "ca-sanctions-screening",
      version: "1.0.0",
      entries: {
        total: Number(this.meta.total_count ?? this.entriesById.size),
        sema: Number(this.meta.sema_count ?? 0),
        psc: Number(this.meta.psc_count ?? 0),
        individuals: Number(this.meta.individual_count ?? 0),
        entities: Number(this.meta.entity_count ?? 0),
        vessels: Number(this.meta.vessel_count ?? 0),
      },
      built_at: this.meta.built_at ?? null,
      sema_last_modified: this.meta.sema_last_modified || this.meta.sema_file_mtime || null,
      psc_feed_updated: this.meta.psc_feed_updated || this.meta.psc_file_mtime || null,
    };
  }

  private matchesFilters(entry: Row, entityType?: string, country?: string): boolean {
    if (entityType && entityType !== "all") {
      if (entityType === "entity") {
        if (entry.entity_type !== "entity" && entry.entity_type !== "vessel") return false;
      } else if (entry.entity_type !== entityType) {
        return false;
      }
    }
    if (country) {
      const needle = normalizeName(country);
      const hay = [entry.country, entry.country_raw, entry.regime, entry.list_source]
        .filter(Boolean)
        .map((v) => normalizeName(String(v)))
        .join(" ");
      if (!hay.includes(needle) && !needle.split(" ").every((t) => hay.includes(t))) return false;
    }
    return true;
  }

  screenEntity(args: {
    name: string;
    threshold?: number;
    entity_type?: string;
    country?: string;
    regime?: string;
    limit?: number;
  }) {
    const name = String(args.name ?? "").trim();
    if (!name) throw new ToolError("INVALID_NAME", "Provide a person, company, organization, or vessel name to screen.");
    const threshold = args.threshold === undefined ? 0.78 : Number(args.threshold);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new ToolError("INVALID_THRESHOLD", "threshold must be a number between 0 and 1.");
    }
    const limit = args.limit === undefined ? 10 : Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ToolError("INVALID_LIMIT", "limit must be an integer from 1 to 100.");
    }
    const entityType = args.entity_type ? String(args.entity_type).toLowerCase() : "all";
    if (!["all", "individual", "entity", "vessel"].includes(entityType)) {
      throw new ToolError("INVALID_ENTITY_TYPE", "entity_type must be individual, entity, vessel, or all.");
    }
    const country = args.country || args.regime || undefined;
    const queryNorm = normalizeName(name);
    if (!queryNorm) throw new ToolError("INVALID_NAME", "The name contains no searchable characters.");
    const queryTokens = tokenize(queryNorm);

    const bestByEntry = new Map<string, ScreenHit>();
    for (const row of this.names) {
      const entry = this.entriesById.get(row.entry_id);
      if (!entry || !this.matchesFilters(entry, entityType, country)) continue;
      // Cheap prefilter: skip names that share no tokens and have very different length, unless fuzzy could still hit.
      if (queryTokens.length && row.tokens.length) {
        const shares = queryTokens.some((t) => row.tokens.includes(t) || row.name_normalized.includes(t));
        const lenRatio = Math.min(queryNorm.length, row.name_normalized.length) / Math.max(queryNorm.length, row.name_normalized.length);
        if (!shares && lenRatio < 0.5 && Math.abs(queryNorm.length - row.name_normalized.length) > 4) continue;
      }
      const score = combinedScore(queryNorm, row.name_normalized);
      if (score < threshold) continue;
      const prev = bestByEntry.get(row.entry_id);
      if (prev && prev.match_score > score) continue;
      if (prev && prev.match_score === score && prev.matched_on === "primary" && row.name_kind !== "primary") continue;
      bestByEntry.set(row.entry_id, {
        match_score: roundScore(score),
        matched_name: row.name,
        matched_on: row.name_kind,
        list_source: entry.list_source,
        list_source_name: entry.list_source_name,
        entity_type: entry.entity_type,
        primary_name: entry.primary_name,
        regime: entry.regime,
        country: entry.country,
        item_number: entry.item_number,
        date_listed: entry.date_listed,
        entry_id: entry.entry_id,
        schedule: entry.schedule,
      });
    }

    const matches = [...bestByEntry.values()].sort((a, b) => b.match_score - a.match_score || a.primary_name.localeCompare(b.primary_name));
    const sliced = matches.slice(0, limit);
    const top = sliced[0];
    let status: "clear" | "potential_match" | "exact_match" = "clear";
    if (top) status = top.match_score >= 0.999 ? "exact_match" : "potential_match";
    return {
      query: name,
      normalized_query: queryNorm,
      threshold,
      entity_type: entityType,
      country: country ?? null,
      status,
      match_count: matches.length,
      matches: sliced,
      disclaimer: DISCLAIMER,
      dataset: {
        built_at: this.meta.built_at ?? null,
        total_entries: Number(this.meta.total_count ?? this.entriesById.size),
      },
    };
  }

  batchScreenEntities(args: {
    names: string[];
    threshold?: number;
    entity_type?: string;
    country?: string;
    regime?: string;
    limit?: number;
  }) {
    const names = Array.isArray(args.names) ? args.names : [];
    if (names.length < 1 || names.length > 100) {
      throw new ToolError("INVALID_BATCH", "Provide 1 to 100 names to screen.");
    }
    const perNameLimit = args.limit === undefined ? 5 : Number(args.limit);
    const results = names.map((raw, index) => {
      const name = String(raw ?? "").trim();
      if (!name) {
        return { index, name: raw, ok: false, error: { code: "INVALID_NAME", message: "Empty name." } };
      }
      try {
        const screened = this.screenEntity({
          name,
          threshold: args.threshold,
          entity_type: args.entity_type,
          country: args.country,
          regime: args.regime,
          limit: perNameLimit,
        });
        return {
          index,
          name,
          ok: true,
          status: screened.status,
          match_count: screened.match_count,
          top_hits: screened.matches,
        };
      } catch (e: any) {
        return { index, name, ok: false, error: { code: e.code ?? "INTERNAL_ERROR", message: String(e.message ?? e) } };
      }
    });
    const summary = {
      screened: results.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      clear: results.filter((r) => r.ok && r.status === "clear").length,
      potential_match: results.filter((r) => r.ok && r.status === "potential_match").length,
      exact_match: results.filter((r) => r.ok && r.status === "exact_match").length,
    };
    return {
      threshold: args.threshold ?? 0.78,
      results,
      summary,
      disclaimer: DISCLAIMER,
    };
  }

  getSanctionEntry(args: { entry_id: string }) {
    const entryId = String(args.entry_id ?? "").trim();
    if (!entryId) throw new ToolError("INVALID_ENTRY_ID", "Provide an entry_id from a screening hit.");
    const entry = this.entriesById.get(entryId);
    if (!entry) throw new ToolError("NOT_FOUND", "No sanctions entry found for entry_id '" + entryId + "'.");
    const names = this.names.filter((n) => n.entry_id === entryId);
    return {
      entry_id: entry.entry_id,
      list_source: entry.list_source,
      list_source_name: entry.list_source_name,
      entity_type: entry.entity_type,
      primary_name: entry.primary_name,
      given_name: entry.given_name,
      last_name: entry.last_name,
      aliases: names.filter((n) => n.name_kind === "alias").map((n) => n.name),
      all_names: names.map((n) => ({ name: n.name, kind: n.name_kind })),
      country: entry.country,
      country_raw: entry.country_raw,
      regime: entry.regime,
      schedule: entry.schedule,
      item_number: entry.item_number,
      date_listed: entry.date_listed,
      date_of_birth_or_build_date: entry.date_of_birth,
      ship_imo: entry.ship_imo,
      title_or_ship_type: entry.title_or_ship_type,
      aliases_raw: entry.aliases_raw,
      remarks: entry.remarks,
      last_reviewed: entry.last_reviewed,
      official_url: entry.official_url,
      disclaimer: DISCLAIMER,
    };
  }

  listSanctionsRegimes() {
    const rows = this.db.prepare(
      `SELECT list_source, list_source_name, COALESCE(regime, country, 'Unknown') AS regime,
              SUM(CASE WHEN entity_type='individual' THEN 1 ELSE 0 END) AS individuals,
              SUM(CASE WHEN entity_type='entity' THEN 1 ELSE 0 END) AS entities,
              SUM(CASE WHEN entity_type='vessel' THEN 1 ELSE 0 END) AS vessels,
              COUNT(*) AS total
       FROM entries
       GROUP BY list_source, list_source_name, COALESCE(regime, country, 'Unknown')
       ORDER BY list_source, total DESC, regime`,
    ).all() as Row[];
    const sources = [
      {
        list_source: "sema",
        list_source_name: "Global Affairs Canada — Consolidated Canadian Autonomous Sanctions List",
        official_url: this.meta.sema_page,
        entry_count: Number(this.meta.sema_count ?? 0),
      },
      {
        list_source: "psc",
        list_source_name: "Public Safety Canada — Currently Listed Terrorist Entities",
        official_url: this.meta.psc_page,
        entry_count: Number(this.meta.psc_count ?? 0),
      },
    ];
    return {
      sources,
      regimes: rows.map((r) => ({
        list_source: r.list_source,
        list_source_name: r.list_source_name,
        regime: r.regime,
        individuals: Number(r.individuals),
        entities: Number(r.entities),
        vessels: Number(r.vessels),
        total: Number(r.total),
      })),
      disclaimer: DISCLAIMER,
    };
  }

  sanctionsStats() {
    const bySource = this.db.prepare(
      `SELECT list_source, entity_type, COUNT(*) AS n FROM entries GROUP BY list_source, entity_type`,
    ).all() as Row[];
    const topRegimes = this.db.prepare(
      `SELECT COALESCE(regime, country, 'Unknown') AS regime, list_source, COUNT(*) AS n
       FROM entries GROUP BY list_source, COALESCE(regime, country, 'Unknown')
       ORDER BY n DESC LIMIT 15`,
    ).all() as Row[];
    const breakdown: Record<string, Record<string, number>> = {};
    for (const row of bySource) {
      breakdown[row.list_source] ??= { individual: 0, entity: 0, vessel: 0, total: 0 };
      breakdown[row.list_source][row.entity_type] = Number(row.n);
      breakdown[row.list_source].total += Number(row.n);
    }
    return {
      total_entries: Number(this.meta.total_count ?? this.entriesById.size),
      searchable_names: this.names.length,
      by_source: breakdown,
      entity_type_breakdown: {
        individual: Number(this.meta.individual_count ?? 0),
        entity: Number(this.meta.entity_count ?? 0),
        vessel: Number(this.meta.vessel_count ?? 0),
      },
      top_regimes: topRegimes.map((r) => ({ regime: r.regime, list_source: r.list_source, count: Number(r.n) })),
      built_at: this.meta.built_at ?? null,
      sources: {
        sema: {
          url: this.meta.sema_url,
          sha256: this.meta.sema_sha256,
          last_modified: this.meta.sema_last_modified || this.meta.sema_file_mtime || null,
          count: Number(this.meta.sema_count ?? 0),
        },
        psc: {
          url: this.meta.psc_url,
          sha256: this.meta.psc_sha256,
          feed_updated: this.meta.psc_feed_updated || this.meta.psc_file_mtime || null,
          count: Number(this.meta.psc_count ?? 0),
        },
      },
      disclaimer: DISCLAIMER,
    };
  }
}
