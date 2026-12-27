#!/usr/bin/env node
/**
 * North American Trade & Compliance MCP server (v3).
 *   node dist/src/mcp-server.js            # stdio (default; MCPize bridges stdio to HTTP automatically)
 *   node dist/src/mcp-server.js --http     # Streamable HTTP on 0.0.0.0:$PORT (default 8080), endpoint /mcp
 *   MCP_TRANSPORT=http ...                 # same as --http
 *
 * Exposes 20 read-only tools across CBSA 2027, USITC 2026 HTS, Canada recalls,
 * and Canadian sanctions / listed terrorist entities. The original 5 Canadian
 * Customs Tariff tools keep their names, schemas, and outputs.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createHttpServer } from "node:http";
import { ALL_TOOL_DEFS, ALL_TOOL_NAMES, DatasetRegistry, SERVER_NAME, VERSION } from "./registry.js";

export function createMcpServer(registry: DatasetRegistry): McpServer {
  let edition = "Customs Tariff";
  try { edition = registry.getTariff().meta.source_edition ?? edition; } catch { /* tariff may be unavailable during degraded startup */ }
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    {
      instructions: "North American trade and compliance lookups from official government datasets. " +
        "Canadian Customs Tariff (" + edition + "): search_tariffs, lookup_tariff_code, estimate_duty, batch_estimate_duty, list_agreements. " +
        "US HTS (USITC): search_hts, lookup_hts_code, estimate_us_duty, batch_estimate_us_duty, list_us_trade_programs. " +
        "Canada recalls: search_recalls, get_recall, recent_recalls, check_product_recall, recall_stats. " +
        "Canadian sanctions: screen_entity, batch_screen_entities, get_sanction_entry, list_sanctions_regimes, sanctions_stats. " +
        "Results are informational, not CBSA, CBP, Health Canada, or legal rulings.",
    },
  );
  for (const name of ALL_TOOL_NAMES) {
    const def = ALL_TOOL_DEFS[name];
    server.registerTool(
      name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.schema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (args: any) => {
        const r = registry.dispatch(name, args);
        if (!r.ok) {
          return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(r.error, null, 2) }] };
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(r.data, null, 2) }],
          structuredContent: r.data,
        };
      },
    );
  }
  return server;
}

async function main() {
  const registry = new DatasetRegistry();
  const http = process.argv.includes("--http") || (process.env.MCP_TRANSPORT ?? "").toLowerCase() === "http";
  if (!http) {
    const server = createMcpServer(registry);
    await server.connect(new StdioServerTransport());
    const health = registry.health();
    console.error(SERVER_NAME + " MCP server v" + VERSION + " running on stdio (" + health.tools + " tools, " + health.datasets_ready + "/4 datasets)");
    return;
  }
  const port = Number(process.env.PORT || process.env.MCP_PORT || 8080);
  const host = process.env.HOST || "0.0.0.0";
  const httpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health" || url.pathname === "/healthz")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(registry.health()));
      return;
    }
    if (url.pathname === "/mcp" || url.pathname === "/") {
      if (req.method !== "POST") {
        // stateless Streamable HTTP: no SSE stream / session to GET or DELETE
        res.writeHead(405, { "content-type": "application/json", allow: "POST" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. POST JSON-RPC to /mcp." }, id: null }));
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      let parsed: unknown;
      try { parsed = body ? JSON.parse(body) : undefined; } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }));
        return;
      }
      try {
        // stateless: a fresh server + transport per request
        const server = createMcpServer(registry);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { transport.close(); server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, parsed);
      } catch (err) {
        console.error("MCP request failed", err);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
        }
      }
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found. Use POST /mcp or GET /health." }));
  });
  httpServer.listen(port, host, () => console.error(SERVER_NAME + " MCP server v" + VERSION + " (Streamable HTTP) listening on " + host + ":" + port + "/mcp"));
}

main().catch((e) => { console.error(e); process.exit(1); });
