import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TelemetryDB } from "../src/telemetry-db.js";

const tmpDirs: string[] = [];

async function makeTempDb(): Promise<TelemetryDB> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "telemetry-test-"));
  tmpDirs.push(dir);
  return new TelemetryDB(path.join(dir, "telemetry.db"));
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("TelemetryDB", () => {
  it("flags previous local Ollama trace as misroute when user manually overrides within 120s", () => {
    const db = new TelemetryDB(":memory:");
    try {
      const t1 = "2026-12-23T10:00:00.000Z";
      const t2 = "2026-12-23T10:01:00.000Z";

      const localId = db.recordTrace({
        ts: t1,
        chatId: "oc_1",
        kind: "chat",
        inputPreview: "分析一下这个架构缺陷",
        routedSlot: "local",
        physicalModel: "ollama/qwen3:8b",
        durationMs: 900,
        status: "ok",
      });

      db.recordTrace({
        ts: t2,
        chatId: "oc_1",
        kind: "chat",
        inputPreview: "分析一下这个架构缺陷",
        routedSlot: "think",
        physicalModel: "deepseek/deepseek-v4-pro:high",
        isManualOverride: true,
        costUsd: 0.02,
        durationMs: 4000,
        status: "ok",
      });

      const traces = db.getRecentTraces(10);
      const flagged = traces.find((r) => Number(r.id) === localId);
      expect(flagged?.misroute_flag).toBe(1);

      const sum = db.getSummary("2026-12-23T00:00:00.000Z");
      expect(sum.misroutes).toBe(1);
    } finally {
      db.close();
    }
  });

  it("computes localShare, costUsd, p50/p95, and tool stats accurately", async () => {
    const db = await makeTempDb();
    try {
      const baseMs = Date.parse("2026-12-23T12:00:00.000Z");
      const id1 = db.recordTrace({
        ts: new Date(baseMs).toISOString(),
        chatId: "c1",
        kind: "chat",
        physicalModel: "ollama/qwen3:8b",
        durationMs: 100,
        costUsd: 0,
        status: "ok",
      });
      db.recordTrace({
        ts: new Date(baseMs + 1000).toISOString(),
        chatId: "c1",
        kind: "chat",
        physicalModel: "ollama/qwen3:8b",
        durationMs: 200,
        costUsd: 0,
        status: "ok",
      });
      db.recordTrace({
        ts: new Date(baseMs + 2000).toISOString(),
        chatId: "c1",
        kind: "chat",
        physicalModel: "deepseek/deepseek-flash:low",
        durationMs: 300,
        costUsd: 0.015,
        status: "ok",
      });
      db.recordTrace({
        ts: new Date(baseMs + 3000).toISOString(),
        chatId: "c1",
        kind: "chat",
        physicalModel: "deepseek/deepseek-v4-pro:high",
        durationMs: 1000,
        costUsd: 0.035,
        status: "error",
        errorMsg: "timeout",
      });

      db.recordToolCalls(id1, [
        { ts: new Date(baseMs).toISOString(), toolName: "bash", durationMs: 50, isError: false },
        {
          ts: new Date(baseMs + 500).toISOString(),
          toolName: "bash",
          durationMs: 150,
          isError: true,
          errorPreview: "blocked",
        },
      ]);

      const sum = db.getSummary("2026-12-23T00:00:00.000Z");
      expect(sum.total).toBe(4);
      expect(sum.localShare).toBe(0.5);
      expect(sum.costUsd).toBeCloseTo(0.05, 6);
      expect(sum.p50Ms).toBe(200);
      expect(sum.p95Ms).toBe(1000);
      expect(sum.errors).toBe(1);

      const tools = db.getToolStats("2026-12-23T00:00:00.000Z");
      expect(tools).toHaveLength(1);
      expect(tools[0].toolName).toBe("bash");
      expect(tools[0].calls).toBe(2);
      expect(tools[0].errors).toBe(1);
      expect(tools[0].avgMs).toBe(100);
      expect(tools[0].lastError).toBe("blocked");
    } finally {
      db.close();
    }
  });

  it("prunes host_snapshots older than 7 days", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordHostSnapshot({
        ts: "2026-12-01T00:00:00.000Z",
        gpuMemMib: 100,
        gpuUtilPct: 0,
        gpuTempC: 40,
        gpuPowerW: 15,
        ramUsedMib: 2048,
        diskFreeGb: 100,
      });
      db.recordHostSnapshot({
        ts: "2026-12-23T12:00:00.000Z",
        gpuMemMib: 5000,
        gpuUtilPct: 80,
        gpuTempC: 70,
        gpuPowerW: 150,
        ramUsedMib: 8000,
        diskFreeGb: 95,
      });

      const series = db.getHostSeries("2026-01-01T00:00:00.000Z");
      expect(series).toHaveLength(1);
      expect(series[0].gpu_temp_c).toBe(70);
    } finally {
      db.close();
    }
  });
});
