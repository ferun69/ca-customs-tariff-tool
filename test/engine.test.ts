import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { TariffEngine, parseRate } from "../src/engine.js";
import { dispatch } from "../src/tools.js";

let e: TariffEngine;
before(() => { e = new TariffEngine(); });
after(() => e.close());

test("exact 10-digit lookup with dots and bare digits give the same record", () => {
  const a: any = e.lookupTariffCode({ code: "3208.90.90.20" });
  const b: any = e.lookupTariffCode({ code: "3208909020" });
  assert.equal(a.match_type, "exact");
  assert.deepEqual(a.result, b.result);
  assert.equal(a.result.code, "3208.90.90.20");
  assert.equal(a.result.tariff_item, "3208.90.90");
  assert.equal(a.result.mfn_rate, "6.5%");
  assert.equal(a.result.preferential_rates.UST, "Free");
  assert.equal(a.result.preferential_rates.GPT, "3%");
  assert.equal(a.result.units_of_measure[0].code, "LTR");
  assert.equal(Object.keys(a.result.preferential_rates).length, 25);
});

test("exact 8-digit tariff item lists its classification numbers", () => {
  const a: any = e.lookupTariffCode({ code: "8712.00.00" });
  assert.equal(a.match_type, "exact");
  assert.equal(a.result.mfn_rate, "13%");
  const codes = a.result.classification_numbers.map((c: any) => c.code);
  assert.ok(codes.includes("8712.00.00.12"));
});

test("6-digit and 4-digit prefix lookups", () => {
  const six: any = e.lookupTariffCode({ code: "0901.21" });
  assert.equal(six.match_type, "prefix");
  const items = six.tariff_items ?? six.matches;
  assert.ok(items.some((i: any) => i.code === "0901.21.00"));
  const four: any = e.lookupTariffCode({ code: "3208" });
  assert.equal(four.match_type, "prefix");
  assert.equal(four.matched_heading.code, "32.08");
  assert.ok(four.total_tariff_items >= 4);
  assert.ok(four.tariff_items.every((i: any) => i.code.startsWith("3208")));
  const dotted: any = e.lookupTariffCode({ code: "32.08" });
  assert.equal(dotted.total_tariff_items, four.total_tariff_items);
});

test("hierarchical description: 'Other' rows carry their parent context", () => {
  const a: any = e.lookupTariffCode({ code: "0101.29.00.90" });
  assert.equal(a.result.description, "Other");
  assert.equal(a.result.full_description, "Live horses, asses, mules and hinnies. - Horses: - Other - Other");
  const b: any = e.lookupTariffCode({ code: "3208.90.90" });
  assert.equal(b.result.description, "Other");
  assert.match(b.result.full_description, /^Paints and varnishes .* - Other - Other$/);
  assert.deepEqual(b.result.hierarchy.map((h: any) => h.code), ["32.08", "3208.90"]);
});

test("keyword search: paint, coffee, bicycle, steel", () => {
  for (const [q, prefix] of [["paint", "32"], ["coffee", "0901"], ["bicycle", "8712"], ["steel", "72"]] as const) {
    const r: any = e.searchTariffs({ query: q, limit: 10 });
    assert.ok(r.results.length > 0, q + " should return results");
    const hit = r.results.some((x: any) => x.code.replace(/\D/g, "").startsWith(prefix) || x.full_description.toLowerCase().includes(q));
    assert.ok(hit, q + " results should be relevant");
  }
  const paint: any = e.searchTariffs({ query: "paint", chapter: 32, limit: 10 });
  assert.ok(paint.results.every((x: any) => x.code.startsWith("32")));
  const bike: any = e.searchTariffs({ query: "bicycle", limit: 10 });
  assert.ok(bike.results.some((x: any) => x.code.startsWith("8712")));
  const coffee: any = e.searchTariffs({ query: "coffee roasted", limit: 10 });
  assert.ok(coffee.results.some((x: any) => x.code.startsWith("0901.2")));
});

test("search filters: duty-free only and agreement", () => {
  const r: any = e.searchTariffs({ query: "steel", duty_free_only: true, limit: 50 });
  assert.ok(r.results.length > 0);
  assert.ok(r.results.every((x: any) => x.mfn_rate === "Free"));
  const g: any = e.searchTariffs({ query: "paint", agreement: "GPT", chapter: 32, limit: 20 });
  assert.ok(g.results.length > 0);
  assert.ok(g.results.every((x: any) => x.agreement_rate && x.agreement_rate.rate !== null));
});

