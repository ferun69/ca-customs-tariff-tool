# North American Trade & Compliance MCP Server (v3.0.0)

Unified read-only MCP server for four official government datasets, while keeping the original Canadian Customs Tariff Apify Actor and CLI **100% backwards-compatible**.

v3 bundles:

1. **CBSA 2027 Canadian Customs Tariff** — lookup, keyword search, CAD duty estimates, GST/HST landed cost, batch manifests
2. **USITC 2026 Harmonized Tariff Schedule** — HTS lookup, search, USD duty / MPF / HMF estimates, SPI trade programs
3. **Government of Canada recalls & safety alerts** — Health Canada, CFIA, Transport Canada
4. **Canadian sanctions & listed terrorist entities** — Global Affairs SEMA/JVCFOA and Public Safety Canada

One core set of engines, three packages:
- **MCP server** for AI agents (Claude, Cursor, MCPize): **20 tools** over **stdio** or **Streamable HTTP** (`/mcp`, plus `/health`).
- **Apify Actor** (Pay-Per-Event ready): existing Canadian tariff modes `lookup`, `search`, `estimate`, `batch_estimate_duty`, `agreements`.
- **CLI** for local Canadian tariff checks.

## MCP tools (20)

### Canadian Customs Tariff (CBSA 2027)

| Tool | Key inputs | Returns |
|---|---|---|
| `lookup_tariff_code` | `code` (2-10 digits, dots optional), `limit`, `offset`, `include_classifications` | exact item/classification with full description, hierarchy, MFN + GT + 25 preferential rates |
| `search_tariffs` | `query`, `chapter`, `duty_free_only`, `agreement`, `level`, `limit`, `offset`, `match` | ranked matches with full descriptions, MFN rate, units |
| `estimate_duty` | `code`, `customs_value_cad`, `origin_country`, `treatment`, optional `province`, `include_tax`, `surtax_rate_pct` | applied treatment and estimated duty; landed-cost GST/HST/surtax when requested |
| `batch_estimate_duty` | `items` (1–100), `default_origin_country`, `province`, `include_tax`, `currency` | per-line estimates and aggregate manifest totals |
| `list_agreements` | `country` (optional) | treatments with names, coverage counts, country eligibility |

These five tools keep the same names, input schemas, and outputs as v2.

### US HTS Tariff (USITC 2026)

| Tool | Key inputs | Returns |
|---|---|---|
| `lookup_hts_code` | `code` (4/6/8/10 digits), `limit`, `offset` | hierarchical description, General / Special / Column 2 rates, units, footnotes |
| `search_hts` | `query`, `chapter`, `only_10_digit`, `limit`, `offset` | ranked HTS matches |
| `estimate_us_duty` | `hts_code`, `customs_value_usd`, optional origin, quantity, weight, MPF/HMF, `additional_tariff_pct` | applied rate, estimated duty, optional fees |
| `batch_estimate_us_duty` | `items` (1–100), `default_origin_country`, fee flags | per-line estimates and aggregate totals |
| `list_us_trade_programs` | `country` (optional) | SPI codes, program names, eligible countries |

Chapter 99 / Section 301 / 232 / IEEPA / AD/CVD duties may apply separately and are not auto-calculated.

### Canada recalls & safety alerts

| Tool | Key inputs | Returns |
|---|---|---|
| `search_recalls` | `query`, `agency`, `category`, `recall_class`, dates, `include_archived` | ranked recall summaries with official URLs |
| `get_recall` | `id` (NID) | full recall record |
| `recent_recalls` | `days`, `agency`, `category`, `limit` | newest-first recalls in the lookback window |
| `check_product_recall` | `products` (1–50) | per-product matches with confidence scores |
| `recall_stats` | _(none)_ | counts by agency, category, class, active vs archived |

### Canadian sanctions & terrorist entities

| Tool | Key inputs | Returns |
|---|---|---|
| `screen_entity` | `name`, `threshold`, `entity_type`, `country` | ranked SEMA / PSC hits with match scores |
| `batch_screen_entities` | `names` (1–100) | per-name clear / potential / exact status |
| `get_sanction_entry` | `entry_id` | full official record, aliases, listing details |
| `list_sanctions_regimes` | _(none)_ | regimes and source-list counts |
| `sanctions_stats` | _(none)_ | totals by source, entity type, top regimes |

Screening is informational, not a legal determination.

## What makes the Canadian tariff results useful
- **Full hierarchical descriptions.** Many CBSA rows just say "Other". Every result carries the full path, e.g. `0101.29.00.90` → *"Live horses, asses, mules and hinnies. - Horses: - Other - Other"*.
- **All 27 tariff treatments** with plain-English names: MFN, GT, AUT, NZT, CCCT, LDCT, GPT, UST & MXT (CUSMA), CIAT, CT, CRT, IT, NT, SLT, PT, COLT, JT, PAT, HNT, KRT, CEUT (CETA), UAT, CPTPT, UKT, CPUKT, IDT.
- **Rates are copied, never inferred.** A blank preferential cell stays `null` = "CBSA publishes no rate for this treatment" (not Free).
- **Honest duty estimates.** Percent and Free rates are calculated. Specific/compound rates are returned as written and **not** guessed.
- **Landed cost when you ask for it.** Pass `province`, `include_tax`, or `surtax_rate_pct` to add GST/HST and surtax. Callers that omit those fields still get the original duty-only estimate.

