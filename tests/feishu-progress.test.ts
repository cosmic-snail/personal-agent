import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildProgressCard,
  FeishuProgressTracker,
  summarizeToolArgs,
} from "../src/feishu-progress.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("FeishuProgressTracker", () => {
  it("builds valid Feishu Interactive Card JSON", () => {
    const raw = buildProgressCard("标题", "**内容**", "blue");
    const parsed = JSON.parse(raw);
    expect(parsed.config.wide_screen_mode).toBe(true);
    expect(parsed.header.template).toBe("blue");
    expect(parsed.header.title.content).toBe("标题");
    expect(parsed.elements[0].tag).toBe("markdown");
    expect(parsed.elements[0].content).toBe("**内容**");
  });

  it("summarizes tool args cleanly and redacts sensitive fields", () => {
    expect(
      summarizeToolArgs("bash", {
        command: "# comment line\ncurl -s https://example.com?token=abc12345&password=mysecret",
      }),
    ).toBe("curl -s https://example.com?token=***&password=***");
    expect(summarizeToolArgs("read", { path: "/tmp/screen.png" })).toBe("/tmp/screen.png");
    expect(
      summarizeToolArgs("codemode", {
        code: "return await tools.mcp__openalex__search_works({ search: 'RL' });",
      }),
    ).toBe("mcp__openalex__search_works");
  });

  it("sends no card for fast tasks completing before initialDelayMs", async () => {
    vi.useFakeTimers();
    const sendCard = vi.fn<(cardJson: string) => Promise<string | undefined>>(async () => "om_card_1");
    const patchCard = vi.fn<(messageId: string, cardJson: string) => Promise<void>>(async () => undefined);

    const tracker = new FeishuProgressTracker({
      initialDelayMs: 5000,
      updateIntervalMs: 6000,
      sendCard,
      patchCard,
    });
    tracker.start();
    await vi.advanceTimersByTimeAsync(2000);
    await tracker.finish("ok");
    await vi.advanceTimersByTimeAsync(10_000);

    expect(sendCard).not.toHaveBeenCalled();
    expect(patchCard).not.toHaveBeenCalled();
  });

  it("renders rich step timeline with command details and error hints, then finalizes green on ok", async () => {
    vi.useFakeTimers();
    const sendCard = vi.fn<(cardJson: string) => Promise<string | undefined>>(async () => "om_card_2");
    const patchCard = vi.fn<(messageId: string, cardJson: string) => Promise<void>>(async () => undefined);

    const tracker = new FeishuProgressTracker({
      initialDelayMs: 5000,
      updateIntervalMs: 6000,
      sendCard,
      patchCard,
    });
    tracker.start();
    const now = Date.now();
    tracker.update({
      phase: "tool_start",
      currentTool: "bash",
      currentDetail: "python3 /tmp/check.py",
      stepCount: 2,
      recentTools: ["read", "bash"],
      steps: [
        {
          seq: 1,
          toolName: "read",
          detail: "/tmp/screen.png",
          status: "ok",
          startedAt: now,
          durationMs: 300,
        },
        {
          seq: 2,
          toolName: "bash",
          detail: "python3 /tmp/check.py",
          status: "error",
          startedAt: now + 300,
          durationMs: 1200,
          errorHint: "ModuleNotFoundError: pyautogui",
        },
      ],
      elapsedMs: 1500,
      steeredCount: 1,
    });

    await vi.advanceTimersByTimeAsync(5000);
    expect(sendCard).toHaveBeenCalledTimes(1);
    const firstCard = JSON.parse(sendCard.mock.calls[0][0]);
    expect(firstCard.header.template).toBe("blue");
    expect(firstCard.elements[0].content).toContain("/tmp/screen.png");
    expect(firstCard.elements[0].content).toContain("python3 /tmp/check.py");
    expect(firstCard.elements[0].content).toContain("ModuleNotFoundError: pyautogui");
    expect(firstCard.elements[0].content).toContain("中途引导");

    await vi.advanceTimersByTimeAsync(6000);
    expect(patchCard).toHaveBeenCalledTimes(1);

    await tracker.finish("ok");
    expect(patchCard).toHaveBeenCalledTimes(2);
    const lastCard = JSON.parse(patchCard.mock.calls[1][1]);
    expect(lastCard.header.template).toBe("green");
    expect(lastCard.header.title.content).toContain("处理完成");

    await vi.advanceTimersByTimeAsync(15_000);
    expect(patchCard).toHaveBeenCalledTimes(2);
  });

  it("flushes card immediately and sends a prominent alert when urgent mid-turn note asks user to act", async () => {
    vi.useFakeTimers();
    const sendCard = vi.fn<(cardJson: string) => Promise<string | undefined>>(async () => "om_card_urgent");
    const patchCard = vi.fn<(messageId: string, cardJson: string) => Promise<void>>(async () => undefined);
    const sendUrgentAlert = vi.fn<(text: string) => Promise<void>>(async () => undefined);

    const tracker = new FeishuProgressTracker({
      initialDelayMs: 5000,
      updateIntervalMs: 6000,
      sendCard,
      patchCard,
      sendUrgentAlert,
    });
    tracker.start();
    const urgentInfo = {
      phase: "note" as const,
      latestNote: "请你现在去 Ubuntu 桌面完成登录并输入短信验证码。",
      urgentNote: true,
      stepCount: 1,
      recentTools: ["bash"],
      steps: [],
      elapsedMs: 300,
      steeredCount: 0,
    };
    tracker.update(urgentInfo);
    // 相同文案去重，不重复弹窗提醒
    tracker.update(urgentInfo);

    await Promise.resolve();
    expect(sendCard).toHaveBeenCalledTimes(1);
    expect(sendUrgentAlert).toHaveBeenCalledTimes(1);
    expect(sendUrgentAlert.mock.calls[0][0]).toContain("需要你配合操作");
    const card = JSON.parse(sendCard.mock.calls[0][0]);
    expect(card.elements[0].content).toContain("Ubuntu 桌面完成登录");
    await tracker.finish("ok");
  });

  it("swallows sendCard and patchCard errors without throwing", async () => {
    vi.useFakeTimers();
    const sendCard = vi.fn<(cardJson: string) => Promise<string | undefined>>(async () => {
      throw new Error("feishu rate limit");
    });
    const patchCard = vi.fn<(messageId: string, cardJson: string) => Promise<void>>(async () => {
      throw new Error("patch failed");
    });

    const tracker = new FeishuProgressTracker({
      initialDelayMs: 1000,
      updateIntervalMs: 1000,
      sendCard,
      patchCard,
    });
    tracker.start();
    await vi.advanceTimersByTimeAsync(1200);
    await expect(tracker.finish("error")).resolves.toBeUndefined();
    expect(sendCard).toHaveBeenCalledTimes(1);
  });
});
