# Canadian Customs Tariff & Duty Lookup (CBSA 2027)

Look up Canadian HS / customs tariff codes, search tariff items by keyword, and estimate Canadian customs duty in CAD under MFN and every preferential tariff treatment (CUSMA, CETA, CPTPP, UK, GPT, ...). Built from the **official CBSA 2027 Customs Tariff** spreadsheet (chapters 01-99) and CBSA's official *List of countries and applicable tariff treatments*.

v2 adds **landed-cost GST/HST and surtax** on `estimate_duty`, and **batch / manifest estimation** (`batch_estimate_duty`) for 1–100 lines.

One core engine, two packages:
- **Apify Actor** (Pay-Per-Event ready): modes `lookup`, `search`, `estimate`, `batch_estimate_duty`, `agreements`, plus batch runs.
- **MCP server** for AI agents (Claude, Cursor, etc.), deployable on MCPize: tools `lookup_tariff_code`, `search_tariffs`, `estimate_duty`, `batch_estimate_duty`, `list_agreements`, over **stdio** or **Streamable HTTP** (`/mcp`, plus `/health`).

## What makes the results useful
- **Full hierarchical descriptions.** Many CBSA rows just say "Other". Every result carries the full path, e.g. `0101.29.00.90` → *"Live horses, asses, mules and hinnies. - Horses: - Other - Other"*, plus the parent chain with codes.
- **All 27 tariff treatments** with plain-English names: MFN, GT, AUT, NZT, CCCT, LDCT, GPT, UST & MXT (CUSMA), CIAT, CT, CRT, IT, NT, SLT, PT, COLT, JT, PAT, HNT, KRT, CEUT (CETA), UAT, CPTPT, UKT, CPUKT, IDT.
- **Rates are copied, never inferred.** 10-digit classification numbers inherit the rates of their 8-digit tariff item (as CBSA publishes them). A blank preferential cell stays `null` = "CBSA publishes no rate for this treatment" (not Free).
- **Honest duty estimates.** Percent and Free rates are calculated. Specific/compound rates (`¢/kg`, `$/tonne`, `5% but not less than 4.74¢/kg`) are returned as written and **not** guessed.
- **Landed cost when you ask for it.** Pass `province`, `include_tax`, or `surtax_rate_pct` to add GST/HST and surtax. Callers that omit those fields still get the original duty-only estimate.
- **Origin-aware.** Give a country and the tool uses CBSA's country list to pick the default treatment (MFN, or GT for countries without MFN) and lists the preferential treatments that country is eligible for, with a reminder that rules of origin apply.

## Landed cost: GST/HST and surtax

`estimate_duty` accepts three optional fields:

| Field | Meaning |
|---|---|
| `province` | Two-letter destination: `ON`, `BC`, `AB`, `QC`, `MB`, `SK`, `NS`, `NB`, `NL`, `PE`, `NT`, `NU`, `YT`. Providing a province turns tax on. |
| `include_tax` | Include GST/HST. Default `false` when neither `province` nor `include_tax` is given. |
| `surtax_rate_pct` | Caller-supplied Canadian surtax on **customs value** (0–200, default 0), e.g. 25 for a 25% retaliatory or steel/aluminum/EV surtax. |

Tax is calculated on the **duty-paid value**:

`duty_paid_value = customs_value + duty_amount + surtax_amount`

| Destination | Tax | Rate |
|---|---|---|
| No province, `include_tax: true` | GST | 5% |
| AB, BC, MB, NT, NU, QC, SK, YT | GST | 5% |
| ON | HST | 13% |
| NS | HST | 14% (effective April 1, 2025) |
| NB, NL, PE | HST | 15% |

For non-HST provinces the 5% figure is **federal border GST**. Provincial sales tax (PST/QST) may apply separately depending on commercial vs. non-commercial import; the response includes a short `tax_note` saying so.

When tax or surtax is calculated, the response keeps every existing duty field and adds `landed_cost` plus the same figures at the top level: `surtax_amount`, `duty_paid_value`, `gst_hst_rate_pct`, `gst_hst_amount`, `total_taxes_and_duties`, `total_landed_cost`, `tax_type`, `province`.

## Batch / manifest estimation

`batch_estimate_duty` estimates 1–100 lines. Each item needs `tariff_code` and `customs_value`; `origin_country`, `quantity`, `description`, and `surtax_rate_pct` are optional. Top-level defaults: `default_origin_country`, `province`, `include_tax`, `currency` (CAD).

