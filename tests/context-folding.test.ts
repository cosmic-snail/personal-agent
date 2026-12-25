import { describe, expect, it } from "vitest";
import { FOLDED_MARKER_PREFIX, foldOldToolResults } from "../src/context-folding.js";

describe("foldOldToolResults (Paradigm 2 post-turn tool folding)", () => {
  const bigOutput = "X".repeat(2500);
  const smallOutput = "ok: 42";

  it("does not fold anything when user turn count <= keepRecentUserTurns", () => {
    const msgs = [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: bigOutput }] },
      { role: "assistant", content: "done 1" },
      { role: "user", content: "turn 2" },
      { role: "toolResult", toolCallId: "c2", toolName: "read", isError: false, content: [{ type: "text", text: bigOutput }] },
    ];

    const res = foldOldToolResults(msgs, { keepRecentUserTurns: 2, maxChars: 600 });
    expect(res.foldedCount).toBe(0);
    expect(res.messages).toBe(msgs);
  });

  it("folds oversized old toolResults while preserving all user/assistant text, small toolResults, and recent 2 turns", () => {
    const msgs = [
      { role: "user", content: "查一下校园网登录脚本" },
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: `Error dump: ${bigOutput}` }],
      },
      {
        role: "toolResult",
        toolCallId: "c1b",
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: smallOutput }],
      },
      { role: "assistant", content: "校园网需要先过 CAS SSO 登录。" },
      // Turn 2 (protected)
      { role: "user", content: "看看 FocalRL 论文" },
      {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "brain_search",
        isError: false,
        content: [{ type: "text", text: `Recent search: ${bigOutput}` }],
      },
      { role: "assistant", content: "FocalRL 核心是局部动作修复。" },
      // Turn 3 (protected)
      { role: "user", content: "帮我翻译一句话" },
    ];

    const res = foldOldToolResults(msgs, { keepRecentUserTurns: 2, maxChars: 600 });
    expect(res.foldedCount).toBe(1);
    expect(res.savedChars).toBeGreaterThan(2000);

    // Turn 1 big toolResult folded, metadata preserved
    const folded = res.messages[2] as any;
    expect(folded.toolCallId).toBe("c1");
    expect(folded.toolName).toBe("bash");
    expect(folded.isError).toBe(true);
    expect(folded.content[0].text).toContain(FOLDED_MARKER_PREFIX);
    expect(folded.content[0].text).toContain("tool=bash (error)");

    // Turn 1 small toolResult & user/assistant messages untouched
    expect(res.messages[0]).toBe(msgs[0]);
    expect(res.messages[3]).toBe(msgs[3]);
    expect(res.messages[4]).toBe(msgs[4]);

    // Turn 2 big toolResult untouched (within recent 2 user turns)
    expect(res.messages[6]).toBe(msgs[6]);

    // Idempotent on second pass
    const second = foldOldToolResults(res.messages, { keepRecentUserTurns: 2, maxChars: 600 });
    expect(second.foldedCount).toBe(0);
  });

  it("replaces old user image blocks with placeholder while keeping text and recent 2-turn images intact", () => {
    const msgs = [
      // Turn 1 (older than recent 2 turns -> image should be omitted)
      {
        role: "user",
        content: [
          { type: "text", text: "这张截图报错怎么修？" },
          { type: "image", data: "A".repeat(2000), mimeType: "image/png" },
        ],
      },
      { role: "assistant", content: "这是依赖版本冲突。" },
      // Turn 2 (protected)
      {
        role: "user",
        content: [
          { type: "text", text: "再看这张新的" },
          { type: "image", data: "B".repeat(2000), mimeType: "image/jpeg" },
        ],
      },
      { role: "assistant", content: "已看到。" },
      // Turn 3 (protected)
      { role: "user", content: "好的，谢谢" },
    ];

    const res = foldOldToolResults(msgs, { keepRecentUserTurns: 2, maxChars: 600 });
    expect(res.foldedCount).toBe(1);
    expect(res.savedChars).toBeGreaterThan(1900);

    const turn1 = res.messages[0] as { role: string; content: Array<{ type: string; text?: string }> };
    expect(turn1.content[0]).toEqual({ type: "text", text: "这张截图报错怎么修？" });
    expect(turn1.content[1]).toEqual({ type: "text", text: "[历史图片已省略]" });

    // Turn 2 image remains untouched
    expect(res.messages[2]).toBe(msgs[2]);

    // Idempotent on second pass
    const second = foldOldToolResults(res.messages, { keepRecentUserTurns: 2, maxChars: 600 });
    expect(second.foldedCount).toBe(0);
  });
});
