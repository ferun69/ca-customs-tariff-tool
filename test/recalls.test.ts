import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { RecallEngine } from "../src/recalls/engine.js";
import { dispatch } from "../src/recalls/tools.js";

let e: RecallEngine;
before(() => { e = new RecallEngine(); });
after(() => e.close());

test("recall dataset has the official record count and a last-updated date", () => {
  const info = e.datasetInfo();
  assert.ok(info.record_count >= 30000, "expected tens of thousands of recalls, got " + info.record_count);
  assert.equal(info.record_count, info.active_count + info.archived_count);
  assert.match(String(info.dataset_last_updated), /^\d{4}-\d{2}-\d{2}$/);
});

test("get_recall returns the known CFIA Listeria cheese recall 83051", () => {
  const a: any = e.getRecall({ id: "83051" });
  assert.equal(a.result.id, "83051");
  assert.match(a.result.title, /Fromage au Village/i);
  assert.equal(a.result.organization, "CFIA");
  assert.equal(a.result.issue, "Listeria");
});

test("search_recalls finds Listeria cheese and supports agency filters", () => {
  const s: any = e.searchRecalls({ query: "Listeria Fromage", agency: "CFIA", limit: 10 });
  assert.ok(s.results.some((r: any) => r.id === "83051"));
  const byNid: any = e.searchRecalls({ query: "83051" });
  assert.equal(byNid.results[0].id, "83051");
});

test("recent_recalls returns newest-first records from the last 30 days", () => {
  const r: any = e.recentRecalls({ days: 30, limit: 10 });
  assert.ok(r.total >= 1);
  for (let i = 1; i < r.results.length; i++) {
    assert.ok(String(r.results[i - 1].last_updated) >= String(r.results[i].last_updated));
  }
});

test("check_product_recall batch matches known products and flags unknowns", () => {
  const r: any = e.checkProductRecall({
    products: ["Fromage au Village", "Baby Toys Xylophone", "zzzz-not-a-real-product-xyz-999"],
  });
  assert.equal(r.item_count, 3);
  assert.equal(r.items[0].matched, true);
  assert.ok(r.items[0].matches.some((m: any) => m.id === "83051"));
  assert.equal(r.items[2].matched, false);
});

test("recall_stats includes agency counts and 30-day total", () => {
  const s: any = e.recallStats();
  assert.equal(s.total, e.datasetInfo().record_count);
  assert.ok(s.by_agency.some((a: any) => a.organization === "CFIA" && a.count > 1000));
});

test("unknown agency is a structured error", () => {
  const r = dispatch(e, "search_recalls", { query: "cheese", agency: "Not A Real Agency XYZ" });
  assert.equal(r.ok, false);
  assert.equal(r.error?.code, "UNKNOWN_AGENCY");
});
