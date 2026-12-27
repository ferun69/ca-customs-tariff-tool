/**
 * Core engine for the US HTS Tariff & Duty Lookup tool.
 * Reads the local SQLite index built by scripts/build_data.py from the official
 * USITC Harmonized Tariff Schedule. No network calls at query time.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { calculateDuty, parseRate, round2 } from "./rates.js";
import { COUNTRY_ALIASES, normalizeCountryKey } from "./countries.js";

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

export const CHAPTER99_DISCLAIMER =
  "Chapter 99 / Section 301 / Section 232 / IEEPA additional duties and antidumping or countervailing duties (AD/CVD) may apply separately and are not included unless you pass additional_tariff_pct. This estimate is informational and is not a CBP ruling.";

/** FY2027 CBP merchandise processing fee (effective Oct 1, 2026). Rate unchanged at 0.3464%. */
export const MPF_RATE = 0.003464;
export const MPF_MIN_USD = 34.58;
export const MPF_MAX_USD = 670.86;
export const HMF_RATE = 0.00125;

const GSP_EXPIRED_NOTE =
  "GSP (SPI A / A+ / A*) expired on December 31, 2020. Estimates use Column 1 General (or Column 2) unless a current FTA SPI applies.";

function defaultDbPath(): string {
  if (process.env.HTS_DB_PATH) return resolve(process.env.HTS_DB_PATH);
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [
    join(here, "..", "..", "data", "hts.sqlite"),
    join(here, "..", "..", "..", "data", "hts.sqlite"),
    join(here, "..", "data", "hts.sqlite"),
    join(process.cwd(), "data", "hts.sqlite"),
  ]) {
    if (existsSync(c)) return c;
  }
  return join(process.cwd(), "data", "hts.sqlite");
}

export function formatHts(digits: string): string {
  if (!digits) return "";
  if (digits.length <= 4) return digits;
  let out = digits.slice(0, 4) + "." + digits.slice(4, 6);
  if (digits.length > 6) out += "." + digits.slice(6, 8);
  if (digits.length > 8) out += "." + digits.slice(8, 10);
  return out;
}

export function normalizeHtsInput(input: string): string {
  const raw = String(input ?? "").trim();
  if (!raw) throw new ToolError("INVALID_CODE", "HTS code is empty.");
  if (!/^[\d.\s-]+$/.test(raw)) {
    throw new ToolError("INVALID_CODE", '"' + raw + '" is not an HTS code. Use digits, with or without dots (e.g. 0101.30.00.00 or 0101300000).');
  }
  const d = raw.replace(/\D/g, "");
  if (![4, 6, 8, 10].includes(d.length) && !(d.length >= 4 && d.length <= 10)) {
    throw new ToolError("INVALID_CODE", '"' + raw + '" has ' + d.length + " digits; US HTS lookups accept 4, 6, 8, or 10 digits.");
  }
  if (d.length < 4 || d.length > 10) {
    throw new ToolError("INVALID_CODE", '"' + raw + '" has ' + d.length + " digits; US HTS lookups accept 4 to 10 digits.");
  }
  return d;
}

function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

export class HtsEngine {
  db: DatabaseSync;
  meta: Record<string, string> = {};

  constructor(dbPath: string = defaultDbPath()) {
    if (!existsSync(dbPath)) throw new Error("HTS index not found at " + dbPath + ". Run npm run build:data first.");
    this.db = new DatabaseSync(dbPath, { readOnly: true });
    for (const r of this.db.prepare("SELECT key, value FROM meta").all() as Row[]) this.meta[r.key] = r.value;
  }

  get source() {
    return {
      edition: this.meta.source_edition,
      url: this.meta.source_url,
      sha256: this.meta.source_sha256,
      revision: this.meta.hts_revision,
      year: this.meta.hts_year,
      row_count: Number(this.meta.row_count ?? 0),
      ten_digit_count: Number(this.meta.ten_digit_count ?? 0),
      attribution: this.meta.attribution,
    };
  }

  close() { this.db.close(); }

