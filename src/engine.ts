/**
 * Core engine for the Canadian Customs Tariff & Duty Lookup tool.
 * Reads the local SQLite index built by scripts/build_data.py from CBSA's official
 * Customs Tariff spreadsheet. No network calls.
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

export const UOM_NAMES: Record<string, string> = {
  CTM: "Mass in carats", DZN: "Number of dozen", GRM: "Mass in grams", GRO: "Gross (12 dozen)",
  HLT: "Liquid volume in hectolitres", KGM: "Mass in kilograms", KNS: "Mass in kilograms of named substance",
  KSD: "Mass in kilograms air dry", LPA: "Liquid volume in litres of pure alcohol", LTR: "Liquid volume in litres",
  MIL: "Thousands", MTK: "Area in square metres", MTQ: "Volume in cubic metres", MTR: "Metres",
  MWH: "Electrical energy in megawatt-hours", NAP: "Number of packages", NMB: "Number", PAR: "Number of pairs",
  TMQ: "Volume in thousands of cubic metres", TNE: "Mass in metric tonnes", TSD: "Mass in metric tonnes air dry",
  "-": "No unit of measure required",
};

const TREATMENT_ALIASES: Record<string, string> = {
  CUSMA: "UST", USMCA: "UST", TMEC: "UST", USA: "UST", US: "UST",
  MEXICO: "MXT", CETA: "CEUT", EU: "CEUT", CPTPP: "CPTPT", TPP: "CPTPT",
  CUKTCA: "UKT", UK: "UKT", CIFTA: "CIAT", ISRAEL: "CIAT", CKFTA: "KRT", KOREA: "KRT",
  GENERAL: "GT",
};

const COUNTRY_ALIASES: Record<string, string> = {
  USA: "US", "UNITED STATES": "US", "UNITED STATES OF AMERICA": "US", AMERICA: "US", "U S A": "US", "U S": "US",
  UK: "GB", "UNITED KINGDOM": "GB", "GREAT BRITAIN": "GB", BRITAIN: "GB", ENGLAND: "GB",
  MEXICO: "MX", CHINA: "CN", "PEOPLES REPUBLIC OF CHINA": "CN", PRC: "CN", JAPAN: "JP", "SOUTH KOREA": "KR",
  KOREA: "KR", "REPUBLIC OF KOREA": "KR", GERMANY: "DE", FRANCE: "FR", ITALY: "IT", SPAIN: "ES", VIETNAM: "VN",
  "VIET NAM": "VN", INDIA: "IN", TAIWAN: "TW", INDONESIA: "ID", NETHERLANDS: "NL", HOLLAND: "NL",
  TURKEY: "TR", TURKIYE: "TR", CZECHIA: "CZ", UAE: "AE", BRASIL: "BR", MYANMAR: "BU", "RUSSIAN FEDERATION": "RU",
};

function defaultDbPath(): string {
  if (process.env.TARIFF_DB_PATH) return resolve(process.env.TARIFF_DB_PATH);
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [join(here, "..", "data", "tariff.sqlite"), join(here, "..", "..", "data", "tariff.sqlite"),
    join(process.cwd(), "data", "tariff.sqlite")]) {
    if (existsSync(c)) return c;
  }
  return join(process.cwd(), "data", "tariff.sqlite");
}

export function formatCode(d: string): string {
  if (d.length <= 2) return d;
  if (d.length <= 4) return d.slice(0, 2) + "." + d.slice(2);
  let out = d.slice(0, 4) + "." + d.slice(4, 6);
  if (d.length > 6) out += "." + d.slice(6, 8);
  if (d.length > 8) out += "." + d.slice(8, 10);
  return out;
}

export function normalizeCodeInput(input: string): string {
  const raw = String(input ?? "").trim();
  if (!raw) throw new ToolError("INVALID_CODE", "Tariff code is empty.");
  if (!/^[\d.\s-]+$/.test(raw)) {
    throw new ToolError("INVALID_CODE", '"' + raw + '" is not a tariff code. Use digits, with or without dots (e.g. 3208.90.90.20 or 3208909020).');
  }
  const d = raw.replace(/\D/g, "");
  if (d.length < 2 || d.length > 10) {
    throw new ToolError("INVALID_CODE", '"' + raw + '" has ' + d.length + " digits; Canadian tariff codes have 2 to 10 digits.");
  }
  return d;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Canadian province / territory codes accepted by estimate_duty and batch_estimate_duty. */
export const PROVINCE_CODES = ["ON", "BC", "AB", "QC", "MB", "SK", "NS", "NB", "NL", "PE", "NT", "NU", "YT"] as const;
export type ProvinceCode = (typeof PROVINCE_CODES)[number];

const HST_RATES: Partial<Record<ProvinceCode, number>> = {
  ON: 13, NS: 14, NB: 15, NL: 15, PE: 15,
};

const PROVINCE_ALIASES: Record<string, ProvinceCode> = {
  ONTARIO: "ON", "BRITISH COLUMBIA": "BC", ALBERTA: "AB", QUEBEC: "QC", QUÉBEC: "QC",
  MANITOBA: "MB", SASKATCHEWAN: "SK", "NOVA SCOTIA": "NS", "NEW BRUNSWICK": "NB",
  "NEWFOUNDLAND AND LABRADOR": "NL", NEWFOUNDLAND: "NL", "PRINCE EDWARD ISLAND": "PE", PEI: "PE",
  "NORTHWEST TERRITORIES": "NT", NUNAVUT: "NU", YUKON: "YT",
};

