import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { HtsEngine, parseRate } from "../src/hts/engine.js";
import { dispatch } from "../src/hts/tools.js";

let e: HtsEngine;
before(() => { e = new HtsEngine(); });
after(() => e.close());

test("exact 10-digit HTS lookup with dots and bare digits give the same record", () => {
  const a: any = e.lookupHtsCode({ code: "0101.30.00.00" });
  const b: any = e.lookupHtsCode({ code: "0101300000" });
  assert.equal(a.match_type, "exact");
  assert.deepEqual(a.result.full_description, b.result.full_description);
  assert.equal(a.result.hts_code, "0101.30.00.00");
  assert.equal(a.result.general_rate, "6.8%");
  assert.equal(a.result.column2_rate, "15%");
  assert.equal(a.result.special_programs.S, "Free");
  assert.equal(a.result.special_programs.KR, "Free");
  assert.ok(a.result.units_of_quantity.includes("No."));
});

test("HTS keyword search finds bicycles and roasted coffee", () => {
  const bike: any = e.searchHts({ query: "bicycle", limit: 10 });
  assert.ok(bike.results.some((r: any) => String(r.hts_code).startsWith("8712")));
  const coffee: any = e.searchHts({ query: "coffee roasted", chapter: 9, limit: 10 });
  assert.ok(coffee.results.some((r: any) => String(r.hts_code).startsWith("0901")));
});

test("US duty estimation: ad valorem, USMCA, Column 2, MPF/HMF", () => {
  const cn: any = e.estimateUsDuty({ hts_code: "0101.30.00.00", customs_value_usd: 1000, origin_country: "China" });
  assert.equal(cn.rate_applied.column, "Column 1 General (MFN)");
  assert.equal(cn.rate_applied.estimated_duty_usd, 68);

  const mx: any = e.estimateUsDuty({ hts_code: "0101.30.00.00", customs_value_usd: 1000, origin_country: "MX" });
  assert.equal(mx.rate_applied.spi, "S");
  assert.equal(mx.rate_applied.estimated_duty_usd, 0);

  const ru: any = e.estimateUsDuty({ hts_code: "0101.30.00.00", customs_value_usd: 1000, origin_country: "Russia" });
  assert.equal(ru.rate_applied.column, "Column 2");
  assert.equal(ru.rate_applied.estimated_duty_usd, 150);

  const fees: any = e.estimateUsDuty({
    hts_code: "0101.30.00.00", customs_value_usd: 1000, origin_country: "China",
    include_mpf: true, include_hmf: true,
  });
  assert.equal(fees.mpf_usd, 34.58);
  assert.equal(fees.hmf_usd, 1.25);
});

test("US batch manifest: per-line errors and aggregate totals", () => {
  const batch: any = e.batchEstimateUsDuty({
    default_origin_country: "China",
    items: [
      { hts_code: "0101.30.00.00", customs_value_usd: 1000 },
      { hts_code: "not-a-code", customs_value_usd: 10 },
    ],
  });
  assert.equal(batch.summary.succeeded_count, 1);
  assert.equal(batch.summary.failed_count, 1);
  assert.equal(batch.summary.total_base_duty_usd, 68);
});

test("list_us_trade_programs returns SPI codes and country eligibility", () => {
  const all: any = e.listUsTradePrograms();
  const s = all.programs.find((p: any) => p.spi === "S");
  assert.ok(s);
  assert.match(s.name, /USMCA/);
  const mx: any = e.listUsTradePrograms({ country: "Mexico" });
  assert.equal(mx.country.code, "MX");
  assert.ok(mx.country.eligible_programs.some((p: any) => p.spi === "S"));
});

test("HTS errors are structured", () => {
  assert.equal(dispatch(e, "lookup_hts_code", { code: "abc" }).error?.code, "INVALID_CODE");
  assert.equal(dispatch(e, "lookup_hts_code", { code: "9999.99.99.99" }).error?.code, "NOT_FOUND");
  assert.equal(parseRate("6.8%").ad_valorem_percent, 6.8);
});