  private rowById(id: number): Row {
    return this.db.prepare("SELECT * FROM hts_rows WHERE id = ?").get(id) as Row;
  }

  private rowsByDigits(d: string): Row[] {
    return this.db.prepare("SELECT * FROM hts_rows WHERE digits = ? ORDER BY id").all(d) as Row[];
  }

  private prefixRows(d: string): Row[] {
    return this.db.prepare("SELECT * FROM hts_rows WHERE digits LIKE ? AND digits != '' ORDER BY digits, id").all(d + "%") as Row[];
  }

  private children(id: number): Row[] {
    return this.db.prepare("SELECT * FROM hts_rows WHERE parent_id = ? ORDER BY id").all(id) as Row[];
  }

  private descendantsCoded(id: number, limit = 200): Row[] {
    const out: Row[] = [];
    const walk = (pid: number) => {
      for (const ch of this.children(pid)) {
        if (ch.digits) out.push(ch);
        if (out.length >= limit) return;
        walk(ch.id);
        if (out.length >= limit) return;
      }
    };
    walk(id);
    return out;
  }

  private ancestors(node: Row): Row[] {
    const out: Row[] = [];
    let p = node.parent_id;
    while (p) {
      const n = this.rowById(p);
      out.unshift(n);
      p = n.parent_id;
    }
    return out;
  }

  private specialMap(row: Row): Record<string, string> {
    const srcId = row.rate_source_id ?? row.id;
    const rows = this.db.prepare("SELECT spi, rate FROM special_rates WHERE row_id = ?").all(srcId) as Row[];
    const out: Record<string, string> = {};
    for (const r of rows) out[r.spi] = r.rate;
    return out;
  }

  private serialize(node: Row, opts: { include_children?: boolean } = {}) {
    const anc = this.ancestors(node);
    const special = this.specialMap(node);
    const units = parseJson<string[]>(node.units_effective_json || node.units_json, []);
    const footnotes = parseJson<any[]>(node.footnotes_json, []);
    const inherited = node.rate_source_id && node.rate_source_id !== node.id;
    const res: Row = {
      hts_code: node.formatted || node.htsno || null,
      digits: node.digits || null,
      indent: node.indent,
      chapter: node.chapter,
      description: node.description,
      full_description: node.full_description,
      hierarchy: anc.map((a) => ({
        hts_code: a.formatted || a.htsno || null,
        indent: a.indent,
        description: a.description,
      })),
      general_rate: node.general_effective || null,
      special_rate: node.special_effective || null,
      special_programs: special,
      column2_rate: node.other_effective || null,
      units_of_quantity: units,
      footnotes,
      quota_quantity: node.quota_quantity || null,
      additional_duties: node.additional_duties || null,
      rates_inherited_from: inherited ? (this.rowById(node.rate_source_id).formatted || this.rowById(node.rate_source_id).htsno) : null,
      source: this.source,
    };
    if (opts.include_children !== false) {
      const kids = this.descendantsCoded(node.id, 100);
      if (kids.length) {
        res.child_lines = kids.map((k) => ({
          hts_code: k.formatted || k.htsno,
          description: k.description,
          full_description: k.full_description,
          general_rate: k.general_effective || null,
          special_rate: k.special_effective || null,
          column2_rate: k.other_effective || null,
          units_of_quantity: parseJson<string[]>(k.units_effective_json, []),
        }));
      }
    }
    return res;
  }

