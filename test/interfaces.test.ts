import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXPECTED_TOOLS = [
  "batch_estimate_duty", "batch_estimate_us_duty", "batch_screen_entities", "check_product_recall",
  "estimate_duty", "estimate_us_duty", "get_recall", "get_sanction_entry", "list_agreements",
  "list_sanctions_regimes", "list_us_trade_programs", "lookup_hts_code", "lookup_tariff_code",
  "recall_stats", "recent_recalls", "sanctions_stats", "screen_entity", "search_hts",
  "search_recalls", "search_tariffs",
];

function parse(res: any) { return JSON.parse(res.content[0].text); }

async function exercise(client: Client) {
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
  const lookup: any = tools.tools.find((t) => t.name === "lookup_tariff_code");
  assert.ok(lookup.inputSchema.properties.code, "lookup schema exposes 'code'");

  const a = parse(await client.callTool({ name: "lookup_tariff_code", arguments: { code: "0101.29.00.90" } }));
  assert.equal(a.result.full_description, "Live horses, asses, mules and hinnies. - Horses: - Other - Other");

  const s = parse(await client.callTool({ name: "search_tariffs", arguments: { query: "bicycle", limit: 5 } }));
  assert.ok(s.results.some((r: any) => r.code.startsWith("8712")));

  const d = parse(await client.callTool({ name: "estimate_duty", arguments: { code: "8712.00.00.12", customs_value_cad: 500, origin_country: "China" } }));
  assert.equal(d.treatment_applied.estimated_duty_cad, 65);
  assert.equal(d.landed_cost, undefined);

  const taxed = parse(await client.callTool({ name: "estimate_duty", arguments: { code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "China", province: "NS" } }));
  assert.equal(taxed.gst_hst_rate_pct, 14);
  assert.equal(taxed.tax_type, "HST");
  assert.equal(taxed.duty_paid_value, 1065);

  const batch = parse(await client.callTool({ name: "batch_estimate_duty", arguments: {
    province: "ON", default_origin_country: "China",
    items: [
      { tariff_code: "3208.90.90.20", customs_value: 1000 },
      { tariff_code: "bad", customs_value: 10 },
    ],
  } }));
  assert.equal(batch.summary.succeeded_count, 1);
  assert.equal(batch.summary.failed_count, 1);
  assert.equal(batch.summary.total_duty, 65);

  const g = parse(await client.callTool({ name: "list_agreements", arguments: { country: "US" } }));
  assert.ok(g.country.eligible_treatments.some((t: any) => t.code === "UST"));

  const bad: any = await client.callTool({ name: "lookup_tariff_code", arguments: { code: "not-a-code" } });
  assert.equal(bad.isError, true);
  assert.equal(parse(bad).code, "INVALID_CODE");

  const hts = parse(await client.callTool({ name: "lookup_hts_code", arguments: { code: "0101.30.00.00" } }));
  assert.equal(hts.result.general_rate, "6.8%");
  const htsSearch = parse(await client.callTool({ name: "search_hts", arguments: { query: "bicycle", limit: 5 } }));
  assert.ok(htsSearch.results.some((r: any) => String(r.hts_code).startsWith("8712")));
  const usDuty = parse(await client.callTool({ name: "estimate_us_duty", arguments: { hts_code: "0101.30.00.00", customs_value_usd: 1000, origin_country: "China" } }));
  assert.equal(usDuty.rate_applied.estimated_duty_usd, 68);
  const usBatch = parse(await client.callTool({ name: "batch_estimate_us_duty", arguments: {
    default_origin_country: "MX",
    items: [{ hts_code: "0101.30.00.00", customs_value_usd: 1000 }, { hts_code: "bad", customs_value_usd: 10 }],
  } }));
  assert.equal(usBatch.summary.succeeded_count, 1);
  assert.equal(usBatch.summary.failed_count, 1);
  const programs = parse(await client.callTool({ name: "list_us_trade_programs", arguments: { country: "KR" } }));
  assert.ok(programs.country.eligible_programs.some((t: any) => t.spi === "KR"));

  const recalls = parse(await client.callTool({ name: "search_recalls", arguments: { query: "Listeria", agency: "CFIA", limit: 5 } }));
  assert.ok(recalls.total >= 1);
  const recall = parse(await client.callTool({ name: "get_recall", arguments: { id: "83051" } }));
  assert.equal(recall.result.id, "83051");
  const recent = parse(await client.callTool({ name: "recent_recalls", arguments: { days: 30, limit: 5 } }));
  assert.ok(recent.total >= 1);
  const check = parse(await client.callTool({ name: "check_product_recall", arguments: { products: ["Fromage au Village", "Baby Toys Xylophone"] } }));
  assert.equal(check.matched_count, 2);
  const recallStats = parse(await client.callTool({ name: "recall_stats", arguments: {} }));
  assert.ok(recallStats.total >= 30000);

  const screened = parse(await client.callTool({ name: "screen_entity", arguments: { name: "Vladimir Putin", entity_type: "individual" } }));
  assert.notEqual(screened.status, "clear");
  const batchScreen = parse(await client.callTool({ name: "batch_screen_entities", arguments: { names: ["Wagner", "Zzqxv Nonexistent Trading Company 999"] } }));
  assert.equal(batchScreen.summary.screened, 2);
  assert.equal(batchScreen.results[1].status, "clear");
  const entry = parse(await client.callTool({ name: "get_sanction_entry", arguments: { entry_id: screened.matches[0].entry_id } }));
  assert.equal(entry.entry_id, screened.matches[0].entry_id);
  const regimes = parse(await client.callTool({ name: "list_sanctions_regimes", arguments: {} }));
  assert.equal(regimes.sources.length, 2);
  const sancStats = parse(await client.callTool({ name: "sanctions_stats", arguments: {} }));
  assert.ok(sancStats.total_entries >= 5800);
}

