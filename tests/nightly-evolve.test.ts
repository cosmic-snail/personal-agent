import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TelemetryDB } from "../src/telemetry-db.js";
// @ts-expect-error ESM skill script module
import { extractSignals } from "../.agents/skills/nightly-evolve/scripts/extract-signals.mjs";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("nightly-evolve extractSignals", () => {
  it("returns empty arrays for an empty telemetry DB", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ne-empty-"));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "telemetry.db");
    const db = new TelemetryDB(dbPath);
    db.close();

    const sig = extractSignals(dbPath, 24);
    expect(sig.misroutes).toEqual([]);
    expect(sig.userCorrections).toEqual([]);
    expect(sig.toolErrors).toEqual([]);
    expect(sig.failedCrons).toEqual([]);
  });

  it("extracts misroutes with follow-up slot, corrections, toolErrors, and failedCrons", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ne-sig-"));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "telemetry.db");
    const db = new TelemetryDB(dbPath);

    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date(Date.now() - 30_000).toISOString();

    // 1. 本地回答后 30s 用户手动 /think，应标记 misroute 并关联目标槽位 think
    db.recordTrace({
      ts: t0,
      chatId: "oc_demo",
      kind: "chat",
      inputPreview: "帮我推导这个分布式一致性定理",
      outputPreview: "简短回答",
      routedSlot: "local",
      physicalModel: "ollama/qwen3:8b",
      status: "ok",
    });
    const tFollow = db.recordTrace({
      ts: t1,
      chatId: "oc_demo",
      kind: "chat",
      inputPreview: "以后回答请更简洁，格式用要点列表",
      outputPreview: "详细推导",
      routedSlot: "think",
      physicalModel: "deepseek/deepseek-v4-pro",
      isManualOverride: true,
      status: "ok",
    });

    // 2. 工具报错
    db.recordToolCalls(tFollow, [
      { toolName: "fake_tool", isError: true, errorPreview: "timeout after 5s" },
    ]);

    // 3. 定时任务失败
    db.recordCronRun({
      jobId: "fake-job",
      skillName: "fake-skill",
      startedAt: t1,
      durationMs: 1200,
      status: "error",
      summaryOrError: "HTTP 502",
    });

    db.close();

    const sig = extractSignals(dbPath, 24);
    expect(sig.misroutes).toHaveLength(1);
    expect(sig.misroutes[0].input).toContain("分布式一致性");
    expect(sig.misroutes[0].targetSlot).toBe("think");

    expect(sig.userCorrections.some((c: any) => c.input.includes("以后回答请更简洁"))).toBe(true);
    expect(sig.toolErrors).toHaveLength(1);
    expect(sig.toolErrors[0].toolName).toBe("fake_tool");
    expect(sig.toolErrors[0].errorCount).toBe(1);

    expect(sig.failedCrons).toHaveLength(1);
    expect(sig.failedCrons[0].jobId).toBe("fake-job");
  });
});