Invalid codes fail **per line** (`ok: false` on that item) and do not fail the batch. The response includes per-item results and a `summary`: `item_count`, `succeeded_count`, `failed_count`, `total_customs_value`, `total_duty`, `total_surtax`, `total_gst_hst`, `total_taxes_and_duties`, `total_landed_cost`.

## Input examples (Apify)

| Mode | Input |
|---|---|
| lookup | `{"mode": "lookup", "code": "3208.90.90.20"}` |
| prefix lookup | `{"mode": "lookup", "code": "3208"}` |
| search | `{"mode": "search", "query": "paint", "chapter": 32, "limit": 10}` |
| search, duty-free | `{"mode": "search", "query": "steel", "dutyFreeOnly": true}` |
| estimate | `{"mode": "estimate", "code": "3208.90.90", "customsValueCad": 1000, "originCountry": "China"}` |
| estimate by treatment | `{"mode": "estimate", "code": "8712.00.00", "customsValueCad": 500, "treatment": "CUSMA"}` |
| estimate + landed cost | `{"mode": "estimate", "code": "3208.90.90", "customsValueCad": 1000, "originCountry": "China", "province": "ON", "surtaxRatePct": 25}` |
| estimate, federal GST only | `{"mode": "estimate", "code": "3208.90.90", "customsValueCad": 1000, "includeTax": true}` |
| batch manifest | `{"mode": "batch_estimate_duty", "province": "NS", "defaultOriginCountry": "China", "items": [{"tariffCode": "3208.90.90", "customsValue": 1000}, {"tariffCode": "8712.00.00", "customsValue": 500, "surtaxRatePct": 25}]}` |
| agreements | `{"mode": "agreements", "originCountry": "Vietnam"}` |
| batch | `{"batch": [{"mode": "lookup", "code": "8712.00.00"}, {"mode": "search", "query": "coffee"}]}` |

Each operation produces one dataset item: `ok`, `mode`, compact columns (`code`, `full_description`, `mfn_rate`, `estimated_duty_cad`, ...) and the full structured `result`. Failed operations return `ok: false` and a structured `error` (`INVALID_CODE`, `NOT_FOUND`, `AMBIGUOUS_CODE`, `UNKNOWN_TREATMENT`, `UNKNOWN_COUNTRY`, `INVALID_PROVINCE`, ...). A `batch_estimate_duty` run is `ok: true` even when some lines fail; inspect `result.items` and `result.summary`.

## MCP tools

| Tool | Key inputs | Returns |
|---|---|---|
| `lookup_tariff_code` | `code` (2-10 digits, dots optional), `limit`, `offset`, `include_classifications` | exact item/classification with full description, hierarchy, MFN + GT + 25 preferential rates, units, effective dates; or the tariff items under a prefix |
| `search_tariffs` | `query`, `chapter`, `duty_free_only`, `agreement`, `level`, `limit`, `offset`, `match` | ranked matches with full descriptions, MFN rate, units |
| `estimate_duty` | `code` (8- or 10-digit), `customs_value_cad`, `origin_country`, `treatment`, `compare_all`, optional `province`, `include_tax`, `surtax_rate_pct` | applied treatment and estimated duty, MFN comparison, preferential options; landed-cost GST/HST/surtax when requested |
| `batch_estimate_duty` | `items` (1–100), `default_origin_country`, `province`, `include_tax`, `currency` | per-line estimates (partial failures allowed) and aggregate manifest totals |
| `list_agreements` | `country` (optional) | treatments with names, coverage counts, example beneficiary countries; country eligibility |

## Pay-Per-Event pricing (suggested)
Charge once per **successful** operation (failed operations are not charged). `batch_estimate_duty` charges `duty-estimate` once per successfully estimated line:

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
node dist/src/cli.js estimate 3208.90.90 1000 --origin China --province ON --surtax 25
node dist/src/cli.js batch-estimate '[{"tariff_code":"3208.90.90","customs_value":1000}]' --origin China --province NS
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
Source: CBSA 2027 Customs Tariff, `01-99-2027-eng.xlsx` (SHA-256 recorded in the index metadata and returned with every response). Informational only; not a CBSA ruling. Official classification depends on the General Rules for the Interpretation of the Harmonized System, chapter notes and CBSA rulings. GST/HST figures are estimates on the duty-paid value; they are not a CRA or CBSA tax ruling. Surtax is applied only when the caller supplies `surtax_rate_pct`.