test("MCP server over stdio (official MCP client)", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist/src/mcp-server.js")], cwd: ROOT });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(transport);
  await exercise(client);
  await client.close();
});

test("MCP server over Streamable HTTP (official MCP client) + raw JSON-RPC + health", async () => {
  const port = 39000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, [join(ROOT, "dist/src/mcp-server.js"), "--http"], { cwd: ROOT, env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  try {
    const base = "http://127.0.0.1:" + port;
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(base + "/health")).ok; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(up, "HTTP server started");
    const healthRes = await fetch(base + "/health");
    assert.equal(healthRes.status, 200);
    const health: any = await healthRes.json();
    assert.equal(health.status, "ok");
    assert.equal(health.version, "3.0.0");
    assert.equal(health.tools, 20);
    assert.equal(health.datasets.tariff.status, "ok");
    assert.equal(health.datasets.hts.status, "ok");
    assert.equal(health.datasets.recalls.status, "ok");
    assert.equal(health.datasets.sanctions.status, "ok");
    assert.ok(health.datasets.hts.record_count > 1000);
    assert.ok(health.datasets.recalls.record_count >= 30000);
    assert.ok(health.datasets.sanctions.record_count >= 5800);

    const client = new Client({ name: "test-http-client", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
    await exercise(client);
    await client.close();

    // raw JSON-RPC POST (what curl or a gateway would send)
    const rpc = async (body: any) => {
      const r = await fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as any };
    };
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.serverInfo.name, "canadian-customs-tariff");
    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assert.equal(list.body.result.tools.length, 20);
    const call = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lookup_tariff_code", arguments: { code: "320890" } } });
    const data = JSON.parse(call.body.result.content[0].text);
    assert.equal(data.match_type, "prefix");
    assert.ok(call.body.result.structuredContent, "structuredContent returned");
  } finally {
    proc.kill();
  }
});

