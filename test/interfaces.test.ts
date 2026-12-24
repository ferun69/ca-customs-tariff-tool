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
const EXPECTED_TOOLS = ["batch_estimate_duty", "estimate_duty", "list_agreements", "lookup_tariff_code", "search_tariffs"];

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
    const health: any = await (await fetch(base + "/health")).json();
    assert.equal(health.status, "ok");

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
    assert.equal(list.body.result.tools.length, 5);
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