  lookupHtsCode(input: { code: string; limit?: number; offset?: number }) {
    const d = normalizeHtsInput(input.code);
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const offset = Math.max(input.offset ?? 0, 0);
    const exact = this.rowsByDigits(d);
    const base: Row = { query: { code: input.code, normalized_digits: d }, source: this.source };

    if (exact.length === 1 && (d.length === 8 || d.length === 10)) {
      return { ...base, match_type: "exact", result: this.serialize(exact[0]) };
    }
    if (exact.length >= 1 && d.length >= 4) {
      const node = exact[0];
      if (d.length === 8 || d.length === 10) {
        return { ...base, match_type: "exact", result: this.serialize(node) };
      }
      const kids = this.prefixRows(d).filter((r) => r.digits !== d);
      const page = kids.slice(offset, offset + limit);
      return {
        ...base,
        match_type: "prefix",
        result: this.serialize(node, { include_children: false }),
        total_child_lines: kids.length,
        offset, limit,
        child_lines: page.map((k) => ({
          hts_code: k.formatted || k.htsno,
          description: k.description,
          full_description: k.full_description,
          general_rate: k.general_effective || null,
          special_rate: k.special_effective || null,
          column2_rate: k.other_effective || null,
        })),
      };
    }

    const matches = this.prefixRows(d);
    if (!matches.length) {
      throw new ToolError("NOT_FOUND", 'No HTS code matches "' + input.code + '".');
    }
    const page = matches.slice(offset, offset + limit);
    return {
      ...base,
      match_type: "prefix",
      total_matches: matches.length,
      offset, limit,
      matches: page.map((n) => ({
        hts_code: n.formatted || n.htsno,
        description: n.description,
        full_description: n.full_description,
        general_rate: n.general_effective || null,
      })),
    };
  }

  private ftsQuery(q: string, mode: "and" | "or"): string | null {
    const tokens = (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 0);
    if (!tokens.length) return null;
    return tokens.map((t) => '"' + t + '"*').join(mode === "and" ? " AND " : " OR ");
  }

  searchHts(input: {
    query: string; chapter?: string | number; only_10_digit?: boolean;
    limit?: number; offset?: number;
  }) {
    const q = String(input.query ?? "").trim();
    if (!q) throw new ToolError("INVALID_QUERY", "Search query is empty.");
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 100);
    const offset = Math.max(input.offset ?? 0, 0);
    let chapter: string | null = null;
    if (input.chapter !== undefined && input.chapter !== null && String(input.chapter) !== "") {
      const c = String(input.chapter).replace(/\D/g, "");
      if (!c || Number(c) < 1 || Number(c) > 99) {
        throw new ToolError("INVALID_CHAPTER", 'Invalid chapter "' + input.chapter + '". Use 1-99.');
      }
      chapter = c.padStart(2, "0");
    }
    const where: string[] = ["n.digits != ''"];
    const params: any[] = [];
    if (input.only_10_digit) where.push("n.is_10_digit = 1");
    if (chapter) { where.push("n.chapter = ?"); params.push(chapter); }

