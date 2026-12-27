/**
 * Shared tool definitions (names, descriptions, zod input schemas, dispatch) used by
 * the MCP server, Apify Actor, and CLI so all three expose identical behaviour.
 */
import { z } from "zod";
import { RecallEngine, ToolError } from "./engine.js";

export const TOOL_NAMES = [
  "search_recalls",
  "get_recall",
  "recent_recalls",
  "check_product_recall",
  "recall_stats",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const agencyField = z.string().optional().describe("Agency or department filter. Examples: CFIA, Transport Canada, TC, Medical devices, Consumer product safety, Drugs, Health Canada, Cannabis.");
const categoryField = z.string().optional().describe("Category filter, case-insensitive substring. Examples: Food, Dairy, Car, Toys and games, Medical devices.");
const includeArchivedField = z.boolean().optional().describe("Include archived recalls (default true).");

export const searchSchema = {
  query: z.string().optional().describe("Keyword, brand, product name, or recall number (NID). Optional when filters are provided."),
  agency: agencyField,
  department: agencyField,
  category: categoryField,
  recall_class: z.string().optional().describe("Recall class or type if present in the data, e.g. Class 1, Class 2, Type I, Type II."),
  date_from: z.string().optional().describe("Inclusive start date, YYYY-MM-DD, matched against Last updated."),
  date_to: z.string().optional().describe("Inclusive end date, YYYY-MM-DD, matched against Last updated."),
  include_archived: includeArchivedField,
  limit: z.number().int().min(1).max(100).optional().describe("Max results (default 20, max 100)."),
  offset: z.number().int().min(0).optional().describe("Pagination offset."),
};

export const getSchema = {
  id: z.string().min(1).describe("Recall ID (NID) from the official open data, e.g. '83051'."),
};

export const recentSchema = {
  days: z.number().int().min(1).max(365).optional().describe("Look back this many days (default 30, max 365)."),
  agency: agencyField,
  department: agencyField,
  category: categoryField,
  include_archived: includeArchivedField,
  limit: z.number().int().min(1).max(100).optional().describe("Max results (default 20, max 100)."),
  offset: z.number().int().min(0).optional().describe("Pagination offset."),
};

export const checkSchema = {
  products: z.array(z.string()).min(1).max(50).describe("1-50 product names, brands, or model identifiers to check."),
  include_archived: includeArchivedField,
  limit: z.number().int().min(1).max(100).optional().describe("Max matching recalls to return per product (default 5, capped at 10)."),
};

export const statsSchema = {};

export const TOOL_DEFS: Record<ToolName, { title: string; description: string; schema: Record<string, z.ZodTypeAny> }> = {
  search_recalls: {
    title: "Search Canadian recalls and safety alerts",
    description: "Full-text search of official Government of Canada recalls and safety alerts (Health Canada, CFIA, Transport Canada, and related programs). Search by keyword, brand, product, or recall number, with optional filters for agency/department, category, recall class, date range, and archived status.",
    schema: searchSchema,
  },
  get_recall: {
    title: "Get a single Canadian recall",
    description: "Return full details for one recall ID (NID): title, issue, what to do, product, dates, agency, category, archived status, and the official recalls-rappels.canada.ca URL.",
    schema: getSchema,
  },
  recent_recalls: {
    title: "List recent Canadian recalls",
    description: "List recalls published or updated within the last N days (default 30, max 365), optionally filtered by agency or category, ordered newest first. Useful for monitoring.",
    schema: recentSchema,
  },
  check_product_recall: {
    title: "Batch-check products against Canadian recalls",
    description: "Check 1-50 product names, brands, or model identifiers in one call. Returns per-item matches with a relevance/confidence score, top matching recall summaries, and official URLs.",
    schema: checkSchema,
  },
  recall_stats: {
    title: "Canadian recall dataset statistics",
    description: "Summary counts by agency/department, category, recall class, active vs archived, recalls updated in the last 30 days, and the dataset last-updated date.",
    schema: statsSchema,
  },
};

export interface DispatchResult { ok: boolean; data?: any; error?: { code: string; message: string; details?: unknown } }

export function dispatch(engine: RecallEngine, tool: string, args: any): DispatchResult {
  try {
    switch (tool) {
      case "search_recalls": return { ok: true, data: engine.searchRecalls(args ?? {}) };
      case "get_recall": return { ok: true, data: engine.getRecall(args ?? {}) };
      case "recent_recalls": return { ok: true, data: engine.recentRecalls(args ?? {}) };
      case "check_product_recall": return { ok: true, data: engine.checkProductRecall(args ?? {}) };
      case "recall_stats": return { ok: true, data: engine.recallStats() };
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
