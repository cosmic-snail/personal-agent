import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  decideRouteSlot,
  extractPromptOverride,
  inspectMessagesPayload,
  type AvailableProviders,
} from "../src/router.js";
import {
  INTENT_ANCHORS,
  loadLearnedAnchors,
  matchSemanticAnchor,
  SemanticIntentClassifier,
  type EmbeddedAnchor,
} from "../src/semantic-intent.js";

describe("Hybrid Brain v2 VirtualModel Router", () => {
  const allReady: AvailableProviders = { local: true, deepseek: true, gemini: true };
  const noGemini: AvailableProviders = { local: true, deepseek: true, gemini: false };

  it("parses /local, /ds, /think, and /gemini prefix overrides", () => {
    expect(extractPromptOverride("/think 推导一下一致性哈希的方差边界")).toEqual({
      overrideSlot: "think",
      cleanedPrompt: "推导一下一致性哈希的方差边界",
    });
    expect(extractPromptOverride("/ds 写一个快速排序")).toEqual({
      overrideSlot: "workhorse",
      cleanedPrompt: "写一个快速排序",
    });
    expect(extractPromptOverride("/local 记个笔记")).toEqual({
      overrideSlot: "local",
      cleanedPrompt: "记个笔记",
    });
  });

  it("routes casual & personal-assistant intents to local 2080 Ti", () => {
    const res = decideRouteSlot({
      reason: "user",
      mode: "auto",
      lastUserText: "帮我记住周五下午三点看牙医",
      estimatedTokens: 120,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: false,
      available: allReady,
      semanticMatch: { slot: "local", score: 0.79, matchedText: "帮我记一条闪念笔记" },
    });
    expect(res.slot).toBe("local");
  });

  it("routes deep architectural queries to think slot via bge-m3 semantic score", () => {
    const res = decideRouteSlot({
      reason: "user",
      mode: "auto",
      lastUserText: "从第一性原理权衡事件溯源与 CRUD 架构在高并发账务系统中的边界",
      estimatedTokens: 180,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: false,
      available: noGemini,
      semanticMatch: { slot: "think", score: 0.74, matchedText: "深度架构权衡" },
    });
    expect(res.slot).toBe("think");
  });

  it("takes over mid-turn (continuation) when tool fetches a large PDF/webpage (>3.2K tokens)", () => {
    const res = decideRouteSlot({
      reason: "continuation",
      mode: "auto",
      lastUserText: "读一下这篇文章",
      estimatedTokens: 4800,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: false,
      previousState: { turnSlot: "local", lastReasonNote: "首跳本地" },
      available: noGemini,
    });
    expect(res.slot).toBe("workhorse");
    expect(res.reasonNote).toContain("半途无缝接管");
  });

  it("maintains cross-turn cloud stickiness on short follow-ups when context is already large", () => {
    const res = decideRouteSlot({
      reason: "user",
      mode: "auto",
      lastUserText: "那第三节的消融实验结论是什么？",
      estimatedTokens: 5200,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: false,
      previousState: { turnSlot: "long_multimodal", lastReasonNote: "论文精读" },
      available: allReady,
    });
    expect(res.slot).toBe("long_multimodal");
    expect(res.reasonNote).toContain("高水位粘性");
  });

  it("avoids waking local Ollama when VRAM Lock is held by Phase 3 video generation", () => {
    const res = decideRouteSlot({
      reason: "user",
      mode: "auto",
      lastUserText: "你好，在吗",
      estimatedTokens: 50,
      hasImage: false,
      vramLocked: true,
      privacyLockedToLocal: false,
      available: noGemini,
    });
    expect(res.slot).toBe("workhorse");
    expect(res.reasonNote).toContain("VRAM Lock");
  });

  it("cascades on retry and honors privacy local-only tags", () => {
    const retryRes = decideRouteSlot({
      reason: "retry",
      mode: "auto",
      lastUserText: "test",
      estimatedTokens: 100,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: false,
      failedProvider: "ollama",
      available: noGemini,
    });
    expect(retryRes.slot).toBe("workhorse");

    const payload = inspectMessagesPayload(
      [{ role: "user", content: "记录银行卡备忘 #private 密码提示" }],
      new Set(["private"]),
      new Set(),
    );
    expect(payload.privacyLockedToLocal).toBe(true);
    const privRes = decideRouteSlot({
      reason: "user",
      mode: "auto",
      lastUserText: payload.lastUserText,
      estimatedTokens: 5000,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: payload.privacyLockedToLocal,
      available: allReady,
    });
    expect(privRes.slot).toBe("local");
  });

  it("matches semantic anchor vectors accurately by cosine similarity", () => {
    const anchors: EmbeddedAnchor[] = [
      { slot: "local", text: "记笔记", vector: [1, 0, 0] },
      { slot: "think", text: "架构推导", vector: [0, 1, 0] },
    ];
    const match = matchSemanticAnchor([0.1, 0.95, 0], anchors);
    expect(match?.slot).toBe("think");
    expect(match?.score).toBeGreaterThan(0.9);
  });

  it("routes Feishu/OpenAlex/Playwright MCP intents to workhorse slot", () => {
    const res = decideRouteSlot({
      reason: "user",
      mode: "auto",
      lastUserText: "帮我建一个飞书多维表格记录论文",
      estimatedTokens: 100,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: false,
      available: noGemini,
    });
    expect(res.slot).toBe("workhorse");
    expect(res.reasonNote).toContain("MCP");
  });

  it("loads valid learned anchors, filters invalid/duplicate entries, and hot-reloads on mtime change", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "learned-anchors-"));
    try {
      const anchorsPath = path.join(dir, "router_learned_anchors.json");
      await fs.writeFile(
        anchorsPath,
        JSON.stringify([
          { slot: "invalid_slot", text: "should be dropped" },
          { slot: "think", text: "  " },
          { slot: INTENT_ANCHORS[0].slot, text: INTENT_ANCHORS[0].text },
          { slot: "think", text: "推导强化学习优势估计方差" },
          { slot: "think", text: "推导强化学习优势估计方差" },
        ]),
        "utf8",
      );

      const loaded = loadLearnedAnchors(anchorsPath);
      expect(loaded).toEqual([{ slot: "think", text: "推导强化学习优势估计方差" }]);

      // 伪嵌入：命中自定义关键词返回 [0, 0, 1]
      const fakeEmbed = async (inputs: string[]) =>
        inputs.map((t) =>
          t.includes("自定义量子路由") ? [0, 0, 1] : [1, 0, 0],
        );
      const clf = new SemanticIntentClassifier("http://127.0.0.1:11434", "bge-m3", anchorsPath, fakeEmbed);

      const before = await clf.classify("请帮我分析自定义量子路由问题");
      expect(before?.slot).not.toBe("think");

      // 确保 mtimeMs 发生变化后触发热重载
      await new Promise((r) => setTimeout(r, 20));
      await fs.writeFile(
        anchorsPath,
        JSON.stringify([{ slot: "think", text: "自定义量子路由深度分析" }]),
        "utf8",
      );

      const after = await clf.classify("请帮我分析自定义量子路由问题");
      expect(after?.slot).toBe("think");
      expect(after?.score).toBeGreaterThan(0.99);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("routes direct compaction to local when <= 6000 tokens and to workhorse when > 6000 tokens", () => {
    const small = decideRouteSlot({
      reason: "direct",
      mode: "auto",
      lastUserText: "summarize",
      estimatedTokens: 4500,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: false,
      available: noGemini,
    });
    expect(small.slot).toBe("local");

    const large = decideRouteSlot({
      reason: "direct",
      mode: "auto",
      lastUserText: "summarize",
      estimatedTokens: 12000,
      hasImage: false,
      vramLocked: false,
      privacyLockedToLocal: false,
      available: noGemini,
    });
    expect(large.slot).toBe("workhorse");
    expect(large.reasonNote).toContain("防截断");
  });
});
