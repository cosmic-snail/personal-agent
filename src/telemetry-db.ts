import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (filePath: string) => SqliteDatabase;
};

export interface TraceInput {
  ts?: string;
  chatId: string;
  kind: string;
  inputPreview?: string;
  outputPreview?: string;
  routedSlot?: string;
  physicalModel?: string;
  routeReason?: string;
  promptTokens?: number;
  completionTokens?: number;
  costUsd?: number;
  durationMs?: number;
  isManualOverride?: boolean;
  status: "ok" | "error";
  errorMsg?: string;
}

export interface ToolCallInput {
  ts?: string;
  toolName: string;
  durationMs?: number | null;
  isError?: boolean;
  errorPreview?: string;
}

export interface CronRunInput {
  jobId: string;
  skillName: string;
  startedAt: string;
  durationMs: number;
  status: "ok" | "error";
  summaryOrError?: string;
}

export interface CommitInput {
  commitHash: string;
  ts: string;
  authorTrigger: string;
  changedFiles: string[];
  summary: string;
}

export interface HostSnapshotInput {
  ts?: string;
  gpuMemMib: number;
  gpuUtilPct: number;
  gpuTempC: number;
  gpuPowerW: number;
  ramUsedMib: number;
  diskFreeGb: number;
  vramLockedBy?: string | null;
}

export interface TelemetrySummary {
  total: number;
  byModel: Array<{ model: string; count: number; costUsd: number }>;
  localShare: number;
  costUsd: number;
  p50Ms: number;
  p95Ms: number;
  errors: number;
  misroutes: number;
}

export interface ToolStat {
  toolName: string;
  calls: number;
  errors: number;
  errorRate: number;
  avgMs: number | null;
  lastError: string | null;
}

