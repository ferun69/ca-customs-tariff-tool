# Publishing checklist (for Greg, when ready)

Nothing has been published and no accounts have been created.

## Apify Store
1. Create an Apify account. In Apify Console → Actors, create a new Actor and upload this folder (or run `apify login` + `apify push` from this folder on your own computer).
2. The Dockerfile builds the data index and compiles the code.
3. In the Actor's monetization settings choose **Pay per event** and add the events `tariff-lookup`, `tariff-search`, `duty-estimate`, `agreements-list` with the suggested prices in README.md. `batch_estimate_duty` charges `duty-estimate` once per successfully estimated line.
4. To be discoverable by AI agents through Apify's MCP server, Apify requires an **identity-verified** developer account.
5. Publish to Apify Store.

## MCPize
1. Create an MCPize developer account and connect **Stripe Connect** for payouts.
2. Deploy with `npx mcpize deploy` from this folder (uses `mcpize.yaml`: builds data + code, starts `node dist/src/mcp-server.js --http`, Streamable HTTP on $PORT), or connect a GitHub repo.
3. Set pricing (e.g. free tier + monthly plan) and publish to the marketplace.

Note: deploying through GitHub means putting this code in a GitHub repository first, which has not been done.
