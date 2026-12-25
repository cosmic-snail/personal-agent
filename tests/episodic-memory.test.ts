import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { archiveEpisodeSummary, extractEpisodeTitle } from "../src/episodic-memory.js";
import { KnowledgeDB } from "../src/knowledge-db.js";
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

describe("Episodic Memory Archiver", () => {
  it("extracts a clean title from ## Goal section", () => {
    const title = extractEpisodeTitle(
      "## Goal\n1. **主线任务**：搭建大工校园网余额监控与 SSO 门户探测\n\n## Progress\n- done",
      "2026-12-24 16:55",
    );
    expect(title).toContain("主线任务");
    expect(title).toContain("校园网余额监控");
  });

  it("archives summary to episodes markdown and indexes into knowledge.db even when embed fails", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "episodic-test-"));
    tmpDirs.push(dir);
    const cfg = makeConfig(dir);

    const archived = await archiveEpisodeSummary({
      summary: "## Goal\n1. 打通 campus-sso 登录态并探测门户只读模块\n\n## Key Decisions\n- 使用 Playwright storageState 导出 TGC",
      chatId: "oc_demo",
      reason: "compact:manual",
      config: cfg,
      embed: async () => {
        throw new Error("ollama offline");
      },
    });

    expect(archived).not.toBeNull();
    expect(archived!.vectorIndexed).toBe(false);
    expect(archived!.filePath).toContain(path.join("notes", "episodes"));

    const md = await fs.readFile(archived!.filePath, "utf8");
    expect(md).toContain("campus-sso");

    const db = new KnowledgeDB(path.join(cfg.dataDir, "knowledge.db"), async () => {
      throw new Error("ollama offline");
    });
    try {
      const search = await db.search("storageState", 5);
      expect(search.results).toHaveLength(1);
      expect(search.results[0].tags).toContain("episode");
      expect(search.results[0].matchedBy).toEqual(["fts"]);
    } finally {
      db.close();
    }
  });
});
