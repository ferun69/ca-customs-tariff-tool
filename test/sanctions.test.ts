import { test } from "node:test";
import assert from "node:assert/strict";
import { SanctionsEngine } from "../src/sanctions/engine.js";
import { combinedScore, jaroWinkler, normalizeName } from "../src/sanctions/normalize.js";

const engine = new SanctionsEngine();

test("sanctions dataset contains both official source lists", () => {
  const stats = engine.sanctionsStats();
  assert.ok(stats.total_entries >= 5800, "expected thousands of SEMA entries");
  assert.equal(stats.by_source.sema.total, Number(engine.meta.sema_count));
  assert.ok(stats.by_source.psc.total >= 80, "expected Public Safety listed entities");
  assert.ok(stats.searchable_names > stats.total_entries);
});

test("exact individual match: Vladimir Putin", () => {
  const r = engine.screenEntity({ name: "Vladimir Putin", entity_type: "individual" });
  assert.notEqual(r.status, "clear");
  const hit = r.matches.find((m) => /putin/i.test(m.primary_name) && /vladimir/i.test(m.primary_name));
  assert.ok(hit, "Vladimir Putin should match the SEMA listing");
  assert.equal(hit!.list_source, "sema");
  assert.ok(hit!.match_score >= 0.9);
});

test("alias match: Wagner and Hamas", () => {
  const wagner = engine.screenEntity({ name: "Wagner" });
  assert.ok(wagner.matches.some((m) => /wagner/i.test(m.primary_name)));
  const hamas = engine.screenEntity({ name: "Hamas" });
  assert.ok(hamas.matches.some((m) => m.list_source === "psc" && /hamas/i.test(m.primary_name)));
});

test("fuzzy typo match still finds Putin", () => {
  const r = engine.screenEntity({ name: "Vladmir Putin", threshold: 0.78 });
  assert.ok(r.matches.some((m) => /putin/i.test(m.primary_name)));
  assert.ok(jaroWinkler(normalizeName("vladmir putin"), normalizeName("vladimir putin")) > 0.9);
  assert.ok(combinedScore("vladmir putin", "vladimir vladimirovich putin") >= 0.78);
});

test("clean non-match stays clear", () => {
  const r = engine.screenEntity({ name: "Zzqxv Nonexistent Trading Company 999" });
  assert.equal(r.status, "clear");
  assert.equal(r.matches.length, 0);
});

test("batch screening classifies matches and clear names", () => {
  const r = engine.batchScreenEntities({
    names: ["Wagner", "Al Qaida", "Zzqxv Nonexistent Trading Company 999"],
  });
  assert.equal(r.summary.screened, 3);
  assert.equal(r.results[2].status, "clear");
  assert.ok(r.summary.exact_match + r.summary.potential_match >= 2);
});

test("get_sanction_entry returns the full official record", () => {
  const screened = engine.screenEntity({ name: "Al Qaida", limit: 5 });
  const hit = screened.matches.find((m) => m.list_source === "psc" && /^al qaida$/i.test(m.primary_name)) ?? screened.matches[0];
  const rec = engine.getSanctionEntry({ entry_id: hit.entry_id });
  assert.equal(rec.entry_id, hit.entry_id);
  assert.ok(rec.primary_name);
  assert.ok(rec.official_url);
});

test("list_sanctions_regimes includes Russia and listed terrorist entities", () => {
  const r = engine.listSanctionsRegimes();
  assert.equal(r.sources.length, 2);
  assert.ok(r.regimes.some((g) => g.list_source === "sema" && /russia/i.test(g.regime) && g.total > 1000));
  assert.ok(r.regimes.some((g) => g.list_source === "psc" && g.total >= 80));
});