const FEDERAL_GST_NOTE =
  "The 5% figure is federal border GST. Provincial sales tax (PST/QST) may apply separately depending on commercial vs. non-commercial import.";

export interface ProvinceTax {
  province: ProvinceCode | null;
  tax_type: "GST" | "HST";
  gst_hst_rate_pct: number;
  note: string | null;
}

export function resolveProvince(input: string | null | undefined): ProvinceCode | null {
  if (input === undefined || input === null || String(input).trim() === "") return null;
  const raw = String(input).trim();
  const up = raw.toUpperCase().replace(/[.]/g, "").replace(/\s+/g, " ");
  if ((PROVINCE_CODES as readonly string[]).includes(up)) return up as ProvinceCode;
  if (PROVINCE_ALIASES[up]) return PROVINCE_ALIASES[up];
  throw new ToolError("INVALID_PROVINCE", '"' + raw + '" is not a Canadian province or territory. Use a two-letter code: ' + PROVINCE_CODES.join(", ") + ".",
    { valid_codes: [...PROVINCE_CODES] });
}

/** GST/HST rate for landed-cost estimates. No province → federal 5% GST. */
export function taxForProvince(province: ProvinceCode | null): ProvinceTax {
  if (!province) {
    return { province: null, tax_type: "GST", gst_hst_rate_pct: 5, note: "No province given; federal GST of 5% is applied. " + FEDERAL_GST_NOTE };
  }
  const hst = HST_RATES[province];
  if (hst !== undefined) {
    return {
      province, tax_type: "HST", gst_hst_rate_pct: hst,
      note: province === "NS"
        ? "Nova Scotia HST is 14% (effective April 1, 2025)."
        : null,
    };
  }
  return { province, tax_type: "GST", gst_hst_rate_pct: 5, note: FEDERAL_GST_NOTE };
}

export function resolveIncludeTax(province: ProvinceCode | null, include_tax: boolean | undefined): boolean {
  if (include_tax === true) return true;
  if (include_tax === false) return false;
  return province !== null;
}

export function parseSurtaxRate(input: unknown): number {
  if (input === undefined || input === null || input === "") return 0;
  const n = Number(input);
  if (!Number.isFinite(n) || n < 0 || n > 200) {
    throw new ToolError("INVALID_SURTAX", "surtax_rate_pct must be a number from 0 to 200.");
  }
  return n;
}

export interface LandedCost {
  customs_value_cad: number;
  duty_amount: number | null;
  surtax_rate_pct: number;
  surtax_amount: number;
  duty_paid_value: number | null;
  gst_hst_rate_pct: number;
  gst_hst_amount: number | null;
  total_taxes_and_duties: number | null;
  total_landed_cost: number | null;
  tax_type: "GST" | "HST" | null;
  province: ProvinceCode | null;
  include_tax: boolean;
  note: string | null;
}

export function computeLandedCost(opts: {
  customs_value_cad: number;
  duty_amount: number | null;
  surtax_rate_pct: number;
  include_tax: boolean;
  province: ProvinceCode | null;
}): LandedCost {
  const surtax_amount = round2(opts.customs_value_cad * opts.surtax_rate_pct / 100);
  const tax = opts.include_tax ? taxForProvince(opts.province) : null;
  const duty = opts.duty_amount;
  if (typeof duty !== "number") {
    return {
      customs_value_cad: opts.customs_value_cad,
      duty_amount: null,
      surtax_rate_pct: opts.surtax_rate_pct,
      surtax_amount,
      duty_paid_value: null,
      gst_hst_rate_pct: tax ? tax.gst_hst_rate_pct : 0,
      gst_hst_amount: null,
      total_taxes_and_duties: null,
      total_landed_cost: null,
      tax_type: tax ? tax.tax_type : null,
      province: opts.province,
      include_tax: opts.include_tax,
      note: "Duty could not be calculated from customs value alone, so duty-paid value, GST/HST and landed cost are not estimated. Surtax is still computed on customs value.",
    };
  }
  const duty_paid_value = round2(opts.customs_value_cad + duty + surtax_amount);
  const gst_hst_rate_pct = tax ? tax.gst_hst_rate_pct : 0;
  const gst_hst_amount = tax ? round2(duty_paid_value * gst_hst_rate_pct / 100) : 0;
  const total_taxes_and_duties = round2(duty + surtax_amount + gst_hst_amount);
  const total_landed_cost = round2(opts.customs_value_cad + total_taxes_and_duties);
  return {
    customs_value_cad: opts.customs_value_cad,
    duty_amount: duty,
    surtax_rate_pct: opts.surtax_rate_pct,
    surtax_amount,
    duty_paid_value,
    gst_hst_rate_pct,
    gst_hst_amount,
    total_taxes_and_duties,
    total_landed_cost,
    tax_type: tax ? tax.tax_type : null,
    province: opts.province,
    include_tax: opts.include_tax,
    note: tax?.note ?? null,
  };
}

export interface ParsedRate {
  kind: "free" | "ad_valorem" | "specific_or_compound" | "not_applicable" | "see_note" | "not_available" | "unparsed";
  ad_valorem_percent: number | null;
  text: string | null;
}