## Landed cost: GST/HST and surtax

`estimate_duty` accepts three optional fields:

| Field | Meaning |
|---|---|
| `province` | Two-letter destination: `ON`, `BC`, `AB`, `QC`, `MB`, `SK`, `NS`, `NB`, `NL`, `PE`, `NT`, `NU`, `YT`. Providing a province turns tax on. |
| `include_tax` | Include GST/HST. Default `false` when neither `province` nor `include_tax` is given. |
| `surtax_rate_pct` | Caller-supplied Canadian surtax on **customs value** (0–200, default 0). |

Tax is calculated on the **duty-paid value**: `customs_value + duty_amount + surtax_amount`.

| Destination | Tax | Rate |
|---|---|---|
| No province, `include_tax: true` | GST | 5% |
| AB, BC, MB, NT, NU, QC, SK, YT | GST | 5% |
| ON | HST | 13% |
| NS | HST | 14% (effective April 1, 2025) |
| NB, NL, PE | HST | 15% |

## Input examples (Apify Actor, Canadian tariff)

| Mode | Input |
|---|---|
| lookup | `{"mode": "lookup", "code": "3208.90.90.20"}` |
| search | `{"mode": "search", "query": "paint", "chapter": 32, "limit": 10}` |
| estimate | `{"mode": "estimate", "code": "3208.90.90", "customsValueCad": 1000, "originCountry": "China"}` |
| estimate + landed cost | `{"mode": "estimate", "code": "3208.90.90", "customsValueCad": 1000, "originCountry": "China", "province": "ON", "surtaxRatePct": 25}` |
| batch manifest | `{"mode": "batch_estimate_duty", "province": "NS", "defaultOriginCountry": "China", "items": [{"tariffCode": "3208.90.90", "customsValue": 1000}]}` |
| agreements | `{"mode": "agreements", "originCountry": "Vietnam"}` |

The Actor still focuses on CBSA tariff runs. The MCP server exposes all 20 tools.

## Pay-Per-Event pricing (suggested)
Charge once per **successful** Canadian tariff operation. `batch_estimate_duty` charges `duty-estimate` once per successfully estimated line:

| Event | Suggested price |
|---|---|
| `tariff-lookup` | $0.004 |
| `tariff-search` | $0.005 |
| `duty-estimate` | $0.005 |
| `agreements-list` | $0.002 |

## Run locally

```bash
npm ci
npm run build:data        # builds tariff, HTS, recalls, and sanctions SQLite indexes
npm run build
npm test

node dist/src/cli.js lookup 3208.90.90.20
node dist/src/cli.js search paint --chapter 32 --limit 5
node dist/src/cli.js estimate 3208.90.90 1000 --origin China --province ON --surtax 25

node dist/src/mcp-server.js                   # stdio, 20 tools
PORT=8080 node dist/src/mcp-server.js --http  # Streamable HTTP at /mcp
```

`GET /health` returns HTTP 200 JSON with `version: "3.0.0"`, `tools: 20`, and per-dataset status plus record counts. If a secondary dataset failed to download during a transient outage, health still returns 200 and marks that dataset `missing` or `error`.

The container `Dockerfile` auto-detects `APIFY_IS_AT_HOME` (Apify Actor when set; Streamable HTTP MCP server on `$PORT` / `8080` otherwise). SQLite files are opened read-only and lazily.

## Updating the data
```bash
npm run build:data                 # rebuild all four indexes (downloads missing secondary sources)
npm run build:data:download        # force refresh of official source files
scripts/refresh-data.sh 2027 --download   # CBSA tariff only
```

`scripts/verify_against_cbsa.py` checks Canadian tariff descriptions and rate cells against the raw Excel.

## Data & disclaimer
- Canadian tariff: CBSA 2027 Customs Tariff, `01-99-2027-eng.xlsx`. Informational only; not a CBSA ruling.
- US HTS: U.S. International Trade Commission, Harmonized Tariff Schedule of the United States. Informational only; not a CBP ruling. GSP (SPI A / A+ / A*) expired on December 31, 2020.
- Recalls: Government of Canada recalls and safety alerts open data, Open Government Licence – Canada.
- Sanctions: Global Affairs Canada consolidated SEMA/JVCFOA list and Public Safety Canada currently listed terrorist entities. Not legal advice.

GST/HST figures are estimates on the duty-paid value. Surtax is applied only when the caller supplies `surtax_rate_pct`.
