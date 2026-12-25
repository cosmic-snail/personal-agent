import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeDB } from "../src/knowledge-db.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

// 纯合成确定性伪嵌入函数（按关键词出现生成固定 4 维向量）
function fakeEmbed(text: string): Promise<number[]> {
  const t = text.toLowerCase();
  return Promise.resolve([
    t.includes("crest") || t.includes("credit") || t.includes("信用") ? 1 : 0.05,
    t.includes("focalrl") || t.includes("horizon") ? 1 : 0.05,
    t.includes("语音") || t.includes("whisper") || t.includes("转写") ? 1 : 0.05,
    t.includes("video") || t.includes("视频") ? 1 : 0.05,
  ]);
}

describe("KnowledgeDB (SQLite FTS5 trigram + vector RRF)", () => {
  it("migrates idempotently from legacy brain_index.json and md files, and supports hybrid search", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kdb-test-"));
    tmpDirs.push(dir);
    const notesDir = path.join(dir, "notes");
    await fs.mkdir(path.join(notesDir, "2026-12-01"), { recursive: true });
    await fs.mkdir(path.join(notesDir, "2026-12-02"), { recursive: true });

    const crestPath = path.join(notesDir, "2026-12-01", "note-crest.md");
    await fs.writeFile(
      crestPath,
      '---\ntitle: "CREST Paper Notes"\ncreated_at: "2026-12-01T00:00:00Z"\ntags: ["rl"]\n---\n\n# CREST Paper Notes\n\nHierarchical credit assignment with CREST framework.\n',
      "utf8",
    );

    const focalPath = path.join(notesDir, "2026-12-02", "note-focal.md");
    await fs.writeFile(
      focalPath,
      '---\ntitle: "FocalRL Summary"\ncreated_at: "2026-12-02T00:00:00Z"\ntags: ["rl", "agent"]\n---\n\n# FocalRL Summary\n\nFocalRL tackles ultra long-horizon credit assignment.\n',
      "utf8",
    );

    const voicePath = path.join(notesDir, "2026-12-02", "note-voice.md");
    await fs.writeFile(
      voicePath,
      '---\ntitle: "语音转写备忘"\ncreated_at: "2026-12-02T01:00:00Z"\ntags: ["audio"]\n---\n\n# 语音转写备忘\n\n本地部署 Whisper 做语音转写服务。\n',
      "utf8",
    );

    const legacyIndexPath = path.join(dir, "brain_index.json");
    await fs.writeFile(
      legacyIndexPath,
      JSON.stringify([
        {
          id: "note-crest",
          title: "CREST Paper Notes",
          tags: ["rl"],
          filePath: crestPath,
          createdAt: "2026-12-01T00:00:00Z",
          preview: "CREST preview",
          embedding: [1, 0.05, 0.05, 0.05],
        },
      ]),
      "utf8",
    );

    const db = new KnowledgeDB(path.join(dir, "knowledge.db"), fakeEmbed);
    try {
      const m1 = await db.migrate(legacyIndexPath, notesDir);
      expect(m1.imported).toBe(3);
      expect(db.count()).toBe(3);

      // 二次 migrate 幂等，不产生重复
      const m2 = await db.migrate(legacyIndexPath, notesDir);
      expect(m2.imported).toBe(0);
      expect(db.count()).toBe(3);

      // 英文专有名词 CREST
      const rCrest = await db.search("CREST", 5);
      expect(rCrest.vectorOk).toBe(true);
      expect(rCrest.results[0].title).toBe("CREST Paper Notes");
      expect(rCrest.results[0].matchedBy).toContain("fts");

      // 英文专有名词 FocalRL
      const rFocal = await db.search("FocalRL", 5);
      expect(rFocal.results[0].title).toBe("FocalRL Summary");
      expect(rFocal.results[0].matchedBy).toContain("fts");

      // 两字中文词“语音”走 LIKE 补充命中
      const rVoice = await db.search("语音", 5);
      expect(rVoice.results[0].title).toBe("语音转写备忘");
      expect(rVoice.results[0].matchedBy).toContain("fts");
    } finally {
      db.close();
    }
  });

  it("falls back to FTS results when embedding throws", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kdb-fallback-"));
    tmpDirs.push(dir);
    const db = new KnowledgeDB(path.join(dir, "knowledge.db"), async () => {
      throw new Error("ollama offline");
    });
    try {
      db.upsert(
        {
          id: "n1",
          title: "CREST Test",
          tags: ["rl"],
          filePath: path.join(dir, "n1.md"),
          createdAt: "2026-12-03T00:00:00Z",
          content: "Details about CREST algorithm.",
        },
        null,
      );
      const res = await db.search("CREST", 5);
      expect(res.vectorOk).toBe(false);
      expect(res.results).toHaveLength(1);
      expect(res.results[0].id).toBe("n1");
      expect(res.results[0].matchedBy).toEqual(["fts"]);
    } finally {
      db.close();
    }
  });
});
