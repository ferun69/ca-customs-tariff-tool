#!/usr/bin/env node
/**
 * Build all four official SQLite datasets used by the unified MCP server.
 *
 *   node scripts/build_all.mjs              # tariff from local CBSA files; download missing secondary sources
 *   node scripts/build_all.mjs --download   # also refresh CBSA / HTS / recalls / sanctions sources
 *
 * The Canadian Customs Tariff index is required. Secondary datasets (US HTS,
 * Canada recalls, Canadian sanctions) are built independently: a transient
 * download failure is recorded in data/build-status.json and does not fail
 * the overall build, so the MCP server can still start and report health.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = join(ROOT, "data");
const download = process.argv.includes("--download") || process.env.FORCE_REFRESH === "1";
const allowSecondaryFailure = process.env.ALLOW_SECONDARY_DATA_FAILURE !== "0";

mkdirSync(DATA, { recursive: true });

function run(label, command, args, extraEnv = {}) {
  const started = Date.now();
  console.error("==> " + label + ": " + command + " " + args.join(" "));
  const res = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
  const ms = Date.now() - started;
  const ok = res.status === 0;
  if (!ok) console.error("!! " + label + " failed with exit " + (res.status ?? "null") + " after " + ms + "ms");
  else console.error("==> " + label + " finished in " + ms + "ms");
  return { ok, status: res.status, ms, error: ok ? null : (res.error ? String(res.error.message ?? res.error) : "exit " + res.status) };
}

const tariffArgs = ["scripts/build_data.py"];
if (download) tariffArgs.push("--download");
const tariff = run("Canadian Customs Tariff", "python3", tariffArgs);
if (!tariff.ok || !existsSync(join(DATA, "tariff.sqlite"))) {
  console.error("Canadian Customs Tariff index is required.");
  process.exit(tariff.status || 1);
}

const htsArgs = ["scripts/build_hts.py"];
if (download || !existsSync(join(DATA, "raw", "hts.json"))) htsArgs.push("--download");
const hts = run("US HTS", "python3", htsArgs);

const recalls = run("Canada recalls", process.execPath, ["scripts/build_recalls.mjs", ...(download ? ["--force"] : [])]);

const sanctionsArgs = ["scripts/build_sanctions.py"];
if (download) sanctionsArgs.push("--download");
const sanctions = run("Canadian sanctions", "python3", sanctionsArgs);

const status = {
  built_at: new Date().toISOString(),
  download,
  datasets: {
    tariff: { ok: tariff.ok && existsSync(join(DATA, "tariff.sqlite")), ms: tariff.ms, error: tariff.error },
    hts: { ok: hts.ok && existsSync(join(DATA, "hts.sqlite")), ms: hts.ms, error: hts.error },
    recalls: { ok: recalls.ok && existsSync(join(DATA, "recalls.sqlite")), ms: recalls.ms, error: recalls.error },
    sanctions: { ok: sanctions.ok && existsSync(join(DATA, "sanctions.sqlite")), ms: sanctions.ms, error: sanctions.error },
  },
};
writeFileSync(join(DATA, "build-status.json"), JSON.stringify(status, null, 2) + "\n");
console.error(JSON.stringify(status, null, 2));

const secondaryFailed = ["hts", "recalls", "sanctions"].filter((k) => !status.datasets[k].ok);
if (secondaryFailed.length && !allowSecondaryFailure) {
  console.error("Secondary dataset build failed: " + secondaryFailed.join(", "));
  process.exit(1);
}
if (secondaryFailed.length) {
  console.error("Continuing with missing secondary datasets: " + secondaryFailed.join(", "));
}
