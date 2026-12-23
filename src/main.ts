/**
 * Canadian Customs Tariff & Duty Lookup - Apify Actor (Pay-Per-Event ready).
 *
 * Input (see .actor/input_schema.json):
 *   { "mode": "lookup",    "code": "3208.90.90.20" }
 *   { "mode": "search",    "query": "paint", "chapter": 32, "dutyFreeOnly": false, "agreement": "UST", "limit": 10 }
 *   { "mode": "estimate",  "code": "3208.90.90", "customsValueCad": 1000, "originCountry": "China", "treatment": "MFN" }
 *   { "mode": "agreements", "originCountry": "Vietnam" }
 *   { "mode": "lookup", "batch": [ {...}, {...} ] }   // several operations in one run
 *
 * PPE events: tariff-lookup, tariff-search, duty-estimate, agreements-list (one per successful operation).
 * Suggested prices are documented in README.md / APIFY_STORE_LISTING notes; prices are configured in Console.
 */
import { Actor, log } from "apify";
import { TariffEngine } from "./engine.js";
import { TOOL_NAMES, ToolName, dispatch, validateArgs } from "./tools.js";

const MODE_TO_TOOL: Record<string, ToolName> = {
  lookup: "lookup_tariff_code",
  search: "search_tariffs",
  estimate: "estimate_duty",
  agreements: "list_agreements",
  lookup_tariff_code: "lookup_tariff_code",
  search_tariffs: "search_tariffs",
  estimate_duty: "estimate_duty",
  list_agreements: "list_agreements",
};

const TOOL_TO_EVENT: Record<ToolName, string> = {
  lookup_tariff_code: "tariff-lookup",
  search_tariffs: "tariff-search",
  estimate_duty: "duty-estimate",
  list_agreements: "agreements-list",
};

/** Accept both camelCase (Apify UI) and snake_case (MCP-style) keys. */
function toEngineArgs(tool: ToolName, raw: Record<string, any>): Record<string, any> {
  const pick = (...keys: string[]) => { for (const k of keys) if (raw[k] !== undefined && raw[k] !== null && raw[k] !== "") return raw[k]; return undefined; };
  const out: Record<string, any> = {};
  const set = (k: string, v: any) => { if (v !== undefined) out[k] = v; };
  if (tool === "lookup_tariff_code") {
    set("code", pick("code", "tariffCode", "hsCode"));
    set("limit", pick("limit", "maxResults"));
    set("offset", pick("offset"));
    set("include_classifications", pick("includeClassifications", "include_classifications"));
  } else if (tool === "search_tariffs") {
    set("query", pick("query", "keywords", "search"));
    set("chapter", pick("chapter"));
    set("duty_free_only", pick("dutyFreeOnly", "duty_free_only"));
    set("agreement", pick("agreement", "treatment"));
    set("level", pick("level"));
    set("limit", pick("limit", "maxResults"));
    set("offset", pick("offset"));
    set("match", pick("match"));
  } else if (tool === "estimate_duty") {
    set("code", pick("code", "tariffCode", "hsCode"));
    const v = pick("customsValueCad", "customs_value_cad", "value", "customsValue");
    set("customs_value_cad", typeof v === "string" ? Number(v.replace(/[$,\s]/g, "")) : v);
    set("origin_country", pick("originCountry", "origin_country", "country", "origin"));
    set("treatment", pick("treatment", "tariffTreatment"));
    set("compare_all", pick("compareAll", "compare_all"));
  } else if (tool === "list_agreements") {
    set("country", pick("originCountry", "country", "origin_country"));
  }
  return out;
}

function flattenForTable(tool: ToolName, data: any): Record<string, any> {
  // a compact, spreadsheet-friendly view alongside the full JSON
  if (tool === "lookup_tariff_code" && data.match_type === "exact") {
    const r = data.result;
    return { code: r.code, full_description: r.full_description, mfn_rate: r.mfn_rate,
      ust_rate: r.preferential_rates?.UST ?? null, ceut_rate: r.preferential_rates?.CEUT ?? null,
      cptpt_rate: r.preferential_rates?.CPTPT ?? null, unit_of_measure: (r.units_of_measure ?? []).map((u: any) => u.code).join(", ") };
  }
  if (tool === "estimate_duty") {
    const a = data.treatment_applied;
    return { code: data.matched.code, full_description: data.matched.full_description, treatment: a.treatment, rate: a.rate,
      customs_value_cad: data.input.customs_value_cad, estimated_duty_cad: a.estimated_duty_cad, note: a.reason ?? null };
  }
  return {};
}

async function chargeSafe(eventName: string): Promise<{ charged: boolean; limitReached: boolean; note?: string }> {
  try {
    const res = await Actor.charge({ eventName });
    return { charged: (res?.chargedCount ?? 0) > 0, limitReached: Boolean(res?.eventChargeLimitReached) };
  } catch (e: any) {
    // Outside Apify, or event not configured: never fail the lookup because of billing.
    log.debug("charge skipped: " + (e?.message ?? e));
    return { charged: false, limitReached: false, note: "charging unavailable" };
  }
}

await Actor.init();
try {
  const input = ((await Actor.getInput()) ?? {}) as Record<string, any>;
  const engine = new TariffEngine();
  const ops: Record<string, any>[] = Array.isArray(input.batch) && input.batch.length ? input.batch : [input];
  const summary = { operations: ops.length, succeeded: 0, failed: 0, charged_events: 0, source: engine.meta.source_edition };
  let limitReached = false;

  for (let i = 0; i < ops.length; i++) {
    const raw = { ...ops[i] };
    const mode = String(raw.mode ?? input.mode ?? "lookup").trim();
    const tool = MODE_TO_TOOL[mode];
    let record: Record<string, any>;
    if (!tool) {
      record = { ok: false, mode, error: { code: "INVALID_MODE", message: "Unknown mode '" + mode + "'. Use lookup, search, estimate or agreements." } };
    } else {
      const args = toEngineArgs(tool, raw);
      const v = validateArgs(tool, args);
      if (!v.ok) {
        record = { ok: false, mode, tool, error: { code: "INVALID_INPUT", message: v.message } };
      } else {
        const r = dispatch(engine, tool, v.data);
        if (r.ok) {
          const c = await chargeSafe(TOOL_TO_EVENT[tool]);
          if (c.charged) summary.charged_events++;
          if (c.limitReached) limitReached = true;
          record = { ok: true, mode, tool, ...flattenForTable(tool, r.data), result: r.data };
        } else {
          record = { ok: false, mode, tool, error: r.error };
        }
      }
    }
    record.index = i;
    if (record.ok) summary.succeeded++; else summary.failed++;
    await Actor.pushData(record);
    if (limitReached) {
      log.info("User's maximum charge limit reached; stopping.");
      break;
    }
  }
  await Actor.setValue("SUMMARY", summary);
  log.info("Done: " + JSON.stringify(summary));
  engine.close();
  if (summary.succeeded === 0 && summary.failed > 0) {
    await Actor.fail("All operations failed; see dataset for error details.");
  }
} catch (e) {
  await Actor.fail("Actor failed: " + String((e as any)?.message ?? e));
}
await Actor.exit();
