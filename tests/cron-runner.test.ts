import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CronRunner, matchesCron } from "../src/cron-runner.js";
import { TelemetryDB } from "../src/telemetry-db.js";
import type { AppConfig } from "../src/config.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeConfig(root: string): AppConfig {
  return {
    feishuAppId: "",
    feishuAppSecret: "",
    feishuAllowedOpenIds: new Set(),
    ollamaBaseUrl: "http://127.0.0.1:11434",
    ollamaChatModel: "qwen3:8b",
    ollamaEmbedModel: "bge-m3",
    defaultBrainMode: "auto",
    deepseekWorkhorseModel: "deepseek-flash",
    deepseekThinkModel: "deepseek-v4-pro",
    geminiModel: "gemini-2.5-pro",
    privacyForceLocalTags: new Set(),
    privacyLocalOnlyTools: new Set(),
    projectRoot: root,
    workspaceDir: path.join(root, "workspace"),
    dataDir: path.join(root, "data"),
    brainNotesDir: path.join(root, "data", "notes"),
    telemetryDbPath: path.join(root, "data", "telemetry.db"),
    dashboardPort: 3100,
    dashboardHosts: [],
    alertChatId: "",
    whisperBaseUrl: "http://127.0.0.1:8765",
    intelCron: "30 8 * * *",
    comfyuiBaseUrl: "http://127.0.0.1:8188",
  };
}

describe("CronRunner (generic schedules.json scheduler)", () => {
  it("matches standard 5-field cron expressions", () => {
    const d = new Date(2026, 11, 24, 9, 0, 0);
    expect(matchesCron("0 9 * * *", d)).toBe(true);
    expect(matchesCron("30 9 * * *", d)).toBe(false);
    expect(matchesCron("0 */3 * * *", d)).toBe(true);
  });

  it("loads schedules.json, runs script jobs, pushes output, skips NO_CHANGE, and records telemetry", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cron-runner-test-"));
    tmpDirs.push(dir);
    await fs.mkdir(path.join(dir, "scripts"), { recursive: true });
    await fs.mkdir(path.join(dir, "data"), { recursive: true });

    await fs.writeFile(
      path.join(dir, "scripts", "echo.mjs"),
      'console.log("hello from fake skill");\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(dir, "scripts", "noop.mjs"),
      'console.log("NO_CHANGE");\n',
      "utf8",
    );

    await fs.writeFile(
      path.join(dir, "schedules.json"),
      JSON.stringify({
        version: 1,
        defaultChatId: "oc_test_chat",
        jobs: [
          {
            id: "fake-echo",
            skill: "fake-echo",
            cron: "0 9 * * *",
            enabled: true,
            mode: "script",
            command: ["node", "scripts/echo.mjs"],
            pushResult: true,
          },
          {
            id: "fake-noop",
            skill: "fake-noop",
            cron: "0 10 * * *",
            enabled: true,
            mode: "script",
            command: ["node", "scripts/noop.mjs"],
            pushResult: true,
          },
        ],
      }),
      "utf8",
    );

    const cfg = makeConfig(dir);
    const telemetry = new TelemetryDB(cfg.telemetryDbPath);
    const pushed: Array<{ chatId: string; text: string }> = [];
    const runner = new CronRunner(
      cfg,
      async (chatId, text) => {
        pushed.push({ chatId, text });
      },
      telemetry,
    );

    try {
      const list = await runner.listJobs();
      expect(list.defaultChatId).toBe("oc_test_chat");
      expect(list.jobs).toHaveLength(2);

      const r1 = await runner.runNow("fake-echo");
      expect(r1.status).toBe("ok");
      expect(r1.pushed).toBe(true);
      expect(r1.output).toBe("hello from fake skill");
      expect(pushed).toEqual([{ chatId: "oc_test_chat", text: "hello from fake skill" }]);

      const r2 = await runner.runNow("fake-noop");
      expect(r2.status).toBe("ok");
      expect(r2.skippedNoChange).toBe(true);
      expect(r2.pushed).toBe(false);
      expect(pushed).toHaveLength(1);

      const runs = telemetry.getCronRuns(10);
      expect(runs).toHaveLength(2);
      expect(runs[0].status).toBe("ok");
    } finally {
      runner.stop();
      telemetry.close();
    }
  });
});