const MAX_PREVIEW = 2000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function clip(s: string | undefined, max = MAX_PREVIEW): string {
  if (!s) return "";
  return s.length > max ? s.slice(0, max) : s;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

/**
 * 基于 Node 22 原生 node:sqlite 的轻量遥测存储（data/telemetry.db，WAL 模式）
 */
export class TelemetryDB {
  private readonly db: SqliteDatabase;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;

      CREATE TABLE IF NOT EXISTS traces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        input_preview TEXT,
        output_preview TEXT,
        routed_slot TEXT,
        physical_model TEXT,
        route_reason TEXT,
        prompt_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0,
        duration_ms INTEGER DEFAULT 0,
        is_manual_override INTEGER DEFAULT 0,
        misroute_flag INTEGER DEFAULT 0,
        status TEXT NOT NULL,
        error_msg TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_traces_ts ON traces(ts);
      CREATE INDEX IF NOT EXISTS idx_traces_chat_ts ON traces(chat_id, ts);

      CREATE TABLE IF NOT EXISTS tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id INTEGER,
        ts TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        duration_ms INTEGER,
        is_error INTEGER DEFAULT 0,
        error_preview TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tool_calls_trace ON tool_calls(trace_id);

      CREATE TABLE IF NOT EXISTS cron_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        skill_name TEXT NOT NULL,
        started_at TEXT NOT NULL,
        duration_ms INTEGER DEFAULT 0,
        status TEXT NOT NULL,
        summary_or_error TEXT
      );

      CREATE TABLE IF NOT EXISTS evolution_commits (
        commit_hash TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        author_trigger TEXT,
        changed_files TEXT,
        summary TEXT
      );

      CREATE TABLE IF NOT EXISTS host_snapshots (
        ts TEXT NOT NULL,
        gpu_mem_mib REAL,
        gpu_util_pct REAL,
        gpu_temp_c REAL,
        gpu_power_w REAL,
        ram_used_mib REAL,
        disk_free_gb REAL,
        vram_locked_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_host_ts ON host_snapshots(ts);
    `);
  }

  public recordTrace(t: TraceInput): number {
    const ts = t.ts ?? new Date().toISOString();
    const isManual = t.isManualOverride ? 1 : 0;

    // 误判检测：用户在本地 8B 回复后 120s 内手动 /ds 或 /think 升级重问 → 标记上一条本地回复为 misroute_flag=1
    if (isManual && (t.routedSlot === "workhorse" || t.routedSlot === "think")) {
      const cutoffIso = new Date(Date.parse(ts) - 120_000).toISOString();
      const prev = this.db
        .prepare(
          `SELECT id FROM traces
           WHERE chat_id = ? AND kind = 'chat' AND physical_model LIKE 'ollama/%'
             AND ts >= ? AND ts <= ?
           ORDER BY ts DESC, id DESC LIMIT 1`,
        )
        .get(t.chatId, cutoffIso, ts);
      if (prev && typeof prev.id === "number") {
        this.db.prepare(`UPDATE traces SET misroute_flag = 1 WHERE id = ?`).run(prev.id);
      }
    }

    const res = this.db
      .prepare(
        `INSERT INTO traces (
          ts, chat_id, kind, input_preview, output_preview, routed_slot,
          physical_model, route_reason, prompt_tokens, completion_tokens,
          cost_usd, duration_ms, is_manual_override, misroute_flag, status, error_msg
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        ts,
        t.chatId,
        t.kind,
        clip(t.inputPreview),
        clip(t.outputPreview),
        t.routedSlot ?? "",
        t.physicalModel ?? "",
        clip(t.routeReason, 500),
        Math.round(t.promptTokens ?? 0),
        Math.round(t.completionTokens ?? 0),
        Number(t.costUsd ?? 0),
        Math.round(t.durationMs ?? 0),
        isManual,
        t.status,
        clip(t.errorMsg, 1000),
      );
    return Number(res.lastInsertRowid);
  }

  public recordToolCalls(traceId: number, items: ToolCallInput[]): void {
    if (items.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO tool_calls (trace_id, ts, tool_name, duration_ms, is_error, error_preview)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const item of items) {
      stmt.run(
        traceId,
        item.ts ?? new Date().toISOString(),
        item.toolName,
        item.durationMs ?? null,
        item.isError ? 1 : 0,
        clip(item.errorPreview, 500),
      );
    }
  }

  public recordCronRun(r: CronRunInput): number {
    const res = this.db
      .prepare(
        `INSERT INTO cron_runs (job_id, skill_name, started_at, duration_ms, status, summary_or_error)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.jobId,
        r.skillName,
        r.startedAt,
        Math.round(r.durationMs),
        r.status,
        clip(r.summaryOrError, 1000),
      );
    return Number(res.lastInsertRowid);
  }

  public recordCommit(c: CommitInput): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO evolution_commits (commit_hash, ts, author_trigger, changed_files, summary)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        c.commitHash,
        c.ts,
        c.authorTrigger,
        JSON.stringify(c.changedFiles),
        clip(c.summary, 300),
      );
  }

  public recordHostSnapshot(s: HostSnapshotInput): void {
    const ts = s.ts ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO host_snapshots (
          ts, gpu_mem_mib, gpu_util_pct, gpu_temp_c, gpu_power_w, ram_used_mib, disk_free_gb, vram_locked_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        s.gpuMemMib,
        s.gpuUtilPct,
        s.gpuTempC,
        s.gpuPowerW,
        s.ramUsedMib,
        s.diskFreeGb,
        s.vramLockedBy ?? null,
      );
    const pruneCutoff = new Date(Date.parse(ts) - RETENTION_MS).toISOString();
    this.db.prepare(`DELETE FROM host_snapshots WHERE ts < ?`).run(pruneCutoff);
  }

  public getSummary(sinceIso: string): TelemetrySummary {
    const rows = this.db
      .prepare(
        `SELECT physical_model, cost_usd, duration_ms, status, misroute_flag
         FROM traces WHERE ts >= ?`,
      )
      .all(sinceIso);

    const byModelMap = new Map<string, { count: number; costUsd: number }>();
    const durations: number[] = [];
    let localCount = 0;
    let totalCost = 0;
    let errors = 0;
    let misroutes = 0;

    for (const row of rows) {
      const model = String(row.physical_model || "(none)");
      const cost = Number(row.cost_usd || 0);
      const dur = Number(row.duration_ms || 0);
      if (model.startsWith("ollama/")) localCount++;
      totalCost += cost;
      if (row.status === "error") errors++;
      if (Number(row.misroute_flag) === 1) misroutes++;
      if (dur > 0) durations.push(dur);

      const cur = byModelMap.get(model) ?? { count: 0, costUsd: 0 };
      cur.count++;
      cur.costUsd += cost;
      byModelMap.set(model, cur);
    }

    durations.sort((a, b) => a - b);
    const byModel = Array.from(byModelMap.entries())
      .map(([model, v]) => ({ model, count: v.count, costUsd: Number(v.costUsd.toFixed(6)) }))
      .sort((a, b) => b.count - a.count);

    const total = rows.length;
    return {
      total,
      byModel,
      localShare: total > 0 ? Number((localCount / total).toFixed(4)) : 0,
      costUsd: Number(totalCost.toFixed(6)),
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      errors,
      misroutes,
    };
  }

  public getRecentTraces(limit = 50): Array<Record<string, unknown>> {
    const safeLimit = Math.min(Math.max(Math.round(limit), 1), 500);
    return this.db
      .prepare(`SELECT * FROM traces ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(safeLimit);
  }

  public getToolStats(sinceIso: string): ToolStat[] {
    const rows = this.db
      .prepare(
        `SELECT tool_name, duration_ms, is_error, error_preview, ts
         FROM tool_calls WHERE ts >= ? ORDER BY ts DESC, id DESC`,
      )
      .all(sinceIso);

    const map = new Map<
      string,
      { calls: number; errors: number; durSum: number; durCount: number; lastError: string | null }
    >();

    for (const r of rows) {
      const name = String(r.tool_name);
      const cur = map.get(name) ?? { calls: 0, errors: 0, durSum: 0, durCount: 0, lastError: null };
      cur.calls++;
      if (Number(r.is_error) === 1) {
        cur.errors++;
        if (!cur.lastError && r.error_preview) cur.lastError = String(r.error_preview);
      }
      if (r.duration_ms !== null && r.duration_ms !== undefined) {
        cur.durSum += Number(r.duration_ms);
        cur.durCount++;
      }
      map.set(name, cur);
    }

    return Array.from(map.entries())
      .map(([toolName, v]) => ({
        toolName,
        calls: v.calls,
        errors: v.errors,
        errorRate: v.calls > 0 ? Number((v.errors / v.calls).toFixed(4)) : 0,
        avgMs: v.durCount > 0 ? Math.round(v.durSum / v.durCount) : null,
        lastError: v.lastError,
      }))
      .sort((a, b) => b.calls - a.calls);
  }

  public getHostSeries(sinceIso: string): Array<Record<string, unknown>> {
    return this.db
      .prepare(`SELECT * FROM host_snapshots WHERE ts >= ? ORDER BY ts ASC`)
      .all(sinceIso);
  }

  public getCronRuns(limit = 50): Array<Record<string, unknown>> {
    const safeLimit = Math.min(Math.max(Math.round(limit), 1), 200);
    return this.db
      .prepare(`SELECT * FROM cron_runs ORDER BY id DESC LIMIT ?`)
      .all(safeLimit);
  }

  public getFailedCronRunsAfter(afterId: number): Array<Record<string, unknown>> {
    return this.db
      .prepare(`SELECT * FROM cron_runs WHERE id > ? AND status = 'error' ORDER BY id ASC`)
      .all(afterId);
  }

  public getLatestCronRunId(): number {
    const row = this.db.prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM cron_runs`).get();
    return Number(row?.max_id ?? 0);
  }

  public getCommits(limit = 30): Array<Record<string, unknown>> {
    const safeLimit = Math.min(Math.max(Math.round(limit), 1), 200);
    return this.db
      .prepare(`SELECT * FROM evolution_commits ORDER BY ts DESC LIMIT ?`)
      .all(safeLimit);
  }

  public close(): void {
    this.db.close();
  }
}
