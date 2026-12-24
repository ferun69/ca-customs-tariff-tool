import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { TariffEngine, computeLandedCost, taxForProvince, resolveProvince } from "../src/engine.js";
import { dispatch } from "../src/tools.js";

let e: TariffEngine;
before(() => { e = new TariffEngine(); });
after(() => e.close());

test("estimate_duty stays duty-only when province and include_tax are omitted", () => {
  const r: any = e.estimateDuty({ code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "China" });
  assert.equal(r.treatment_applied.estimated_duty_cad, 65);
  assert.equal(r.landed_cost, undefined);
  assert.equal(r.gst_hst_amount, undefined);
  assert.equal(r.total_landed_cost, undefined);
  assert.match(r.disclaimer, /Excludes GST\/HST/);
  assert.equal(r.input.include_tax, undefined);
});

test("include_tax without province applies federal 5% GST on duty-paid value", () => {
  const r: any = e.estimateDuty({ code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "China", include_tax: true });
  assert.equal(r.treatment_applied.estimated_duty_cad, 65);
  assert.equal(r.duty_paid_value, 1065);
  assert.equal(r.gst_hst_rate_pct, 5);
  assert.equal(r.tax_type, "GST");
  assert.equal(r.gst_hst_amount, 53.25);
  assert.equal(r.surtax_amount, 0);
  assert.equal(r.total_taxes_and_duties, 118.25);
  assert.equal(r.total_landed_cost, 1118.25);
  assert.equal(r.province, null);
  assert.match(r.tax_note, /federal border GST/);
});

test("province automatically enables tax; HST and non-HST rates", () => {
  const cases: [string, string, number][] = [
    ["ON", "HST", 13],
    ["NS", "HST", 14],
    ["NB", "HST", 15],
    ["NL", "HST", 15],
    ["PE", "HST", 15],
    ["AB", "GST", 5],
    ["BC", "GST", 5],
    ["MB", "GST", 5],
    ["QC", "GST", 5],
    ["SK", "GST", 5],
    ["NT", "GST", 5],
    ["NU", "GST", 5],
    ["YT", "GST", 5],
  ];
  for (const [province, taxType, rate] of cases) {
    const r: any = e.estimateDuty({ code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "China", province });
    assert.equal(r.input.include_tax, true, province + " should auto-enable tax");
    assert.equal(r.province, province);
    assert.equal(r.tax_type, taxType);
    assert.equal(r.gst_hst_rate_pct, rate);
    assert.equal(r.duty_paid_value, 1065);
    assert.equal(r.gst_hst_amount, Math.round((1065 * rate / 100 + Number.EPSILON) * 100) / 100);
    if (taxType === "GST") assert.match(r.tax_note, /PST\/QST/);
    if (province === "NS") assert.match(r.tax_note, /14%/);
  }
});

test("surtax compounds into duty-paid value before GST/HST", () => {
  const r: any = e.estimateDuty({
    code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "China",
    province: "ON", surtax_rate_pct: 25,
  });
  // duty 65 + surtax 250 = duty-paid 1315; HST 13% = 170.95
  assert.equal(r.surtax_amount, 250);
  assert.equal(r.duty_paid_value, 1315);
  assert.equal(r.gst_hst_amount, 170.95);
  assert.equal(r.total_taxes_and_duties, 485.95);
  assert.equal(r.total_landed_cost, 1485.95);
  assert.equal(r.landed_cost.surtax_amount, 250);
});

test("surtax without tax still returns a landed-cost breakdown", () => {
  const r: any = e.estimateDuty({
    code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "China", surtax_rate_pct: 25,
  });
  assert.equal(r.surtax_amount, 250);
  assert.equal(r.duty_paid_value, 1315);
  assert.equal(r.gst_hst_amount, 0);
  assert.equal(r.tax_type, null);
  assert.equal(r.total_landed_cost, 1315);
});

test("explicit include_tax false with province skips GST/HST", () => {
  const r: any = e.estimateDuty({
    code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "China",
    province: "ON", include_tax: false,
  });
  assert.equal(r.landed_cost, undefined);
  assert.equal(r.treatment_applied.estimated_duty_cad, 65);
});

test("invalid province and surtax are structured errors", () => {
  assert.equal(dispatch(e, "estimate_duty", { code: "3208.90.90", customs_value_cad: 10, province: "XX" }).error?.code, "INVALID_PROVINCE");
  assert.equal(dispatch(e, "estimate_duty", { code: "3208.90.90", customs_value_cad: 10, surtax_rate_pct: 250 }).error?.code, "INVALID_SURTAX");
  assert.throws(() => resolveProvince("ZZ"));
  assert.equal(taxForProvince("NS").gst_hst_rate_pct, 14);
});

