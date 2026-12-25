import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TraceLogger, type InteractionTrace } from "../src/trace-logger.js";

describe("Interaction Trace Logger", () => {
  it("appends structured JSONL trace records by date", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "trace-test-"));
    const logger = new TraceLogger(tmpDir);

    await logger.log({
      ts: "2026-12-23T10:00:00.000Z",
      chatId: "oc_test",
      kind: "chat",
      input: "帮我查一下状态",
      output: "一切正常",
      model: "ollama/qwen3:8b",
      routeNote: "本地默认",
      toolsCalled: ["server_status"],
      durationMs: 420,
      status: "ok",
    });

    const raw = await fs.readFile(path.join(tmpDir, "traces", "2026-12-23.jsonl"), "utf8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as InteractionTrace;
    expect(parsed.model).toBe("ollama/qwen3:8b");
    expect(parsed.toolsCalled).toEqual(["server_status"]);
    expect(parsed.durationMs).toBe(420);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