    const run = (mode: "and" | "or") => {
      const fq = this.ftsQuery(q, mode);
      if (!fq) throw new ToolError("INVALID_QUERY", "Search query has no searchable words.");
      const sql =
        "SELECT n.*, bm25(hts_fts, 8.0, 6.0, 2.0, 1.0) AS score FROM hts_fts JOIN hts_rows n ON n.id = hts_fts.rowid " +
        "WHERE hts_fts MATCH ? AND " + where.join(" AND ") + " ORDER BY score, n.digits";
      return this.db.prepare(sql).all(fq, ...params) as Row[];
    };
    let mode: "and" | "or" = "and";
    let rows = run(mode);
    let relaxed = false;
    if (!rows.length) {
      const alt = run("or");
      if (alt.length) { rows = alt; mode = "or"; relaxed = true; }
    }
    const total = rows.length;
    const page = rows.slice(offset, offset + limit);
    return {
      query: { query: q, chapter, only_10_digit: Boolean(input.only_10_digit), match: mode },
      total_results: total, offset, limit, relaxed_to_any_word: relaxed,
      results: page.map((n) => ({
        hts_code: n.formatted || n.htsno,
        description: n.description,
        full_description: n.full_description,
        general_rate: n.general_effective || null,
        special_rate: n.special_effective || null,
        column2_rate: n.other_effective || null,
        units_of_quantity: parseJson<string[]>(n.units_effective_json, []),
        chapter: n.chapter,
      })),
      source: this.source,
      note: "Keyword matches are suggestions only; official classification depends on the General Rules of Interpretation, chapter notes, and CBP rulings.",
    };
  }

  findCountry(input: string): Row | null {
    const raw = String(input ?? "").trim();
    if (!raw) return null;
    const up = normalizeCountryKey(raw);
    const code = COUNTRY_ALIASES[up] ?? (up.length === 2 ? up : "");
    if (code) {
      const r = this.db.prepare("SELECT * FROM countries WHERE code = ?").get(code) as Row | undefined;
      if (r) return r;
    }
    let r = this.db.prepare("SELECT * FROM countries WHERE UPPER(name) = ?").get(up) as Row | undefined;
    if (!r && up.length >= 4) {
      const c = this.db.prepare("SELECT * FROM countries WHERE UPPER(name) LIKE ? ORDER BY LENGTH(name) LIMIT 2").all(up + "%") as Row[];
      if (c.length === 1) r = c[0];
    }
    return r ?? null;
  }

  listUsTradePrograms(input: { country?: string } = {}) {
    const programs = (this.db.prepare("SELECT * FROM programs ORDER BY spi").all() as Row[]).map((p) => ({
      spi: p.spi,
      name: p.name,
      eligible_countries: parseJson<string[]>(p.countries_json, []),
      note: p.note || null,
    }));
    const out: Row = {
      programs,
      column2_countries: [
        { code: "CU", name: "Cuba" },
        { code: "KP", name: "North Korea" },
        { code: "RU", name: "Russia" },
        { code: "BY", name: "Belarus" },
      ],
      source: this.source,
      note: "Special rates apply only to originating goods that meet the program's rules and are claimed with the SPI on the entry. " + GSP_EXPIRED_NOTE,
    };
    if (input.country) {
      const c = this.findCountry(input.country);
      if (!c) throw new ToolError("UNKNOWN_COUNTRY", 'Country "' + input.country + '" was not recognized. Use an English name or ISO-2 code.');
      const eligible = parseJson<string[]>(c.programs_json, []);
      out.country = {
        code: c.code,
        name: c.name,
        column: c.column2 ? "Column 2" : "Column 1",
        eligible_programs: eligible.map((spi) => {
          const p = programs.find((x) => x.spi === spi);
          return { spi, name: p?.name ?? spi };
        }),
      };
    }
    return out;
  }

  private resolveEstimateRow(code: string): Row {
    const d = normalizeHtsInput(code);
    if (d.length < 8) {
      const items = this.prefixRows(d).filter((r) => r.digit_len === 8 || r.digit_len === 10);
      const unique8 = items.filter((r) => r.digit_len === 8);
      if (unique8.length === 1) return unique8[0];
      if (items.length === 1) return items[0];
      throw new ToolError("AMBIGUOUS_CODE", '"' + code + '" is a prefix covering multiple HTS lines. Give an 8- or 10-digit code.', {
        candidates: items.slice(0, 20).map((i) => ({ hts_code: i.formatted, full_description: i.full_description })),
      });
    }
    const exact = this.rowsByDigits(d);
    if (exact.length) return exact[0];
    if (d.length === 10) {
      const parent = this.rowsByDigits(d.slice(0, 8));
      if (parent.length) {
        throw new ToolError("NOT_FOUND", "HTS number " + formatHts(d) + " does not exist. Parent " + parent[0].formatted + " does.");
      }
    }
    throw new ToolError("NOT_FOUND", 'No HTS code matches "' + code + '".');
  }

  private pickProgram(row: Row, country: Row | null): { spi: string | null; rate: string | null; note: string | null } {
    if (!country) return { spi: null, rate: null, note: null };
    const special = this.specialMap(row);
    const eligible = parseJson<string[]>(country.programs_json, []);
    const preferenceOrder = ["S", "S+", "AU", "BH", "CL", "CO", "IL", "JO", "KR", "MA", "OM", "P", "P+", "PA", "PE", "SG", "JP", "D", "E", "R", "NP", "B", "CA", "MX"];
    for (const spi of preferenceOrder) {
      if (!eligible.includes(spi)) continue;
      if (special[spi] === undefined) continue;
      const rate = special[spi];
      if (/^see /i.test(rate) || /^the /i.test(rate)) {
        return { spi, rate, note: "The Special rate for SPI " + spi + " refers to another HTS provision (" + rate + ") and is not auto-calculated." };
      }
      return { spi, rate, note: null };
    }
    // GSP is listed but expired: do not apply A/A+.
    if (eligible.some((s) => s === "A" || s === "A+" || s === "A*")) {
      return { spi: null, rate: null, note: GSP_EXPIRED_NOTE };
    }
    return { spi: null, rate: null, note: null };
  }

  estimateUsDuty(input: {
    hts_code: string;
    customs_value_usd: number;
    origin_country?: string;
    quantity?: number;
    weight_kg?: number;
    include_mpf?: boolean;
    include_hmf?: boolean;
    additional_tariff_pct?: number;
  }) {
    const value = Number(input.customs_value_usd);
    if (!Number.isFinite(value) || value < 0) {
      throw new ToolError("INVALID_VALUE", "customs_value_usd must be a number >= 0.");
    }
    const extraPct = input.additional_tariff_pct === undefined || input.additional_tariff_pct === null
      ? 0 : Number(input.additional_tariff_pct);
    if (!Number.isFinite(extraPct) || extraPct < 0 || extraPct > 500) {
      throw new ToolError("INVALID_ADDITIONAL_TARIFF", "additional_tariff_pct must be a number from 0 to 500.");
    }
    const row = this.resolveEstimateRow(input.hts_code);
    let country: Row | null = null;
    if (input.origin_country) {
      country = this.findCountry(input.origin_country);
      if (!country) throw new ToolError("UNKNOWN_COUNTRY", 'Country "' + input.origin_country + '" was not recognized. Use an English name or ISO-2 code.');
    }

    const column2 = Boolean(country?.column2);
    const program = column2 ? { spi: null, rate: null, note: "Column 2 countries (CU, KP, RU, BY) are not eligible for Column 1 Special / FTA rates." } : this.pickProgram(row, country);
    const general = row.general_effective || null;
    const col2 = row.other_effective || null;
    let appliedRate = general;
    let appliedColumn = "Column 1 General (MFN)";
    if (column2) {
      appliedRate = col2 || general;
      appliedColumn = "Column 2";
    } else if (program.spi && program.rate && !program.note) {
      appliedRate = program.rate;
      appliedColumn = "Column 1 Special (" + program.spi + ")";
    }

    const qty = input.quantity !== undefined ? Number(input.quantity) : undefined;
    const wt = input.weight_kg !== undefined ? Number(input.weight_kg) : undefined;
    const duty = calculateDuty(appliedRate, value, qty, wt);
    const additional = extraPct ? round2(value * extraPct / 100) : 0;

    const usmcaExempt = program.spi === "S" || program.spi === "S+";
    let mpf: number | null = null;
    let mpfNote: string | null = null;
    if (input.include_mpf) {
      if (usmcaExempt && duty.calculable) {
        mpf = 0;
        mpfNote = "USMCA originating goods claimed under SPI S/S+ are exempt from the Merchandise Processing Fee.";
      } else {
        const raw = value * MPF_RATE;
        mpf = round2(Math.min(MPF_MAX_USD, Math.max(MPF_MIN_USD, raw)));
        mpfNote = `Formal-entry MPF is 0.3464% of entered value, minimum $${MPF_MIN_USD.toFixed(2)}, maximum $${MPF_MAX_USD.toFixed(2)} (FY2027).`;
      }
    }
    let hmf: number | null = null;
    if (input.include_hmf) hmf = round2(value * HMF_RATE);

    const dutyAmt = duty.estimated_duty_usd;
    const fees = (mpf ?? 0) + (hmf ?? 0);
    const landed = dutyAmt === null ? null : round2(value + dutyAmt + additional + fees);

    return {
      input: {
        hts_code: input.hts_code,
        customs_value_usd: value,
        origin_country: country ? { code: country.code, name: country.name } : null,
        quantity: qty ?? null,
        weight_kg: wt ?? null,
        include_mpf: Boolean(input.include_mpf),
        include_hmf: Boolean(input.include_hmf),
        additional_tariff_pct: extraPct,
      },
      matched: {
        hts_code: row.formatted || row.htsno,
        full_description: row.full_description,
        general_rate: general,
        special_rate: row.special_effective || null,
        special_programs: this.specialMap(row),
        column2_rate: col2,
        units_of_quantity: parseJson<string[]>(row.units_effective_json, []),
        rates_inherited_from: row.rate_source_id !== row.id ? (this.rowById(row.rate_source_id).formatted || null) : null,
      },
      rate_applied: {
        column: appliedColumn,
        spi: program.spi,
        rate: appliedRate,
        rate_type: duty.parsed.kind,
        estimated_duty_usd: dutyAmt,
        calculable: duty.calculable,
        reason: duty.reason,
      },
      additional_tariff_usd: extraPct ? additional : 0,
      mpf_usd: mpf,
      hmf_usd: hmf,
      mpf_note: mpfNote,
      total_estimated_landed_cost_usd: landed,
      notes: [
        CHAPTER99_DISCLAIMER,
        program.note,
        "Preferential rates apply only when the goods originate under the program rules and the importer claims the SPI.",
      ].filter(Boolean),
      source: this.source,
    };
  }

  batchEstimateUsDuty(input: {
    items: Array<{
      hts_code: string;
      customs_value_usd: number;
      origin_country?: string;
      quantity?: number;
      weight_kg?: number;
      additional_tariff_pct?: number;
      description?: string;
    }>;
    default_origin_country?: string;
    include_mpf?: boolean;
    include_hmf?: boolean;
    additional_tariff_pct?: number;
  }) {
    const items = input.items ?? [];
    if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
      throw new ToolError("INVALID_BATCH", "batch_estimate_us_duty accepts 1 to 100 items.");
    }
    const results = items.map((item, index) => {
      try {
        const est = this.estimateUsDuty({
          hts_code: item.hts_code,
          customs_value_usd: item.customs_value_usd,
          origin_country: item.origin_country ?? input.default_origin_country,
          quantity: item.quantity,
          weight_kg: item.weight_kg,
          include_mpf: input.include_mpf,
          include_hmf: input.include_hmf,
          additional_tariff_pct: item.additional_tariff_pct ?? input.additional_tariff_pct,
        });
        return { index, ok: true, description: item.description ?? null, result: est };
      } catch (e: any) {
        const err = e instanceof ToolError ? { code: e.code, message: e.message, details: e.details } : { code: "INTERNAL_ERROR", message: String(e?.message ?? e) };
        return { index, ok: false, hts_code: item.hts_code, error: err };
      }
    });
    const ok = results.filter((r) => r.ok) as Array<{ ok: true; result: any }>;
    const sum = (fn: (r: any) => number) => round2(ok.reduce((a, r) => a + fn(r.result), 0));
    return {
      items: results,
      summary: {
        item_count: items.length,
        succeeded_count: ok.length,
        failed_count: results.length - ok.length,
        total_customs_value_usd: sum((r) => r.input.customs_value_usd),
        total_base_duty_usd: sum((r) => r.rate_applied.estimated_duty_usd ?? 0),
        total_additional_tariff_usd: sum((r) => r.additional_tariff_usd ?? 0),
        total_mpf_usd: input.include_mpf ? sum((r) => r.mpf_usd ?? 0) : 0,
        total_hmf_usd: input.include_hmf ? sum((r) => r.hmf_usd ?? 0) : 0,
        total_estimated_landed_cost_usd: sum((r) => r.total_estimated_landed_cost_usd ?? r.input.customs_value_usd),
      },
      notes: [CHAPTER99_DISCLAIMER],
      source: this.source,
    };
  }
}

export { parseRate, calculateDuty };
