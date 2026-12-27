/**
 * Shared tool definitions used by the MCP server, Apify Actor, and CLI.
 */
import { z } from "zod";
import { HtsEngine, ToolError } from "./engine.js";

export const TOOL_NAMES = [
  "lookup_hts_code",
  "search_hts",
  "estimate_us_duty",
  "batch_estimate_us_duty",
  "list_us_trade_programs",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const lookupSchema = {
  code: z.string().min(1).describe("US HTS code, 4/6/8/10 digits, dots optional. Examples: '0101.30.00.00', '0101300000', '0101.30', '8712'."),
  limit: z.number().int().min(1).max(200).optional().describe("For prefix lookups: max child lines to return (default 50)."),
  offset: z.number().int().min(0).optional().describe("For prefix lookups: pagination offset."),
};

export const searchSchema = {
  query: z.string().min(1).describe("Keywords describing the goods, e.g. 'bicycle', 'roasted coffee', 'live horses'."),
  chapter: z.union([z.string(), z.number()]).optional().describe("Restrict to one HTS chapter, 1-99."),
  only_10_digit: z.boolean().optional().describe("If true, return only 10-digit statistical reporting numbers."),
  limit: z.number().int().min(1).max(100).optional().describe("Max results (default 10)."),
  offset: z.number().int().min(0).optional().describe("Pagination offset."),
};

export const estimateSchema = {
  hts_code: z.string().min(1).describe("8- or 10-digit US HTS code (dots optional). A unique 4- or 6-digit prefix is accepted."),
  customs_value_usd: z.number().min(0).describe("Customs value in US dollars."),
  origin_country: z.string().optional().describe("Country of origin: English name or ISO-2 code (e.g. 'Mexico', 'MX', 'KR'). Used to apply FTA special rates or Column 2."),
  quantity: z.number().optional().describe("Quantity for specific rates expressed per each, head, dozen, liter, etc."),
  weight_kg: z.number().optional().describe("Net weight in kilograms for specific rates expressed per kg."),
  include_mpf: z.boolean().optional().describe("Include Merchandise Processing Fee (0.3464% with FY2027 min $34.58 / max $670.86). USMCA S/S+ claims are MPF-exempt."),
  include_hmf: z.boolean().optional().describe("Include Harbor Maintenance Fee (0.125% of customs value) for ocean shipments."),
  additional_tariff_pct: z.number().min(0).max(500).optional().describe("Optional user-supplied additional duty percent for Section 301/232/IEEPA/Chapter 99, applied to customs value."),
};

export const batchItemSchema = z.object({
  hts_code: z.string().min(1).describe("8- or 10-digit US HTS code (dots optional)."),
  customs_value_usd: z.number().min(0).describe("Customs value in US dollars."),
  origin_country: z.string().optional().describe("Origin for this line; falls back to default_origin_country."),
  quantity: z.number().optional(),
  weight_kg: z.number().optional(),
  additional_tariff_pct: z.number().min(0).max(500).optional(),
  description: z.string().optional().describe("Optional caller description, echoed on the line result."),
});

export const batchEstimateSchema = {
  items: z.array(batchItemSchema).min(1).max(100).describe("Manifest lines to estimate (1-100). Invalid codes fail per line without failing the batch."),
  default_origin_country: z.string().optional().describe("Origin used when a line omits origin_country."),
  include_mpf: z.boolean().optional(),
  include_hmf: z.boolean().optional(),
  additional_tariff_pct: z.number().min(0).max(500).optional(),
};

export const programsSchema = {
  country: z.string().optional().describe("Optional country (English name or ISO-2) to list eligible SPI programs and Column 1 vs Column 2."),
};

export const TOOL_DEFS: Record<ToolName, { title: string; description: string; schema: Record<string, z.ZodTypeAny> }> = {
  lookup_hts_code: {
    title: "Look up a US HTS code",
    description: "Look up a US Harmonized Tariff Schedule code from the official USITC HTS. Accepts 4, 6, 8, or 10 digits with or without dots. Returns the full hierarchical description, Column 1 General (MFN) rate, Special program rates parsed by SPI (S/S+ USMCA, AU, KR, and others), Column 2 rate, units of quantity, footnotes, and child lines when a parent heading is queried.",
    schema: lookupSchema,
  },
  search_hts: {
    title: "Search US HTS descriptions by keyword",
    description: "Full-text keyword search across hierarchical HTS descriptions and codes. Optional chapter filter, only_10_digit toggle, and limit/offset pagination.",
    schema: searchSchema,
  },
  estimate_us_duty: {
    title: "Estimate US import duty and landed cost",
    description: "Estimate US import duty for an HTS code and customs value in USD. Optional origin country maps to FTA eligibility (USMCA, KORUS, Australia, etc.) or Column 2 (CU/KP/RU/BY). Specific and compound rates use quantity and/or weight_kg. Optional MPF, HMF, and a user-supplied additional tariff percent. Always includes a Chapter 99 / Section 301 / 232 / AD/CVD disclaimer.",
    schema: estimateSchema,
  },
  batch_estimate_us_duty: {
    title: "Estimate US duty for a batch / manifest",
    description: "Estimate duties for 1-100 manifest items. Invalid codes fail per line without failing the batch. Returns per-line results and aggregate totals for customs value, base duty, additional tariff, MPF/HMF, and estimated landed cost.",
    schema: batchEstimateSchema,
  },
  list_us_trade_programs: {
    title: "List US HTS Special Program Indicators",
    description: "List US HTS Special Program Indicator (SPI) codes such as S, S+, KR, AU, IL, P, their program names, and eligible countries. Optionally pass a country to see eligibility and Column 2 status.",
    schema: programsSchema,
  },
};

export interface DispatchResult { ok: boolean; data?: any; error?: { code: string; message: string; details?: unknown } }

export function dispatch(engine: HtsEngine, tool: string, args: any): DispatchResult {
  try {
    switch (tool) {
      case "lookup_hts_code": return { ok: true, data: engine.lookupHtsCode(args) };
      case "search_hts": return { ok: true, data: engine.searchHts(args) };
      case "estimate_us_duty": return { ok: true, data: engine.estimateUsDuty(args) };
      case "batch_estimate_us_duty": return { ok: true, data: engine.batchEstimateUsDuty(args) };
      case "list_us_trade_programs": return { ok: true, data: engine.listUsTradePrograms(args ?? {}) };
      default: return { ok: false, error: { code: "UNKNOWN_TOOL", message: "Unknown tool '" + tool + "'. Valid: " + TOOL_NAMES.join(", ") } };
    }
  } catch (e: any) {
    if (e instanceof ToolError) return { ok: false, error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } };
    return { ok: false, error: { code: "INTERNAL_ERROR", message: String(e?.message ?? e) } };
  }
}

export function validateArgs(tool: ToolName, args: any): { ok: true; data: any } | { ok: false; message: string } {
  const parsed = z.object(TOOL_DEFS[tool].schema).passthrough().safeParse(args ?? {});
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, message: parsed.error.issues.map((i) => (i.path.join(".") || "input") + ": " + i.message).join("; ") };
}