export function parseRate(rate: string | null | undefined): ParsedRate {
  if (rate === null || rate === undefined || rate === "") return { kind: "not_available", ad_valorem_percent: null, text: null };
  const t = rate.trim();
  if (/^free$/i.test(t)) return { kind: "free", ad_valorem_percent: 0, text: t };
  const m = t.match(/^(\d+(?:\.\d+)?)\s*%$/);
  if (m) return { kind: "ad_valorem", ad_valorem_percent: parseFloat(m[1]), text: t };
  if (/^n\/?a$/i.test(t)) return { kind: "not_applicable", ad_valorem_percent: null, text: t };
  if (/^see note/i.test(t)) return { kind: "see_note", ad_valorem_percent: null, text: t };
  if (/[¢$]|\d\s*%/.test(t)) return { kind: "specific_or_compound", ad_valorem_percent: null, text: t };
  return { kind: "unparsed", ad_valorem_percent: null, text: t };
}

export class TariffEngine {
  db: DatabaseSync;
  meta: Record<string, string> = {};
  treatments: { code: string; name: string; note: string }[] = [];
  treatmentNames: Record<string, string> = {};
  treatmentOrder: string[] = [];

  constructor(dbPath: string = defaultDbPath()) {
    if (!existsSync(dbPath)) throw new Error("Tariff index not found at " + dbPath + ". Run scripts/refresh-data.sh first.");
    this.db = new DatabaseSync(dbPath, { readOnly: true });
    for (const r of this.db.prepare("SELECT key, value FROM meta").all() as Row[]) this.meta[r.key] = r.value;
    this.treatments = (this.db.prepare("SELECT code, name, note FROM treatments ORDER BY ord").all() as Row[])
      .map((r) => ({ code: r.code, name: r.name, note: r.note ?? "" }));
    for (const t of this.treatments) this.treatmentNames[t.code] = t.name;
    this.treatmentOrder = this.treatments.map((t) => t.code);
  }

  get source() {
    return {
      edition: this.meta.source_edition,
      file: this.meta.source_file,
      url: this.meta.source_url,
      sha256: this.meta.source_sha256,
    };
  }

  close() { this.db.close(); }

  // ---------- helpers ----------
  private nodeByDigits(d: string): Row | undefined {
    return this.db.prepare("SELECT * FROM nodes WHERE digits = ?").get(d) as Row | undefined;
  }

  private nodeById(id: number): Row {
    return this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as Row;
  }