test("Apify Actor local runs: all modes, batch, landed cost, and error handling", () => {
  const run = (input: any) => {
    const dir = mkdtempSync(join(tmpdir(), "tariff-actor-"));
    const kv = join(dir, "key_value_stores", "default");
    execFileSync("mkdir", ["-p", kv]);
    writeFileSync(join(kv, "INPUT.json"), JSON.stringify(input));
    let status = 0;
    try {
      execFileSync(process.execPath, [join(ROOT, "dist/src/main.js")], { cwd: ROOT, env: { ...process.env, CRAWLEE_STORAGE_DIR: dir, APIFY_LOCAL_STORAGE_DIR: dir }, stdio: "pipe" });
    } catch (e: any) { status = e.status ?? 1; }
    const dsDir = join(dir, "datasets", "default");
    const items = readdirSync(dsDir).filter((f) => f.endsWith(".json") && f !== "__metadata__.json").sort()
      .map((f) => JSON.parse(readFileSync(join(dsDir, f), "utf8")));
    rmSync(dir, { recursive: true, force: true });
    return { status, items };
  };

  const look = run({ mode: "lookup", code: "3208.90.90.20" });
  assert.equal(look.status, 0);
  assert.equal(look.items[0].ok, true);
  assert.equal(look.items[0].mfn_rate, "6.5%");

  const search = run({ mode: "search", query: "coffee", limit: 5 });
  assert.equal(search.items[0].ok, true);
  assert.ok(search.items[0].result.results.length > 0);

  const est = run({ mode: "estimate", code: "3208909020", customsValueCad: 1000, originCountry: "China" });
  assert.equal(est.items[0].estimated_duty_cad, 65);
  assert.equal(est.items[0].result.landed_cost, undefined);

  const landed = run({ mode: "estimate", code: "3208909020", customsValueCad: 1000, originCountry: "China", province: "ON", surtaxRatePct: 25 });
  assert.equal(landed.items[0].ok, true);
  assert.equal(landed.items[0].result.surtax_amount, 250);
  assert.equal(landed.items[0].result.gst_hst_rate_pct, 13);
  assert.equal(landed.items[0].total_landed_cost, 1485.95);

  const manifest = run({
    mode: "batch_estimate_duty", province: "NB", defaultOriginCountry: "China",
    items: [
      { tariffCode: "3208.90.90.20", customsValue: 1000 },
      { tariffCode: "nope", customsValue: 5 },
    ],
  });
  assert.equal(manifest.status, 0);
  assert.equal(manifest.items[0].ok, true);
  assert.equal(manifest.items[0].succeeded_count, 1);
  assert.equal(manifest.items[0].failed_count, 1);
  assert.equal(manifest.items[0].result.summary.total_duty, 65);
  assert.equal(manifest.items[0].result.items[0].gst_hst_rate_pct, 15);

  const agr = run({ mode: "agreements", originCountry: "Vietnam" });
  assert.equal(agr.items[0].result.treatments.length, 27);
  assert.equal(agr.items[0].result.country.code, "VN");

  const batch = run({ mode: "lookup", batch: [
    { mode: "lookup", code: "8712.00.00" },
    { mode: "search", query: "steel", dutyFreeOnly: true, limit: 3 },
    { mode: "estimate", code: "0105.94.10.11", customsValueCad: 1000, treatment: "UST" },
    { mode: "agreements" },
  ] });
  assert.equal(batch.items.length, 4);
  assert.ok(batch.items.every((i: any) => i.ok));
  assert.equal(batch.items[2].rate, "Free");

  const bad = run({ mode: "lookup", code: "abc" });
  assert.notEqual(bad.status, 0, "all-failed run exits as failed");
  assert.equal(bad.items[0].ok, false);
  assert.equal(bad.items[0].error.code, "INVALID_CODE");
});

test("HTTP /health stays 200 when a secondary dataset is missing", async () => {
  const port = 40000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, [join(ROOT, "dist/src/mcp-server.js"), "--http"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HTS_DB_PATH: join(ROOT, "data", "missing-hts.sqlite") },
    stdio: "ignore",
  });
  try {
    const base = "http://127.0.0.1:" + port;
    let healthRes: Response | null = null;
    for (let i = 0; i < 50 && !healthRes; i++) {
      try { healthRes = await fetch(base + "/health"); } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(healthRes, "HTTP server started without HTS sqlite");
    assert.equal(healthRes!.status, 200);
    const health: any = await healthRes!.json();
    assert.equal(health.status, "ok");
    assert.equal(health.version, "3.0.0");
    assert.equal(health.tools, 20);
    assert.equal(health.datasets.hts.status, "missing");
    assert.equal(health.datasets.tariff.status, "ok");

    const rpc = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup_hts_code", arguments: { code: "0101.30.00.00" } } }),
    });
    const body: any = await rpc.json();
    assert.equal(body.result.isError, true);
    const err = JSON.parse(body.result.content[0].text);
    assert.equal(err.code, "DATA_MISSING");

    const tariffCall = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lookup_tariff_code", arguments: { code: "3208.90.90.20" } } }),
    });
    const tariffBody: any = await tariffCall.json();
    const data = JSON.parse(tariffBody.result.content[0].text);
    assert.equal(data.result.mfn_rate, "6.5%");
  } finally {
    proc.kill();
  }
});
