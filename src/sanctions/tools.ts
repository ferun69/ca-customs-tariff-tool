/**
 * Shared tool definitions used by the MCP server, Apify Actor, and CLI.
 */
import { z } from "zod";
import { SanctionsEngine, ToolError } from "./engine.js";

export const TOOL_NAMES = [
  "screen_entity",
  "batch_screen_entities",
  "get_sanction_entry",
  "list_sanctions_regimes",
  "sanctions_stats",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const entityTypeField = z
  .enum(["individual", "entity", "vessel", "all"])
  .optional()
  .describe("Restrict to individuals, organizations/vessels, vessels only, or all (default all).");
const countryField = z
  .string()
  .optional()
  .describe("Optional country or regime filter, e.g. 'Russia', 'Iran', 'Belarus', 'Listed Terrorist Entities'.");
const thresholdField = z
  .number()
  .min(0)
  .max(1)
  .optional()
  .describe("Minimum match score from 0 to 1 (default 0.78). Higher values are stricter.");
const limitField = z.number().int().min(1).max(100).optional().describe("Maximum ranked matches to return.");

export const screenSchema = {
  name: z.string().min(1).describe("Person, company, organization, or vessel name to screen."),
  threshold: thresholdField,
  entity_type: entityTypeField,
  country: countryField,
  regime: countryField,
  limit: limitField.describe("Maximum ranked matches to return (default 10)."),
};

export const batchSchema = {
  names: z.array(z.string()).min(1).max(100).describe("1-100 names to screen in one call."),
  threshold: thresholdField,
  entity_type: entityTypeField,
  country: countryField,
  regime: countryField,
  limit: limitField.describe("Maximum top hits to return per name (default 5)."),
};

export const entrySchema = {
  entry_id: z.string().min(1).describe("Stable entry_id returned by screen_entity, e.g. 'sema-russia-1-part-1-503' or 'psc-6'."),
};

export const emptySchema = {};

export const TOOL_DEFS: Record<ToolName, { title: string; description: string; schema: Record<string, z.ZodTypeAny> }> = {
  screen_entity: {
    title: "Screen a name against Canadian sanctions lists",
    description:
      "Screen a person, company, organization, or vessel against Global Affairs Canada's consolidated SEMA/JVCFOA sanctions list and Public Safety Canada's listed terrorist entities. Matches primary names and aliases using exact, normalized, token-overlap, and fuzzy (Jaro-Winkler / Levenshtein) scoring. Returns ranked hits with match_score, matched_name, matched_on, list_source, regime/country, item_number, date_listed, and entry_id.",
    schema: screenSchema,
  },
  batch_screen_entities: {
    title: "Batch-screen 1-100 names",
    description:
      "Screen 1-100 names in one call for KYC, vendor, or counterparty checks. Each name returns status clear, potential_match, or exact_match, plus top hits. Includes aggregate summary counts.",
    schema: batchSchema,
  },
  get_sanction_entry: {
    title: "Get a full official sanctions record",
    description:
      "Retrieve the full official record for an entry_id: all names and aliases, date of birth or ship details, regime/country, schedule/item, listing date, source list, remarks, and official reference URL.",
    schema: entrySchema,
  },
  list_sanctions_regimes: {
    title: "List Canadian sanctions regimes and source lists",
    description:
      "List Canadian sanctions regimes/countries and source lists with active entry counts for individuals, entities, and vessels.",
    schema: emptySchema,
  },
  sanctions_stats: {
    title: "Sanctions dataset statistics",
    description:
      "Return total entries by source list (SEMA vs Public Safety terrorist entities), entity type breakdown, top regimes, and dataset build / last-modified timestamps.",
    schema: emptySchema,
  },
};

export interface DispatchResult {
  ok: boolean;
  data?: any;
  error?: { code: string; message: string; details?: unknown };
}

export function dispatch(engine: SanctionsEngine, tool: string, args: any): DispatchResult {
  try {
    switch (tool) {
      case "screen_entity":
        return { ok: true, data: engine.screenEntity(args ?? {}) };
      case "batch_screen_entities":
        return { ok: true, data: engine.batchScreenEntities(args ?? {}) };
      case "get_sanction_entry":
        return { ok: true, data: engine.getSanctionEntry(args ?? {}) };
      case "list_sanctions_regimes":
        return { ok: true, data: engine.listSanctionsRegimes() };
      case "sanctions_stats":
        return { ok: true, data: engine.sanctionsStats() };
      default:
        return { ok: false, error: { code: "UNKNOWN_TOOL", message: "Unknown tool '" + tool + "'. Valid: " + TOOL_NAMES.join(", ") } };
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
