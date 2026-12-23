# Canadian Customs Tariff & Duty Lookup (CBSA 2027)

Look up Canadian HS / customs tariff codes, search tariff items by keyword, and estimate Canadian customs duty in CAD under MFN and every preferential tariff treatment (CUSMA, CETA, CPTPP, UK, GPT, ...). Built from the **official CBSA 2027 Customs Tariff** spreadsheet (chapters 01-99) and CBSA's official *List of countries and applicable tariff treatments*.

One core engine, two packages:
- **Apify Actor** (Pay-Per-Event ready): modes `lookup`, `search`, `estimate`, `agreements`, plus batch runs.
- **MCP server** for AI agents (Claude, Cursor, etc.), deployable on MCPize: tools `lookup_tariff_code`, `search_tariffs`, `estimate_duty`, `list_agreements`, over **stdio** or **Streamable HTTP** (`/mcp`, plus `/health`).

## What makes the results useful
- **Full hierarchical descriptions.** Many CBSA rows just say "Other". Every result carries the full path, e.g. `0101.29.00.90` → *"Live horses, asses, mules and hinnies. - Horses: - Other - Other"*, plus the parent chain with codes.
- **All 27 tariff treatments** with plain-English names: MFN, GT, AUT, NZT, CCCT, LDCT, GPT, UST & MXT (CUSMA), CIAT, CT, CRT, IT, NT, SLT, PT, COLT, JT, PAT, HNT, KRT, CEUT (CETA), UAT, CPTPT, UKT, CPUKT, IDT.
- **Rates are copied, never inferred.** 10-digit classification numbers inherit the rates of their 8-digit tariff item (as CBSA publishes them). A blank preferential cell stays `null` = "CBSA publishes no rate for this treatment" (not Free).
- **Honest duty estimates.** Percent and Free rates are calculated. Specific/compound rates (`¢/kg`, `$/tonne`, `5% but not less than 4.74¢/kg`) are returned as written and **not** guessed. Estimates exclude GST/HST, excise, surtaxes, SIMA duties and tariff-rate-quota rules.
- **Origin-aware.** Give a country and the tool uses CBSA's country list to pick the default treatment (MFN, or GT for countries without MFN) and lists the preferential treatments that country is eligible for, with a reminder that rules of origin apply.

## Input examples (Apify)

| Mode | Input |
|---|---|
| lookup | `{"mode": "lookup", "code": "3208.90.90.20"}` |
| prefix lookup | `{"mode": "lookup", "code": "3208"}` |
| search | `{"mode": "search", "query": "paint", "chapter": 32, "limit": 10}` |
| search, duty-free | `{"mode": "search", "query": "steel", "dutyFreeOnly": true}` |
| estimate | `{"mode": "estimate", "code": "3208.90.90", "customsValueCad": 1000, "originCountry": "China"}` |
| estimate by treatment | `{"mode": "estimate", "code": "8712.00.00", "customsValueCad": 500, "treatment": "CUSMA"}` |
| agreements | `{"mode": "agreements", "originCountry": "Vietnam"}` |
| batch | `{"batch": [{"mode": "lookup", "code": "8712.00.00"}, {"mode": "search", "query": "coffee"}]}` |

Each operation produces one dataset item: `ok`, `mode`, compact columns (`code`, `full_description`, `mfn_rate`, `estimated_duty_cad`, ...) and the full structured `result`. Failed operations return `ok: false` and a structured `error` (`INVALID_CODE`, `NOT_FOUND`, `AMBIGUOUS_CODE`, `UNKNOWN_TREATMENT`, `UNKNOWN_COUNTRY`, ...).

## MCP tools

| Tool | Key inputs | Returns |
|---|---|---|
| `lookup_tariff_code` | `code` (2-10 digits, dots optional), `limit`, `offset`, `include_classifications` | exact item/classification with full description, hierarchy, MFN + GT + 25 preferential rates, units, effective dates; or the tariff items under a prefix |
| `search_tariffs` | `query`, `chapter`, `duty_free_only`, `agreement`, `level`, `limit`, `offset`, `match` | ranked matches with full descriptions, MFN rate, units |
| `estimate_duty` | `code` (8- or 10-digit), `customs_value_cad`, `origin_country`, `treatment`, `compare_all` | applied treatment and estimated duty, MFN comparison, preferential options for the origin country |
| `list_agreements` | `country` (optional) | treatments with names, coverage counts, example beneficiary countries; country eligibility |

## Pay-Per-Event pricing (suggested)
Charge once per **successful** operation (failed operations are not charged):

| Event | Suggested price |
|---|---|
| `tariff-lookup` | $0.004 |
| `tariff-search` | $0.005 |
| `duty-estimate` | $0.005 |
| `agreements-list` | $0.002 |

Charging uses `Actor.charge()`. When run locally, or before PPE pricing is enabled in Apify Console, charging is skipped safely and results are still returned.

## Run locally

```bash
npm ci
npm run build:data        # builds data/tariff.sqlite from data/raw (Python 3 + openpyxl)
npm run build             # compiles TypeScript to dist/
npm test                  # engine, MCP (stdio + HTTP) and Actor tests

node dist/src/cli.js lookup 3208.90.90.20
node dist/src/cli.js search paint --chapter 32 --limit 5
node dist/src/cli.js estimate 3208.90.90 1000 --origin China
node dist/src/cli.js agreements --country Vietnam

# Apify Actor locally: put input JSON in storage/key_value_stores/default/INPUT.json
node dist/src/main.js

# MCP server
node dist/src/mcp-server.js                   # stdio
PORT=3000 node dist/src/mcp-server.js --http  # Streamable HTTP at /mcp
```

## Updating the data
```bash
scripts/refresh-data.sh 2027 --download   # re-download official CBSA files, rebuild, verify
scripts/refresh-data.sh 2028 --download   # when CBSA publishes the 2028 tariff
```
`scripts/verify_against_cbsa.py` checks every description and all 199,044 rate cells against the raw Excel, and cross-checks rates and units against CBSA's chapter-by-chapter HTML tables.

## Data & disclaimer
Source: CBSA 2027 Customs Tariff, `01-99-2027-eng.xlsx` (SHA-256 recorded in the index metadata and returned with every response). Informational only; not a CBSA ruling. Official classification depends on the General Rules for the Interpretation of the Harmonized System, chapter notes and CBSA rulings.
