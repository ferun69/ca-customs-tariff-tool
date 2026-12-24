#!/usr/bin/env node
/**
 * Canadian Customs Tariff & Duty Lookup - MCP server.
 *   node dist/src/mcp-server.js            # stdio (default; MCPize bridges stdio to HTTP automatically)
 *   node dist/src/mcp-server.js --http     # Streamable HTTP on 0.0.0.0:$PORT (default 3000), endpoint /mcp
 *   MCP_TRANSPORT=http ...                 # same as --http
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer as createHttpServer } from "node:http";
import { TariffEngine } from "./engine.js";
import { TOOL_DEFS, TOOL_NAMES, dispatch, ToolName } from "./tools.js";

const VERSION = "2.0.0";

export function createMcpServer(engine: TariffEngine): McpServer {
  const server = new McpServer(
    { name: "canadian-customs-tariff", version: VERSION },
    {
      instructions: "Canadian import duty lookups from the official CBSA " + (engine.meta.source_edition ?? "Customs Tariff") +
        ". Use search_tariffs to find candidate codes by keyword, lookup_tariff_code for a known code, estimate_duty for duty in CAD (optional province, GST/HST and surtax landed cost), batch_estimate_duty for a 1-100 line manifest, and list_agreements for tariff treatment codes. Results are informational, not CBSA rulings.",
    },
  );
  for (const name of TOOL_NAMES) {
    const def = TOOL_DEFS[name];
    server.registerTool(
      name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.schema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (args: any) => {
        const r = dispatch(engine, name as ToolName, args);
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
  const engine = new TariffEngine();
  const http = process.argv.includes("--http") || (process.env.MCP_TRANSPORT ?? "").toLowerCase() === "http";
  if (!http) {
    const server = createMcpServer(engine);
    await server.connect(new StdioServerTransport());
    console.error("canadian-customs-tariff MCP server running on stdio (" + engine.meta.source_edition + ")");
    return;
  }
  const port = Number(process.env.PORT || process.env.MCP_PORT || 8080);
  const host = process.env.HOST || "0.0.0.0";
  const httpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health" || url.pathname === "/healthz")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", server: "canadian-customs-tariff", version: VERSION, source: engine.meta.source_edition }));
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
        const server = createMcpServer(engine);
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
  httpServer.listen(port, host, () => console.error("canadian-customs-tariff MCP server (Streamable HTTP) listening on " + host + ":" + port + "/mcp"));
}

main().catch((e) => { console.error(e); process.exit(1); });