test("duty estimation: ad valorem, Free, specific/compound, N/A", () => {
  const adv: any = e.estimateDuty({ code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "China" });
  assert.equal(adv.treatment_applied.treatment, "MFN");
  assert.equal(adv.treatment_applied.estimated_duty_cad, 65);

  const us: any = e.estimateDuty({ code: "3208.90.90", customs_value_cad: 1000, origin_country: "USA", treatment: "CUSMA" });
  assert.equal(us.treatment_applied.treatment, "UST");
  assert.equal(us.treatment_applied.rate, "Free");
  assert.equal(us.treatment_applied.estimated_duty_cad, 0);

  const free: any = e.estimateDuty({ code: "0901.21.00", customs_value_cad: 250, origin_country: "Vietnam" });
  assert.equal(free.mfn.rate, "Free");
  assert.equal(free.treatment_applied.estimated_duty_cad, 0);

  const spec: any = e.estimateDuty({ code: "0105.94.10.11", customs_value_cad: 1000 });
  assert.equal(spec.mfn.rate, "2.82¢/kg");
  assert.equal(spec.mfn.rate_type, "specific_or_compound");
  assert.equal(spec.mfn.estimated_duty_cad, null);

  const comp: any = e.estimateDuty({ code: "0105.11.22", customs_value_cad: 1000, compare_all: true });
  assert.equal(comp.mfn.rate, "238% but not less than 30.80¢ each");
  assert.equal(comp.mfn.estimated_duty_cad, null);
  assert.equal(comp.all_treatments.length, 27);

  const na: any = e.estimateDuty({ code: "9898.00.00", customs_value_cad: 100 });
  assert.equal(na.mfn.rate, "N/A");
  assert.equal(na.mfn.estimated_duty_cad, null);
});

test("duty estimation: origin country preferential options and eligibility warnings", () => {
  const vn: any = e.estimateDuty({ code: "3208.90.90.20", customs_value_cad: 2000, origin_country: "Vietnam" });
  const cptpt = vn.preferential_options.find((o: any) => o.treatment === "CPTPT");
  assert.ok(cptpt, "Vietnam is a CPTPP party");
  const uk: any = e.estimateDuty({ code: "3208.90.90.20", customs_value_cad: 2000, origin_country: "GB", treatment: "CEUT" });
  assert.ok(uk.warnings && uk.warnings.length === 1);
  const ru: any = e.estimateDuty({ code: "3208.90.90.20", customs_value_cad: 1000, origin_country: "Russia" });
  assert.equal(ru.treatment_applied.treatment, "GT");
  assert.equal(ru.treatment_applied.rate, "35%");
  assert.equal(ru.treatment_applied.estimated_duty_cad, 350);
});

test("errors are structured", () => {
  assert.equal(dispatch(e, "lookup_tariff_code", { code: "abc" }).error?.code, "INVALID_CODE");
  assert.equal(dispatch(e, "lookup_tariff_code", { code: "9999.99.99.11" }).error?.code, "NOT_FOUND");
  assert.equal(dispatch(e, "estimate_duty", { code: "3208", customs_value_cad: 10 }).error?.code, "AMBIGUOUS_CODE");
  assert.equal(dispatch(e, "estimate_duty", { code: "3208.90.90", customs_value_cad: 10, treatment: "XYZ" }).error?.code, "UNKNOWN_TREATMENT");
  assert.equal(dispatch(e, "estimate_duty", { code: "3208.90.90", customs_value_cad: 10, origin_country: "Atlantis" }).error?.code, "UNKNOWN_COUNTRY");
});

test("list_agreements returns all 27 treatments with names, and country eligibility", () => {
  const a: any = e.listAgreements();
  assert.equal(a.treatments.length, 27);
  const ust = a.treatments.find((t: any) => t.code === "UST");
  assert.equal(ust.name, "United States Tariff");
  const c: any = e.listAgreements({ country: "Mexico" });
  assert.deepEqual(c.country.eligible_treatments.map((t: any) => t.code), ["MFN", "MXT", "CPTPT"]);
});

test("rate parser", () => {
  assert.equal(parseRate("Free").kind, "free");
  assert.equal(parseRate("6.5%").ad_valorem_percent, 6.5);
  assert.equal(parseRate("3.32¢/kg").kind, "specific_or_compound");
  assert.equal(parseRate("5% but not less than 4.74¢/kg or more than 9.48¢/kg").kind, "specific_or_compound");
  assert.equal(parseRate("$22.05/tonne").kind, "specific_or_compound");
  assert.equal(parseRate(null).kind, "not_available");
});
