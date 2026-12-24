#!/usr/bin/env node
// Tiny command-line interface for local checks:
//   node dist/src/cli.js lookup 3208.90.90.20
//   node dist/src/cli.js search paint --chapter 32 --limit 5
//   node dist/src/cli.js estimate 3208.90.90 1000 --origin China [--treatment UST] [--province ON] [--tax] [--surtax 25]
//   node dist/src/cli.js batch-estimate '[{"tariff_code":"3208.90.90","customs_value":1000}]' [--origin China] [--province ON] [--tax]
//   node dist/src/cli.js agreements [--country Vietnam]
import { TariffEngine } from "./engine.js";
import { dispatch } from "./tools.js";

const [cmd, ...rest] = process.argv.slice(2);
const positional = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--")));
const flag = (name: string) => { const i = rest.indexOf("--" + name); return i >= 0 ? rest[i + 1] : undefined; };
const engine = new TariffEngine();
let tool = ""; let args: any = {};
if (cmd === "lookup") { tool = "lookup_tariff_code"; args = { code: positional[0], limit: flag("limit") ? Number(flag("limit")) : undefined }; }
else if (cmd === "search") { tool = "search_tariffs"; args = { query: positional.join(" "), chapter: flag("chapter"), agreement: flag("agreement"), duty_free_only: rest.includes("--duty-free") || undefined, limit: flag("limit") ? Number(flag("limit")) : undefined }; }
else if (cmd === "estimate") {
  tool = "estimate_duty";
  args = {
    code: positional[0], customs_value_cad: Number(positional[1]), origin_country: flag("origin"), treatment: flag("treatment"),
    compare_all: rest.includes("--all") || undefined, province: flag("province"),
    include_tax: rest.includes("--tax") || rest.includes("--include-tax") ? true : undefined,
    surtax_rate_pct: flag("surtax") !== undefined ? Number(flag("surtax")) : undefined,
  };
}
else if (cmd === "batch-estimate" || cmd === "batch_estimate_duty") {
  tool = "batch_estimate_duty";
  let items: any;
  try { items = JSON.parse(positional[0] ?? "[]"); } catch { console.error("batch-estimate expects a JSON array of items"); process.exit(2); }
  args = {
    items, default_origin_country: flag("origin"), province: flag("province"),
    include_tax: rest.includes("--tax") || rest.includes("--include-tax") ? true : undefined,
    currency: flag("currency"),
  };
}
else if (cmd === "agreements") { tool = "list_agreements"; args = { country: flag("country") }; }
else { console.error("usage: cli.js lookup|search|estimate|batch-estimate|agreements ..."); process.exit(2); }
const r = dispatch(engine, tool, args);
console.log(JSON.stringify(r.ok ? r.data : r.error, null, 2));
process.exit(r.ok ? 0 : 1);
