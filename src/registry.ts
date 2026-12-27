/**
 * Lazy, read-only access to the four official SQLite datasets.
 * A missing secondary database does not prevent the MCP server from starting.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TariffEngine, ToolError as TariffToolError } from "./engine.js";
import { TOOL_DEFS as TARIFF_TOOL_DEFS, TOOL_NAMES as TARIFF_TOOL_NAMES, dispatch as dispatchTariff } from "./tools.js";
import { HtsEngine, ToolError as HtsToolError } from "./hts/engine.js";
import { TOOL_DEFS as HTS_TOOL_DEFS, TOOL_NAMES as HTS_TOOL_NAMES, dispatch as dispatchHts } from "./hts/tools.js";
import { RecallEngine, ToolError as RecallToolError } from "./recalls/engine.js";
import { TOOL_DEFS as RECALL_TOOL_DEFS, TOOL_NAMES as RECALL_TOOL_NAMES, dispatch as dispatchRecalls } from "./recalls/tools.js";
import { SanctionsEngine, ToolError as SanctionsToolError } from "./sanctions/engine.js";
import { TOOL_DEFS as SANCTIONS_TOOL_DEFS, TOOL_NAMES as SANCTIONS_TOOL_NAMES, dispatch as dispatchSanctions } from "./sanctions/tools.js";

export const VERSION = "3.0.0";
export const SERVER_NAME = "canadian-customs-tariff";

export const ALL_TOOL_NAMES = [
  ...TARIFF_TOOL_NAMES,
  ...HTS_TOOL_NAMES,
  ...RECALL_TOOL_NAMES,
  ...SANCTIONS_TOOL_NAMES,
] as const;
export type UnifiedToolName = (typeof ALL_TOOL_NAMES)[number];

export const ALL_TOOL_DEFS: Record<string, { title: string; description: string; schema: Record<string, any> }> = {
  ...TARIFF_TOOL_DEFS,
  ...HTS_TOOL_DEFS,
  ...RECALL_TOOL_DEFS,
  ...SANCTIONS_TOOL_DEFS,
};

const TARIFF_SET = new Set<string>(TARIFF_TOOL_NAMES);
const HTS_SET = new Set<string>(HTS_TOOL_NAMES);
const RECALL_SET = new Set<string>(RECALL_TOOL_NAMES);
const SANCTIONS_SET = new Set<string>(SANCTIONS_TOOL_NAMES);

export interface DispatchResult { ok: boolean; data?: any; error?: { code: string; message: string; details?: unknown } }

type DatasetKey = "tariff" | "hts" | "recalls" | "sanctions";

interface DatasetStatus {
  status: "ok" | "missing" | "error";
  path: string;
  record_count: number | null;
  error?: string;
  [key: string]: unknown;
}

function dataDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [join(here, "..", "data"), join(here, "..", "..", "data"), join(process.cwd(), "data")]) {
    if (existsSync(c)) return c;
  }
  return join(process.cwd(), "data");
}

function dbPath(envName: string, file: string): string {
  if (process.env[envName]) return resolve(process.env[envName]!);
  const dir = dataDir();
  const candidate = join(dir, file);
  if (existsSync(candidate)) return candidate;
  return join(process.cwd(), "data", file);
}

function readBuildStatus(): Record<string, any> | null {
  const p = join(dataDir(), "build-status.json");
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

function isToolError(e: unknown): e is { code: string; message: string; details?: unknown } {
  return Boolean(e && typeof e === "object" && "code" in e && "message" in e && (
    e instanceof TariffToolError || e instanceof HtsToolError || e instanceof RecallToolError || e instanceof SanctionsToolError
    || (e as any).name === "ToolError"
  ));
}

export class DatasetRegistry {
  private tariff: TariffEngine | null = null;
  private hts: HtsEngine | null = null;
  private recalls: RecallEngine | null = null;
  private sanctions: SanctionsEngine | null = null;
  private errors: Partial<Record<DatasetKey, string>> = {};

  tariffPath = dbPath("TARIFF_DB_PATH", "tariff.sqlite");
  htsPath = dbPath("HTS_DB_PATH", "hts.sqlite");
  recallsPath = dbPath("RECALLS_DB_PATH", "recalls.sqlite");
  sanctionsPath = dbPath("SANCTIONS_DB_PATH", "sanctions.sqlite");

  getTariff(): TariffEngine {
    if (this.tariff) return this.tariff;
    try {
      this.tariff = new TariffEngine(this.tariffPath);
      delete this.errors.tariff;
      return this.tariff;
    } catch (e: any) {
      this.errors.tariff = String(e?.message ?? e);
      throw e;
    }
  }

  getHts(): HtsEngine {
    if (this.hts) return this.hts;
    try {
      this.hts = new HtsEngine(this.htsPath);
      delete this.errors.hts;
      return this.hts;
    } catch (e: any) {
      this.errors.hts = String(e?.message ?? e);
      throw e;
    }
  }

  getRecalls(): RecallEngine {
    if (this.recalls) return this.recalls;
    try {
      this.recalls = new RecallEngine(this.recallsPath);
      delete this.errors.recalls;
      return this.recalls;
    } catch (e: any) {
      this.errors.recalls = String(e?.message ?? e);
      throw e;
    }
  }

  getSanctions(): SanctionsEngine {
    if (this.sanctions) return this.sanctions;
    try {
      this.sanctions = new SanctionsEngine(this.sanctionsPath);
      delete this.errors.sanctions;
      return this.sanctions;
    } catch (e: any) {
      this.errors.sanctions = String(e?.message ?? e);
      throw e;
    }
  }

  private probe(key: DatasetKey, path: string, opener: () => DatasetStatus): DatasetStatus {
    if (!existsSync(path)) {
      return { status: "missing", path, record_count: null, error: "SQLite index not found. Run npm run build:data." };
    }
    try {
      return opener();
    } catch (e: any) {
      return { status: "error", path, record_count: null, error: String(e?.message ?? e) };
    }
  }

  health() {
    const datasets = {
      tariff: this.probe("tariff", this.tariffPath, () => {
        const e = this.getTariff();
        const counts = (() => { try { return JSON.parse(e.meta.counts ?? "{}"); } catch { return {}; } })();
        return {
          status: "ok" as const,
          path: this.tariffPath,
          record_count: Number(e.meta.rows ?? counts.tariff_items_8digit ?? 0) || null,
          source: e.meta.source_edition ?? null,
          tariff_items_8digit: counts.tariff_items_8digit ?? null,
          classifications_10digit: counts.classifications_10digit ?? null,
        };
      }),
      hts: this.probe("hts", this.htsPath, () => {
        const e = this.getHts();
        return {
          status: "ok" as const,
          path: this.htsPath,
          record_count: Number(e.meta.row_count ?? 0) || null,
          source: e.meta.source_edition ?? null,
          ten_digit_count: Number(e.meta.ten_digit_count ?? 0) || null,
          hts_revision: e.meta.hts_revision ?? null,
        };
      }),
      recalls: this.probe("recalls", this.recallsPath, () => {
        const e = this.getRecalls();
        const info = e.datasetInfo();
        return {
          status: "ok" as const,
          path: this.recallsPath,
          record_count: info.record_count,
          active_count: info.active_count,
          archived_count: info.archived_count,
          dataset_last_updated: info.dataset_last_updated,
        };
      }),
      sanctions: this.probe("sanctions", this.sanctionsPath, () => {
        const e = this.getSanctions();
        return {
          status: "ok" as const,
          path: this.sanctionsPath,
          record_count: Number(e.meta.total_count ?? e.entriesById.size) || null,
          searchable_names: e.names.length,
          sema_count: Number(e.meta.sema_count ?? 0) || null,
          psc_count: Number(e.meta.psc_count ?? 0) || null,
        };
      }),
    };
    const ready = Object.values(datasets).filter((d) => d.status === "ok").length;
    let source: string | null = null;
    try { source = this.getTariff().meta.source_edition ?? null; } catch { source = null; }
    return {
      status: "ok",
      server: SERVER_NAME,
      version: VERSION,
      tools: ALL_TOOL_NAMES.length,
      source,
      datasets_ready: ready,
      datasets,
      build: readBuildStatus(),
    };
  }

  dispatch(tool: string, args: any): DispatchResult {
    try {
      if (TARIFF_SET.has(tool)) return dispatchTariff(this.getTariff(), tool, args);
      if (HTS_SET.has(tool)) return dispatchHts(this.getHts(), tool, args);
      if (RECALL_SET.has(tool)) return dispatchRecalls(this.getRecalls(), tool, args);
      if (SANCTIONS_SET.has(tool)) return dispatchSanctions(this.getSanctions(), tool, args);
      return { ok: false, error: { code: "UNKNOWN_TOOL", message: "Unknown tool '" + tool + "'. Valid: " + ALL_TOOL_NAMES.join(", ") } };
    } catch (e: any) {
      if (isToolError(e)) return { ok: false, error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) } };
      const missing = /not found|DATA_MISSING|no such file/i.test(String(e?.message ?? e));
      return { ok: false, error: { code: missing ? "DATA_MISSING" : "INTERNAL_ERROR", message: String(e?.message ?? e) } };
    }
  }

  close() {
    this.tariff?.close();
    this.hts?.close();
    this.recalls?.close();
    this.sanctions?.close();
  }
}
