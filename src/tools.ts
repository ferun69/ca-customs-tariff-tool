/**
 * Shared tool definitions (names, descriptions, zod input schemas, dispatch) used by both
 * the MCP server and the Apify Actor, so both expose identical behaviour.
 */
import { z } from "zod";
import { TariffEngine, ToolError } from "./engine.js";

export const TOOL_NAMES = ["lookup_tariff_code", "search_tariffs", "estimate_duty", "list_agreements"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const lookupSchema = {
  code: z.string().min(1).describe("Canadian HS / tariff code, 2-10 digits, dots optional. Examples: '3208.90.90.20', '3208909020', '3208.90' (6-digit prefix), '32.08' or '3208' (heading)."),
  limit: z.number().int().min(1).max(200).optional().describe("For prefix lookups: max tariff items to return (default 25)."),
  offset: z.number().int().min(0).optional().describe("For prefix lookups: pagination offset."),
  include_classifications: z.boolean().optional().describe("For an 8-digit tariff item: include its 10-digit classification numbers (default true)."),
};

export const searchSchema = {
  query: z.string().min(1).describe("Keywords describing the goods, e.g. 'paint', 'roasted coffee', 'bicycle', 'stainless steel sink'."),
  chapter: z.union([z.string(), z.number()]).optional().describe("Restrict to one HS chapter, 1-99 (e.g. 32 for paints)."),
  duty_free_only: z.boolean().optional().describe("Only results whose MFN rate is Free (or, if 'agreement' is set, whose rate under that treatment is Free)."),
  agreement: z.string().optional().describe("Tariff treatment code such as UST (CUSMA-US), MXT, CEUT (CETA), CPTPT, UKT, GPT. Without duty_free_only: only items where that treatment has a published rate. Aliases like CUSMA, CETA, CPTPP are accepted."),
  level: z.enum(["tariff_items", "classifications", "all"]).optional().describe("Search 8-digit tariff items, 10-digit classification numbers, or both (default 'all')."),
  limit: z.number().int().min(1).max(100).optional().describe("Max results (default 10)."),
  offset: z.number().int().min(0).optional().describe("Pagination offset."),
  match: z.enum(["all", "any"]).optional().describe("'all' = every word must match (default; falls back to 'any' if nothing matches), 'any' = any word."),
};

export const estimateSchema = {
  code: z.string().min(1).describe("8-digit tariff item or 10-digit classification number (dots optional), e.g. '3208.90.90' or '3208909020'."),
  customs_value_cad: z.number().min(0).describe("Value for duty in Canadian dollars."),
  origin_country: z.string().optional().describe("Country of origin: English name or ISO 2-letter code (e.g. 'China', 'CN', 'USA', 'US'). Used to find the default treatment and eligible preferential treatments."),
  treatment: z.string().optional().describe("Tariff treatment to apply, e.g. 'MFN', 'UST', 'CUSMA', 'CEUT', 'CPTPT', 'UKT', 'GPT'. If omitted, the default for the origin country is used (MFN, or GT if the country lacks MFN)."),
  compare_all: z.boolean().optional().describe("If no origin country is given, also return the duty under every treatment."),
};

export const agreementsSchema = {
  country: z.string().optional().describe("Optional country (English name or ISO code) to also list which tariff treatments that country is eligible for."),
};

export const TOOL_DEFS: Record<ToolName, { title: string; description: string; schema: Record<string, z.ZodTypeAny> }> = {
  lookup_tariff_code: {
    title: "Look up a Canadian tariff code",
    description: "Look up a Canadian customs tariff (HS) code from the official CBSA 2027 Customs Tariff. Accepts 4/6/8/10-digit codes with or without dots. Exact 8-digit tariff items and 10-digit classification numbers return the full hierarchical description (so 'Other' rows carry their parent headings), unit of measure, MFN rate, General Tariff and all preferential rates (UST/CUSMA, CEUT, CPTPT, UKT, GPT, ...). 4- and 6-digit prefixes return the tariff items under them.",
    schema: lookupSchema,
  },
  search_tariffs: {
    title: "Search Canadian tariff items by keyword",
    description: "Full-text keyword search across Canadian Customs Tariff descriptions and their parent headings (e.g. 'paint', 'coffee', 'bicycle', 'steel'). Optional filters: chapter, duty_free_only, agreement (tariff treatment). Returns ranked tariff items / classification numbers with full descriptions, MFN rate and units.",
    schema: searchSchema,
  },
  estimate_duty: {
    title: "Estimate Canadian customs duty",
    description: "Estimate Canadian customs duty for a tariff item or classification number, a customs value in CAD, and an origin country and/or tariff treatment. Percentage (ad valorem) and Free rates are calculated; specific or compound rates (e.g. '¢/kg', '$/tonne', '5% but not less than 4.74¢/kg') are reported as-is and not guessed. With an origin country, also lists preferential options that country is eligible for. Excludes GST/HST, surtaxes and SIMA duties.",
    schema: estimateSchema,
  },
  list_agreements: {
    title: "List Canadian tariff treatments / trade agreements",
    description: "List the tariff treatments in Canada's Customs Tariff (MFN, GT, UST/MXT for CUSMA, CEUT for CETA, CPTPT, UKT, CPUKT, GPT, LDCT, ...) with plain-English names. Optionally pass a country to see which treatments it is eligible for.",
    schema: agreementsSchema,
  },
};

export interface DispatchResult { ok: boolean; data?: any; error?: { code: string; message: string; details?: unknown } }

export function dispatch(engine: TariffEngine, tool: string, args: any): DispatchResult {
  try {
    switch (tool) {
      case "lookup_tariff_code": return { ok: true, data: engine.lookupTariffCode(args) };
      case "search_tariffs": return { ok: true, data: engine.searchTariffs(args) };
      case "estimate_duty": return { ok: true, data: engine.estimateDuty(args) };
      case "list_agreements": return { ok: true, data: engine.listAgreements(args ?? {}) };
      default: return { ok: false, error: { code: "UNKNOWN_TOOL", message: "Unknown tool '" + tool + "'. Valid: " + TOOL_NAMES.join(", ") } };
    }
  } catch (e: any) {
    if (e instanceof ToolError) return { ok: false, error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } };
    return { ok: false, error: { code: "INTERNAL_ERROR", message: String(e?.message ?? e) } };
  }
}

/** Validate args against the zod schema of a tool (MCP SDK validates itself; the Actor uses this). */
export function validateArgs(tool: ToolName, args: any): { ok: true; data: any } | { ok: false; message: string } {
  const parsed = z.object(TOOL_DEFS[tool].schema).passthrough().safeParse(args ?? {});
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, message: parsed.error.issues.map((i) => (i.path.join(".") || "input") + ": " + i.message).join("; ") };
}