  private ratesForItem(itemId: number | null): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    if (!itemId) return out;
    const rows = this.db.prepare("SELECT treatment, rate FROM rates WHERE node_id = ?").all(itemId) as Row[];
    const map = new Map(rows.map((r) => [r.treatment, r.rate as string | null]));
    for (const c of this.treatmentOrder) if (map.has(c)) out[c] = map.get(c) ?? null;
    return out;
  }

  private unitsFor(node: Row): { code: string; name: string }[] {
    let rows: Row[];
    if (node.level === 10) rows = [{ uom: node.uom }];
    else rows = this.db.prepare("SELECT DISTINCT uom FROM nodes WHERE level = 10 AND digits LIKE ? ORDER BY uom")
      .all(node.digits + "%") as Row[];
    return rows.filter((r) => r.uom).map((r) => ({ code: r.uom, name: UOM_NAMES[r.uom] ?? r.uom }));
  }

  private classificationsUnder(digits: string, limit = 100): Row[] {
    return this.db.prepare("SELECT * FROM nodes WHERE level = 10 AND digits LIKE ? ORDER BY digits LIMIT ?")
      .all(digits + "%", limit) as Row[];
  }

  private ancestors(node: Row): Row[] {
    const out: Row[] = [];
    let p = node.parent_id;
    while (p) {
      const n = this.nodeById(p);
      out.unshift(n);
      p = n.parent_id;
    }
    return out;
  }

  private chapterInfo(ch: string) {
    const r = this.db.prepare("SELECT * FROM chapters WHERE chapter = ?").get(ch) as Row | undefined;
    return r ? { chapter: ch, title: r.title, section: r.section } : { chapter: ch, title: null, section: null };
  }

  private summary(node: Row) {
    return {
      code: node.code,
      formatted_code: formatCode(node.digits),
      level: node.kind,
      description: node.description,
      full_description: node.full_description,
    };
  }

  /** Detailed record for an 8-digit tariff item or a 10-digit classification number. */
  detail(node: Row, opts: { include_classifications?: boolean; classification_limit?: number } = {}) {
    const itemId: number | null = node.level === 8 ? node.id : node.tariff_item_id;
    const item = itemId ? this.nodeById(itemId) : null;
    const rates = this.ratesForItem(itemId);
    const anc = this.ancestors(node);
    const res: Row = {
      code: node.code,
      formatted_code: formatCode(node.digits),
      digits: node.digits,
      level: node.kind,
      chapter: this.chapterInfo(node.chapter),
      description: node.description,
      full_description: node.full_description,
      breadcrumb: node.breadcrumb.split(" > "),
      hierarchy: anc.map((a) => ({ code: a.code, level: a.kind, description: a.description })),
      tariff_item: item ? item.code : null,
      rates_inherited_from_tariff_item: node.level > 8,
      mfn_rate: rates.MFN ?? null,
      general_tariff_rate: rates.GT ?? null,
      preferential_rates: Object.fromEntries(Object.entries(rates).filter(([k]) => k !== "MFN" && k !== "GT")),
      units_of_measure: this.unitsFor(node),
      effective_dates: {
        description_effective: node.eff_date_desc,
        rates_effective: (item ?? node).eff_date_rate,
        rate_changed_on_effective_date: Boolean((item ?? node).change_rate),
      },
      source: this.meta.source_edition,
    };
    if (node.level < 10 && opts.include_classifications !== false) {
      const kids = this.classificationsUnder(node.digits, opts.classification_limit ?? 100);
      res.classification_numbers = kids.map((k) => ({
        code: k.code, description: k.description, full_description: k.full_description,
        unit_of_measure: k.uom ? { code: k.uom, name: UOM_NAMES[k.uom] ?? k.uom } : null,
      }));
    }
    const notes: string[] = [];
    if (Object.values(rates).some((v) => v === null)) {
      notes.push("A null preferential rate means CBSA publishes no rate for that treatment on this item (the treatment does not apply); it does not mean Free.");
    }
    if (Object.values(rates).some((v) => v && /^(N\/A|See note)/i.test(v))) {
      notes.push("Some rates are 'N/A' or 'See Note' in the tariff; read the tariff item text and chapter notes.");
    }
    if (node.level > 8) notes.push("Duty rates are set at the 8-digit tariff item level; this 10-digit classification number inherits them from tariff item " + (item ? item.code : "?") + ".");
    res.notes = notes;
    return res;
  }

  // ---------- lookup ----------
  lookupTariffCode(input: { code: string; limit?: number; offset?: number; include_classifications?: boolean }) {
    const d = normalizeCodeInput(input.code);
    const limit = Math.min(Math.max(input.limit ?? 25, 1), 200);
    const offset = Math.max(input.offset ?? 0, 0);
    const exact = this.nodeByDigits(d);
    const base: Row = { query: { code: input.code, normalized_digits: d }, source: this.source };

    if (d.length >= 8 && exact && exact.level >= 8 && exact.level !== 9) {
      return { ...base, match_type: "exact", result: this.detail(exact, { include_classifications: input.include_classifications }) };
    }

    if (d.length < 8 && exact) {
      const items = this.db.prepare("SELECT * FROM nodes WHERE level = 8 AND digits LIKE ? ORDER BY digits")
        .all(d + "%") as Row[];
      const page = items.slice(offset, offset + limit);
      return {
        ...base, match_type: "prefix",
        matched_heading: { ...this.summary(exact), breadcrumb: exact.breadcrumb.split(" > ") },
        total_tariff_items: items.length, offset, limit,
        tariff_items: page.map((n) => {
          const rates = this.ratesForItem(n.id);
          return {
            code: n.code, description: n.description, full_description: n.full_description,
            mfn_rate: rates.MFN ?? null, units_of_measure: this.unitsFor(n),
            classification_numbers: this.classificationsUnder(n.digits, 50).map((k) => k.code),
          };
        }),
      };
    }

    // prefix fallback (9-digit statistical groups, or a code that is not itself a row)
    const matches = this.db.prepare("SELECT * FROM nodes WHERE digits LIKE ? AND level IN (8, 10) ORDER BY digits")
      .all(d + "%") as Row[];
    if (!matches.length) {
      const near = this.db.prepare("SELECT code, full_description FROM nodes WHERE digits LIKE ? AND level = 8 ORDER BY digits LIMIT 5")
        .all(d.slice(0, Math.max(2, d.length - 2)) + "%") as Row[];
      throw new ToolError("NOT_FOUND", 'No tariff code matches "' + input.code + '".', { nearby_tariff_items: near });
    }
    const items = matches.filter((m) => m.level === 8);
    const page = matches.slice(offset, offset + limit);
    return {
      ...base, match_type: "prefix",
      ...(exact ? { matched_group: this.summary(exact) } : {}),
      total_matches: matches.length, total_tariff_items: items.length, offset, limit,
      matches: page.map((n) => {
        const itemId = n.level === 8 ? n.id : n.tariff_item_id;
        const rates = this.ratesForItem(itemId);
        return { ...this.summary(n), mfn_rate: rates.MFN ?? null, units_of_measure: this.unitsFor(n) };
      }),
    };
  }

  // ---------- search ----------
  private ftsQuery(q: string, mode: "and" | "or"): string | null {
    const tokens = (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 0);
    if (!tokens.length) return null;
    const parts = tokens.map((t) => '"' + t + '"*');
    return parts.join(mode === "and" ? " AND " : " OR ");
  }

  resolveTreatment(input: string): string {
    const k = String(input ?? "").trim().toUpperCase().replace(/[^A-Z_]/g, "");
    if (this.treatmentNames[k]) return k;
    if (TREATMENT_ALIASES[k]) return TREATMENT_ALIASES[k];
    const byName = this.treatments.find((t) => t.name.toUpperCase() === String(input).trim().toUpperCase());
    if (byName) return byName.code;
    throw new ToolError("UNKNOWN_TREATMENT", 'Unknown tariff treatment "' + input + '". Use list_agreements to see valid codes.',
      { valid_codes: this.treatmentOrder });
  }

  searchTariffs(input: {
    query: string; chapter?: string | number; duty_free_only?: boolean; agreement?: string;
    level?: "tariff_items" | "classifications" | "all"; limit?: number; offset?: number; match?: "all" | "any";
  }) {
    const q = String(input.query ?? "").trim();
    if (!q) throw new ToolError("INVALID_QUERY", "Search query is empty.");
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 100);
    const offset = Math.max(input.offset ?? 0, 0);
    const level = input.level ?? "all";
    let chapter: string | null = null;
    if (input.chapter !== undefined && input.chapter !== null && String(input.chapter) !== "") {
      const c = String(input.chapter).replace(/\D/g, "");
      if (!c || c.length > 2 || Number(c) < 1) throw new ToolError("INVALID_CHAPTER", 'Invalid chapter "' + input.chapter + '". Use 1-99.');
      chapter = c.padStart(2, "0");
    }
    const agreement = input.agreement ? this.resolveTreatment(input.agreement) : null;

    const where: string[] = [];
    const params: any[] = [];
    if (level === "tariff_items") where.push("n.level = 8");
    else if (level === "classifications") where.push("n.level = 10");
    else where.push("n.level IN (8, 10)");
    if (chapter) { where.push("n.chapter = ?"); params.push(chapter); }
    // rates live on the 8-digit tariff item; treatment codes are validated against the DB list
    const t = agreement ?? "MFN";
    if (!/^[A-Z]+$/.test(t)) throw new ToolError("UNKNOWN_TREATMENT", "Bad treatment code");
    const rateExpr = "(SELECT r.rate FROM rates r WHERE r.node_id = CASE WHEN n.level = 8 THEN n.id ELSE n.tariff_item_id END AND r.treatment = '" + t + "')";
    if (input.duty_free_only) where.push("LOWER(" + rateExpr + ") = 'free'");
    else if (agreement) where.push(rateExpr + " IS NOT NULL");

    const run = (mode: "and" | "or") => {
      const fq = this.ftsQuery(q, mode);
      if (!fq) throw new ToolError("INVALID_QUERY", "Search query has no searchable words.");
      const sql = "SELECT n.*, bm25(nodes_fts, 6.0, 1.0, 3.0, 1.0) AS score FROM nodes_fts JOIN nodes n ON n.id = nodes_fts.rowid " +
        "WHERE nodes_fts MATCH ? AND " + where.join(" AND ") + " ORDER BY score, n.digits";
      return this.db.prepare(sql).all(fq, ...params) as Row[];
    };
    let mode: "and" | "or" = input.match === "any" ? "or" : "and";
    let rows = run(mode);
    let relaxed = false;
    if (!rows.length && mode === "and" && input.match !== "all") {
      const alt = run("or");
      if (alt.length) { rows = alt; mode = "or"; relaxed = true; }
    }
    // a 10-digit "...00" classification that repeats its tariff item is dropped in favour of the item
    const itemIds = new Set<number>();
    for (const r of rows) if (r.level === 8) itemIds.add(r.id);
    let deduped = rows.filter((r) => !(r.level === 10 && r.code.endsWith(".00") && itemIds.has(r.tariff_item_id)));
    // Light re-ranking on top of BM25: prefer rows where a query word appears as a whole word in the
    // row's own description, especially at its start (e.g. "Paints" for "paint" beats "Paintings"), and 8-digit tariff items
    // over their statistical breakdowns. Stable within equal boosts.
    const qwords = (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
    const variants = (w: string) => new Set([w, w + "s", w + "es", w.endsWith("s") ? w.slice(0, -1) : w, w.endsWith("y") ? w.slice(0, -1) + "ies" : w]);
    const wordSets = qwords.map(variants);
    const boost = (n: Row) => {
      const own = new Set(((n.description ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) as string[]);
      const firstOf = (t: string) => (((t ?? "").toLowerCase().match(/[\p{L}\p{N}]+/u) ?? [""])[0]) as string;
      const first = firstOf(n.description);
      const firstFull = firstOf(n.full_description);
      let b = 0;
      for (const vs of wordSets) {
        if ([...vs].some((v) => own.has(v))) b += 1;          // whole-word hit in own description
        if (vs.has(first)) b += 3;                            // own description starts with the word
        else if (vs.has(firstFull)) b += 2;                   // heading starts with the word (e.g. "Coffee, ..." > "Not decaffeinated")
      }
      if (n.level === 8) b += 0.5;
      return b;
    };
    deduped = deduped.map((n, i) => ({ n, i, b: boost(n) }))
      .sort((x, y) => (y.b - x.b) || (x.i - y.i)).map((x) => x.n);
    const total = deduped.length;
    const page = deduped.slice(offset, offset + limit);
    return {
      query: { query: q, chapter, duty_free_only: Boolean(input.duty_free_only), agreement, level, match: mode },
      total_results: total, offset, limit,
      relaxed_to_any_word: relaxed,
      results: page.map((n) => {
        const itemId = n.level === 8 ? n.id : n.tariff_item_id;
        const rates = this.ratesForItem(itemId);
        const out: Row = {
          code: n.code, level: n.kind, description: n.description, full_description: n.full_description,
          breadcrumb: n.breadcrumb.split(" > "), tariff_item: n.level === 8 ? n.code : (itemId ? this.nodeById(itemId).code : null),
          mfn_rate: rates.MFN ?? null, units_of_measure: this.unitsFor(n),
        };
        if (agreement && agreement !== "MFN") out.agreement_rate = { treatment: agreement, rate: rates[agreement] ?? null };
        return out;
      }),
      source: this.source,
      note: "Keyword matches are suggestions only; official classification depends on the General Rules for the Interpretation of the Harmonized System, chapter notes and CBSA rulings.",
    };
  }

  // ---------- agreements / countries ----------
  findCountry(input: string): Row | null {
    const raw = String(input ?? "").trim();
    if (!raw) return null;
    const up = raw.toUpperCase().replace(/[.]/g, "").replace(/\s+/g, " ");
    const code = COUNTRY_ALIASES[up] ?? up;
    let r = this.db.prepare("SELECT * FROM countries WHERE code = ?").get(code) as Row | undefined;
    if (!r) r = this.db.prepare("SELECT * FROM countries WHERE UPPER(name) = ?").get(up) as Row | undefined;
    if (!r && up.length >= 4) {
      const c = this.db.prepare("SELECT * FROM countries WHERE UPPER(name) LIKE ? ORDER BY LENGTH(name) LIMIT 2").all(up + "%") as Row[];
      if (c.length === 1) r = c[0];
    }
    if (!r) return null;
    return { ...r, other: JSON.parse(r.other || "[]") };
  }

  countryTreatments(c: Row) {
    const eligible: string[] = [];
    if (c.mfn) eligible.push("MFN");
    if (c.gpt) eligible.push("GPT");
    if (c.ldct) eligible.push("LDCT");
    for (const t of c.other) eligible.push(t);
    return { default_treatment: c.mfn ? "MFN" : "GT", eligible };
  }

  listAgreements(input: { country?: string } = {}) {
    const counts: Record<string, { rated: number; free: number }> = {};
    for (const r of this.db.prepare("SELECT treatment, COUNT(rate) AS rated, SUM(CASE WHEN LOWER(rate)='free' THEN 1 ELSE 0 END) AS free FROM rates GROUP BY treatment").all() as Row[]) {
      counts[r.treatment] = { rated: r.rated, free: r.free ?? 0 };
    }
    const countryRows = this.db.prepare("SELECT * FROM countries").all() as Row[];
    const beneficiaries: Record<string, number> = {};
    const examples: Record<string, string[]> = {};
    for (const c of countryRows) {
      const el = this.countryTreatments({ ...c, other: JSON.parse(c.other || "[]") }).eligible;
      const add = (t: string) => {
        beneficiaries[t] = (beneficiaries[t] ?? 0) + 1;
        (examples[t] ??= []);
        if (examples[t].length < 6) examples[t].push(c.name);
      };
      if (!c.mfn) add("GT");
      for (const t of el) add(t);
    }
    const out: Row = {
      treatments: this.treatments.map((t) => ({
        code: t.code, name: t.name, ...(t.note ? { note: t.note } : {}),
        tariff_items_with_rate: counts[t.code]?.rated ?? 0,
        tariff_items_free: counts[t.code]?.free ?? 0,
        beneficiary_countries_or_territories: beneficiaries[t.code] ?? 0,
        example_countries: examples[t.code] ?? [],
      })),
      aliases: { CUSMA: "UST (United States) / MXT (Mexico)", USMCA: "UST / MXT", CETA: "CEUT", CPTPP: "CPTPT", CUKTCA: "UKT" },
      source: this.source,
      countries_source: this.meta.countries_source_url,
      note: "Preferential rates apply only to goods that qualify as originating under the relevant agreement's rules of origin and have acceptable proof of origin.",
    };
    if (input.country) {
      const c = this.findCountry(input.country);
      if (!c) throw new ToolError("UNKNOWN_COUNTRY", 'Country "' + input.country + "\" not found in CBSA's list of countries. Use an English country name or ISO 2-letter code.");
      const ct = this.countryTreatments(c);
      out.country = {
        name: c.name, code: c.code, default_treatment: ct.default_treatment,
        eligible_treatments: ct.eligible.map((t) => ({ code: t, name: this.treatmentNames[t] ?? t })),
      };
    }
    return out;
  }

  // ---------- estimate ----------
  private resolveItemForEstimate(code: string): { node: Row; item: Row } {
    const d = normalizeCodeInput(code);
    if (d.length < 8) {
      const all = this.db.prepare("SELECT * FROM nodes WHERE level = 8 AND digits LIKE ? ORDER BY digits").all(d + "%") as Row[];
      if (all.length === 1) return { node: all[0], item: all[0] };
      const items = this.db.prepare("SELECT code, full_description, description FROM nodes WHERE level = 8 AND digits LIKE ? ORDER BY digits LIMIT 30").all(d + "%") as Row[];
      throw new ToolError("AMBIGUOUS_CODE", '"' + code + '" is a ' + d.length + "-digit prefix covering " + (items.length >= 30 ? "30+" : items.length) + (items.length === 1 ? " tariff item" : " tariff items") + ". Give an 8-digit tariff item or 10-digit classification number.",
        { candidate_tariff_items: items.map((i) => ({ code: i.code, description: i.description, full_description: i.full_description })) });
    }
    const node = this.nodeByDigits(d);
    if (node && node.level === 8) return { node, item: node };
    if (node && node.level === 10 && node.tariff_item_id) return { node, item: this.nodeById(node.tariff_item_id) };
    if (d.length === 10) {
      const parent = this.nodeByDigits(d.slice(0, 8));
      if (parent && parent.level === 8) {
        throw new ToolError("NOT_FOUND", "Classification number " + formatCode(d) + " does not exist. Its tariff item " + parent.code + " does; use lookup_tariff_code to see valid classification numbers.",
          { tariff_item: parent.code, classification_numbers: this.classificationsUnder(parent.digits, 50).map((k) => k.code) });
      }
    }
    if (node && node.level === 9) {
      const kids = this.classificationsUnder(d, 30);
      throw new ToolError("AMBIGUOUS_CODE", formatCode(d) + " is a statistical grouping, not a classification number. Pick one of its classification numbers.",
        { candidate_classification_numbers: kids.map((k) => ({ code: k.code, description: k.description })) });
    }
    throw new ToolError("NOT_FOUND", 'No tariff item or classification number matches "' + code + '".');
  }

  private rateOutcome(treatment: string, rates: Record<string, string | null>, value: number) {
    const raw = rates[treatment] ?? null;
    const p = parseRate(raw);
    const o: Row = { treatment, treatment_name: this.treatmentNames[treatment] ?? treatment, rate: raw, rate_type: p.kind };
    if (p.kind === "free" || p.kind === "ad_valorem") {
      o.ad_valorem_percent = p.ad_valorem_percent;
      o.estimated_duty_cad = round2(value * (p.ad_valorem_percent ?? 0) / 100);
    } else {
      o.estimated_duty_cad = null;
      if (p.kind === "specific_or_compound") o.reason = 'Rate "' + raw + '" is a specific or compound rate (depends on quantity/weight/units), so duty is not calculated from customs value alone.';
      else if (p.kind === "not_applicable") o.reason = 'CBSA marks this rate "N/A" (e.g. prohibited goods or conditional tariff items); no duty can be estimated.';
      else if (p.kind === "see_note") o.reason = 'CBSA says "' + raw + '" for this treatment; the rate depends on the note in the tariff item text.';
      else if (p.kind === "not_available") o.reason = "CBSA publishes no " + treatment + " rate for this tariff item, so this treatment does not apply to it. Use MFN (or another applicable treatment).";
      else o.reason = 'Rate "' + raw + '" could not be interpreted automatically.';
    }
    return o;
  }

  estimateDuty(input: {
    code: string; customs_value_cad: number; origin_country?: string; treatment?: string; compare_all?: boolean;
    province?: string; include_tax?: boolean; surtax_rate_pct?: number;
  }) {
    const value = Number(input.customs_value_cad);
    if (!Number.isFinite(value) || value < 0) throw new ToolError("INVALID_VALUE", "customs_value_cad must be a non-negative number.");
    const province = resolveProvince(input.province);
    const includeTax = resolveIncludeTax(province, input.include_tax);
    const surtaxRate = parseSurtaxRate(input.surtax_rate_pct);
    const { node, item } = this.resolveItemForEstimate(input.code);
    const rates = this.ratesForItem(item.id);
    const warnings: string[] = [];
    let country: Row | null = null;
    let ct: { default_treatment: string; eligible: string[] } | null = null;
    if (input.origin_country) {
      country = this.findCountry(input.origin_country);
      if (!country) throw new ToolError("UNKNOWN_COUNTRY", 'Country "' + input.origin_country + "\" not found in CBSA's list of countries. Use an English country name or ISO 2-letter code.");
      ct = this.countryTreatments(country);
    }
    let treatment: string;
    let basis: string;
    if (input.treatment) {
      treatment = this.resolveTreatment(input.treatment);
      basis = "treatment given by caller";
      if (ct && country) {
        const allowed = treatment === "GT" ? !country.mfn : ct.eligible.includes(treatment);
        if (!allowed) warnings.push(country.name + " is not listed by CBSA as eligible for " + treatment + " (" + (this.treatmentNames[treatment] ?? treatment) + "). Eligible: " + (ct.eligible.join(", ") || "none (General Tariff)") + ".");
      }
    } else if (ct) {
      treatment = ct.default_treatment;
      basis = "default treatment for " + country!.name + " (" + treatment + "); preferential treatments apply only if the goods qualify as originating";
    } else {
      treatment = "MFN";
      basis = "no origin or treatment given; MFN assumed";
    }
    const applied = this.rateOutcome(treatment, rates, value);
    const res: Row = {
      input: {
        code: input.code, customs_value_cad: value, origin_country: input.origin_country ?? null, treatment: input.treatment ?? null,
        ...(province || includeTax || surtaxRate ? { province, include_tax: includeTax, surtax_rate_pct: surtaxRate } : {}),
      },
      matched: {
        code: node.code, level: node.kind, tariff_item: item.code, full_description: node.full_description,
        units_of_measure: this.unitsFor(node),
      },
      treatment_applied: { ...applied, basis },
      mfn: this.rateOutcome("MFN", rates, value),
    };
    if (country && ct) {
      res.origin = {
        country: country.name, country_code: country.code, default_treatment: ct.default_treatment,
        eligible_treatments: ct.eligible.map((t) => ({ code: t, name: this.treatmentNames[t] ?? t })),
      };
      const prefs = ct.eligible.filter((t) => t !== "MFN");
      res.preferential_options = prefs.map((t) => ({
        ...this.rateOutcome(t, rates, value),
        condition: "Only if the goods qualify as originating under this agreement and proof of origin is available.",
      }));
      const numeric = [applied, ...res.preferential_options].filter((o: Row) => typeof o.estimated_duty_cad === "number");
      if (numeric.length) {
        const best = numeric.reduce((a: Row, b: Row) => (b.estimated_duty_cad < a.estimated_duty_cad ? b : a));
        res.lowest_possible = { treatment: best.treatment, rate: best.rate, estimated_duty_cad: best.estimated_duty_cad };
      }
    } else if (input.compare_all) {
      res.all_treatments = this.treatmentOrder.map((t) => this.rateOutcome(t, rates, value));
    }
    if (warnings.length) res.warnings = warnings;
    const dutyAmount = typeof applied.estimated_duty_cad === "number" ? applied.estimated_duty_cad : null;
    if (includeTax || surtaxRate > 0) {
      const landed = computeLandedCost({
        customs_value_cad: value, duty_amount: dutyAmount, surtax_rate_pct: surtaxRate,
        include_tax: includeTax, province,
      });
      res.landed_cost = landed;
      res.surtax_amount = landed.surtax_amount;
      res.duty_paid_value = landed.duty_paid_value;
      res.gst_hst_rate_pct = landed.gst_hst_rate_pct;
      res.gst_hst_amount = landed.gst_hst_amount;
      res.total_taxes_and_duties = landed.total_taxes_and_duties;
      res.total_landed_cost = landed.total_landed_cost;
      res.tax_type = landed.tax_type;
      res.province = landed.province;
      if (landed.note) res.tax_note = landed.note;
      const bits = ["Estimate from the " + this.meta.source_edition + "."];
      if (surtaxRate > 0) bits.push("Surtax of " + surtaxRate + "% is applied on customs value as supplied by the caller (not looked up from the tariff).");
      if (includeTax) bits.push("GST/HST is estimated on the duty-paid value (customs value + duty + surtax).");
      else bits.push("GST/HST is not included.");
      bits.push("Excludes excise duties and taxes, anti-dumping/countervailing duties, and tariff-rate quota (within/over access) rules. Not a CBSA ruling.");
      res.disclaimer = bits.join(" ");
    } else {
      res.disclaimer = "Estimate of customs duty only, from the " + this.meta.source_edition + ". Excludes GST/HST, excise duties and taxes, surtaxes, anti-dumping/countervailing duties, and tariff-rate quota (within/over access) rules. Not a CBSA ruling.";
    }
    res.source = this.source;
    return res;
  }

  // ---------- batch / manifest estimate ----------
  batchEstimateDuty(input: {
    items: any[];
    default_origin_country?: string;
    province?: string;
    include_tax?: boolean;
    currency?: string;
    treatment?: string;
  }) {
    const items = input.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
      throw new ToolError("INVALID_BATCH", "items must be an array of 1 to 100 line items.");
    }
    const currencyRaw = input.currency === undefined || input.currency === null || String(input.currency).trim() === ""
      ? "CAD" : String(input.currency).trim().toUpperCase();
    if (currencyRaw !== "CAD" && currencyRaw !== "C$" && currencyRaw !== "CAN") {
      throw new ToolError("INVALID_CURRENCY", 'currency must be CAD. This tool estimates duty in Canadian dollars only.');
    }
    const province = resolveProvince(input.province);
    const includeTax = resolveIncludeTax(province, input.include_tax);

    const results: Row[] = [];
    let succeeded = 0;
    let failed = 0;
    let missingDuty = 0;
    let totalCustoms = 0;
    let totalDuty = 0;
    let totalSurtax = 0;
    let totalGst = 0;
    let dutyComplete = true;

    for (let i = 0; i < items.length; i++) {
      const raw = items[i] ?? {};
      const code = raw.tariff_code ?? raw.code;
      const valueRaw = raw.customs_value ?? raw.customs_value_cad;
      try {
        if (code === undefined || code === null || String(code).trim() === "") {
          throw new ToolError("INVALID_CODE", "Each item needs a tariff_code.");
        }
        const value = Number(valueRaw);
        if (!Number.isFinite(value) || value < 0) {
          throw new ToolError("INVALID_VALUE", "customs_value must be a non-negative number.");
        }
        const est = this.estimateDuty({
          code: String(code),
          customs_value_cad: value,
          origin_country: raw.origin_country ?? input.default_origin_country,
          treatment: raw.treatment ?? input.treatment,
          province: input.province,
          include_tax: input.include_tax,
          surtax_rate_pct: raw.surtax_rate_pct,
        });
        const duty = est.treatment_applied?.estimated_duty_cad;
        const landed = est.landed_cost as LandedCost | undefined;
        const surtax = landed ? landed.surtax_amount : round2(value * parseSurtaxRate(raw.surtax_rate_pct) / 100);
        succeeded++;
        totalCustoms = round2(totalCustoms + value);
        totalSurtax = round2(totalSurtax + surtax);
        if (typeof duty === "number") {
          totalDuty = round2(totalDuty + duty);
          const gst = landed && typeof landed.gst_hst_amount === "number" ? landed.gst_hst_amount : 0;
          totalGst = round2(totalGst + gst);
        } else {
          missingDuty++;
          dutyComplete = false;
        }
        results.push({
          ok: true, index: i,
          description: raw.description ?? null,
          quantity: raw.quantity ?? null,
          ...est,
        });
      } catch (e: any) {
        failed++;
        const err = e instanceof ToolError
          ? { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) }
          : { code: "INTERNAL_ERROR", message: String(e?.message ?? e) };
        results.push({ ok: false, index: i, input: raw, error: err });
      }
    }

    const totalTaxes = dutyComplete ? round2(totalDuty + totalSurtax + totalGst) : null;
    const totalLanded = dutyComplete ? round2(totalCustoms + (totalTaxes ?? 0)) : null;
    return {
      input: {
        item_count: items.length,
        default_origin_country: input.default_origin_country ?? null,
        province,
        include_tax: includeTax,
        currency: "CAD",
      },
      items: results,
      summary: {
        item_count: items.length,
        succeeded_count: succeeded,
        failed_count: failed,
        total_customs_value: totalCustoms,
        total_duty: dutyComplete ? totalDuty : null,
        total_surtax: totalSurtax,
        total_gst_hst: dutyComplete ? totalGst : null,
        total_taxes_and_duties: totalTaxes,
        total_landed_cost: totalLanded,
        ...(missingDuty ? { items_missing_duty_estimate: missingDuty } : {}),
      },
      disclaimer: "Manifest estimate from the " + this.meta.source_edition + ". Invalid codes fail per line and do not fail the batch. Not a CBSA ruling.",
      source: this.source,
    };
  }
}
