FROM node:24-slim

# Python + openpyxl rebuild the CBSA tariff index; Python also builds HTS and sanctions.
# curl/ca-certificates support official government downloads at image build time.
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-openpyxl ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src/app
COPY package*.json ./
RUN npm ci --include=dev --quiet
COPY . ./
RUN npm run build:data && npm run build \
    && npm prune --omit=dev --quiet

ENV NODE_ENV=production
EXPOSE 8080
# On Apify (APIFY_IS_AT_HOME set) run the Actor; otherwise run the Streamable HTTP MCP server on $PORT.
CMD ["sh", "-c", "if [ -n \"$APIFY_IS_AT_HOME\" ]; then exec node dist/src/main.js; else exec node dist/src/mcp-server.js --http; fi"]