test("specific duty rates still compute surtax but not GST/HST landed totals", () => {
  const r: any = e.estimateDuty({
    code: "0105.94.10.11", customs_value_cad: 1000, include_tax: true, surtax_rate_pct: 10,
  });
  assert.equal(r.treatment_applied.estimated_duty_cad, null);
  assert.equal(r.surtax_amount, 100);
  assert.equal(r.duty_paid_value, null);
  assert.equal(r.gst_hst_amount, null);
  assert.equal(r.total_landed_cost, null);
});

test("computeLandedCost helper matches engine rounding", () => {
  const c = computeLandedCost({ customs_value_cad: 1000, duty_amount: 65, surtax_rate_pct: 25, include_tax: true, province: "BC" });
  assert.equal(c.duty_paid_value, 1315);
  assert.equal(c.gst_hst_amount, 65.75);
  assert.equal(c.tax_type, "GST");
});

test("batch_estimate_duty: partial failures and aggregate totals", () => {
  const r: any = e.batchEstimateDuty({
    default_origin_country: "China",
    province: "ON",
    items: [
      { tariff_code: "3208.90.90.20", customs_value: 1000, description: "paint" },
      { tariff_code: "not-a-code", customs_value: 50 },
      { tariff_code: "8712.00.00", customs_value: 500, origin_country: "China", quantity: 2 },
      { tariff_code: "9999.99.99", customs_value: 10 },
    ],
  });
  assert.equal(r.summary.item_count, 4);
  assert.equal(r.summary.succeeded_count, 2);
  assert.equal(r.summary.failed_count, 2);
  assert.equal(r.items[0].ok, true);
  assert.equal(r.items[0].description, "paint");
  assert.equal(r.items[0].treatment_applied.estimated_duty_cad, 65);
  assert.equal(r.items[1].ok, false);
  assert.equal(r.items[1].error.code, "INVALID_CODE");
  assert.equal(r.items[2].ok, true);
  assert.equal(r.items[2].quantity, 2);
  assert.equal(r.items[2].treatment_applied.estimated_duty_cad, 65); // 13% of 500
  assert.equal(r.items[3].ok, false);
  assert.equal(r.items[3].error.code, "NOT_FOUND");

  // line 1: duty 65, duty-paid 1065, HST 13% = 138.45, landed 1203.45
  // line 3: duty 65, duty-paid 565, HST 13% = 73.45, landed 638.45
  assert.equal(r.summary.total_customs_value, 1500);
  assert.equal(r.summary.total_duty, 130);
  assert.equal(r.summary.total_surtax, 0);
  assert.equal(r.summary.total_gst_hst, 211.9);
  assert.equal(r.summary.total_taxes_and_duties, 341.9);
  assert.equal(r.summary.total_landed_cost, 1841.9);
});

test("batch_estimate_duty: per-item surtax and backwards-compatible duty-only totals", () => {
  const taxed: any = e.batchEstimateDuty({
    include_tax: true,
    items: [
      { tariff_code: "3208.90.90", customs_value: 1000, surtax_rate_pct: 25 },
      { tariff_code: "0901.21.00", customs_value: 250 },
    ],
  });
  // paint: duty 65 + surtax 250, duty-paid 1315, GST 65.75
  // coffee MFN Free: duty 0, duty-paid 250, GST 12.50
  assert.equal(taxed.summary.succeeded_count, 2);
  assert.equal(taxed.items[0].surtax_amount, 250);
  assert.equal(taxed.summary.total_surtax, 250);
  assert.equal(taxed.summary.total_duty, 65);
  assert.equal(taxed.summary.total_gst_hst, 78.25);
  assert.equal(taxed.summary.total_landed_cost, 1643.25);

  const plain: any = dispatch(e, "batch_estimate_duty", {
    items: [{ tariff_code: "3208.90.90.20", customs_value: 1000, origin_country: "China" }],
  });
  assert.equal(plain.ok, true);
  assert.equal(plain.data.items[0].landed_cost, undefined);
  assert.equal(plain.data.summary.total_duty, 65);
  assert.equal(plain.data.summary.total_gst_hst, 0);
  assert.equal(plain.data.summary.total_landed_cost, 1065);
});

test("batch_estimate_duty rejects empty, oversized, and non-CAD batches", () => {
  assert.equal(dispatch(e, "batch_estimate_duty", { items: [] }).error?.code, "INVALID_BATCH");
  assert.equal(dispatch(e, "batch_estimate_duty", { items: Array.from({ length: 101 }, () => ({ tariff_code: "3208.90.90", customs_value: 1 })) }).error?.code, "INVALID_BATCH");
  assert.equal(dispatch(e, "batch_estimate_duty", { items: [{ tariff_code: "3208.90.90", customs_value: 1 }], currency: "USD" }).error?.code, "INVALID_CURRENCY");
});
