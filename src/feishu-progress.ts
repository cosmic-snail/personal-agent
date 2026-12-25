export type CardTemplate = "blue" | "green" | "orange" | "red";

export interface ProgressStep {
  seq: number;
  toolName: string;
  detail: string;
  status: "running" | "ok" | "error";
  startedAt: number;
  durationMs?: number;
  errorHint?: string;
}

export interface AskProgressInfo {
  phase: "thinking" | "tool_start" | "tool_end" | "note";
  currentTool?: string;
  currentDetail?: string;
  latestNote?: string;
  urgentNote?: boolean;
  stepCount: number;
  recentTools: string[];
  steps: ProgressStep[];
  elapsedMs: number;
  steeredCount: number;
}

const SECRET_RE =
  /(password|passwd|pwd|secret|token|cookie|authorization|api[_-]?key)\s*[:=]\s*[^\s"'&;]+/gi;

export function redactSensitive(text: string): string {
  return text.replace(SECRET_RE, "$1=***");
}

function clipInline(raw: string, maxLen: number): string {
  const clean = redactSensitive(raw).replace(/[`\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const rec = args as Record<string, unknown>;
  const base = toolName.replace(/^sub:/, "");

  if (base === "bash" && typeof rec.command === "string") {
    const firstLine =
      rec.command
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#") && !l.startsWith("set -")) ?? rec.command;
    return clipInline(firstLine, 64);
  }
  if ((base === "read" || base === "write" || base === "edit") && typeof rec.path === "string") {
    const p = rec.path.trim();
    return p.length > 64 ? `…${p.slice(-63)}` : p;
  }
  if (base === "delegate_task" && typeof rec.goal === "string") {
    return clipInline(rec.goal, 64);
  }
  if (base === "codemode" && typeof rec.code === "string") {
    const mcpCalls = Array.from(rec.code.matchAll(/mcp__[a-zA-Z0-9_]+/g)).map((m) => m[0]);
    if (mcpCalls.length > 0) {
      return clipInline([...new Set(mcpCalls)].join(", "), 64);
    }
    const firstLine =
      rec.code
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("//")) ?? rec.code;
    return clipInline(firstLine, 64);
  }
  if ((base === "tool_search" || base === "brain_search") && typeof rec.query === "string") {
    return clipInline(rec.query, 64);
  }
  if (base === "brain_save" && typeof rec.title === "string") {
    return clipInline(rec.title, 64);
  }
  if (base === "brain_ingest_url" && typeof rec.url === "string") {
    return clipInline(rec.url, 64);
  }

  try {
    const json = JSON.stringify(args);
    if (!json || json === "{}") return "";
    return clipInline(json, 56);
  } catch {
    return "";
  }
}

export function summarizeToolError(result: unknown): string {
  if (!result) return "";
  if (typeof result === "string") return clipInline(result, 64);
  if (typeof result === "object") {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const text = content
        .filter((c) => c && typeof c === "object" && (c as { type?: string }).type === "text")
        .map((c) => String((c as { text?: unknown }).text ?? ""))
        .join(" ");
      return clipInline(text, 64);
    }
  }
  return "";
}

function formatStepLine(step: ProgressStep, nowMs: number): string {
  const icon = step.status === "ok" ? "✅" : step.status === "error" ? "❌" : "🔄";
  const durMs = step.durationMs ?? (step.status === "running" ? Math.max(0, nowMs - step.startedAt) : 0);
  const durLabel =
    step.status === "running"
      ? `运行 ${(durMs / 1000).toFixed(0)}s`
      : `${(durMs / 1000).toFixed(1)}s`;
  const detailPart = step.detail ? ` · \`${step.detail}\`` : "";
  const errPart = step.status === "error" && step.errorHint ? ` → ${step.errorHint}` : "";
  return `${step.seq}. ${icon} \`${step.toolName}\` (${durLabel})${detailPart}${errPart}`;
}

export function buildProgressCard(
  title: string,
  bodyMd: string,
  template: CardTemplate = "blue",
): string {
  return JSON.stringify({
    config: {
      wide_screen_mode: true,
    },
    header: {
      template,
      title: {
        tag: "plain_text",
        content: title,
      },
    },
    elements: [
      {
        tag: "markdown",
        content: bodyMd,
      },
    ],
  });
}

export interface FeishuProgressTrackerOptions {
  initialDelayMs?: number;
  updateIntervalMs?: number;
  sendCard: (cardJson: string) => Promise<string | undefined>;
  patchCard: (messageId: string, cardJson: string) => Promise<void>;
  sendUrgentAlert?: (text: string) => Promise<void>;
}

/**
 * 飞书长任务原地进度卡追踪器：
 * - 短任务（≤5s）静默零打扰；
 * - 超过 5s 自动发送一张卡片，随后每 ~6s 原地 patch 刷新实时执行轨迹（具体命令/文件/耗时/报错）；
 * - 所有 send/patch 异常静默吞掉，绝不干扰主任务流。
 */
export class FeishuProgressTracker {
  private readonly initialDelayMs: number;
  private readonly updateIntervalMs: number;
  private readonly startedAt = Date.now();
  private delayTimer: NodeJS.Timeout | undefined;
  private intervalTimer: NodeJS.Timeout | undefined;
  private cardMessageId: string | undefined;
  private sendInFlight = false;
  private finished = false;
  private lastUrgentNoteSent = "";
  private finalOutcome: "ok" | "aborted" | "error" | undefined;
  private latest: AskProgressInfo = {
    phase: "thinking",
    stepCount: 0,
    recentTools: [],
    steps: [],
    elapsedMs: 0,
    steeredCount: 0,
  };

  constructor(private readonly opts: FeishuProgressTrackerOptions) {
    this.initialDelayMs = opts.initialDelayMs ?? 5000;
    this.updateIntervalMs = opts.updateIntervalMs ?? 6000;
  }

  public start(): void {
    if (this.finished || this.delayTimer) return;
    this.delayTimer = setTimeout(() => {
      this.delayTimer = undefined;
      void this.ensureCardAndSchedule();
    }, this.initialDelayMs);
  }

  public update(info: AskProgressInfo): void {
    this.latest = {
      ...info,
      recentTools: [...info.recentTools],
      steps: info.steps.map((s) => ({ ...s })),
    };
    if (info.urgentNote && !this.finished) {
      this.flushNow();
      if (
        info.latestNote &&
        info.latestNote !== this.lastUrgentNoteSent &&
        this.opts.sendUrgentAlert
      ) {
        this.lastUrgentNoteSent = info.latestNote;
        void this.opts
          .sendUrgentAlert(`🔔 **需要你配合操作**\n${info.latestNote}`)
          .catch(() => undefined);
      }
    }
  }

  public flushNow(): void {
    if (this.finished) return;
    if (this.cardMessageId) {
      void this.safePatch(this.cardMessageId, this.renderRunningCard());
      return;
    }
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = undefined;
    }
    void this.ensureCardAndSchedule();
  }

  private renderRunningCard(): string {
    const now = Date.now();
    const elapsedSec = Math.max(1, Math.round((now - this.startedAt) / 1000));
    const currentLine = this.latest.currentTool
      ? `**当前动作**：🔄 \`${this.latest.currentTool}\`${this.latest.currentDetail ? ` · \`${this.latest.currentDetail}\`` : ""}`
      : "**当前动作**：🧠 正在思考/规划下一步…";

    const lines: string[] = [];
    if (this.latest.latestNote) {
      lines.push(`💬 **Agent 提示**：${this.latest.latestNote}`, "");
    }
    lines.push(currentLine);

    if (this.latest.steps.length > 0) {
      lines.push("", "**最近执行轨迹**：");
      for (const st of this.latest.steps.slice(-6)) {
        lines.push(formatStepLine(st, now));
      }
    } else if (this.latest.recentTools.length > 0) {
      lines.push(`最近工具：${this.latest.recentTools.map((t) => `\`${t}\``).join(" → ")}`);
    }

    if (this.latest.steeredCount > 0) {
      lines.push("", `🧭 已注入中途引导：**${this.latest.steeredCount}** 次`);
    }
    lines.push("", "💡 直接发消息可**中途引导**调整方向，或发 `/stop` 立即终止。");

    return buildProgressCard(
      `⏳ 正在处理长任务（已耗时 ${elapsedSec}s · 第 ${this.latest.stepCount} 步）`,
      lines.join("\n"),
      "blue",
    );
  }

  private renderFinalCard(outcome: "ok" | "aborted" | "error"): string {
    const now = Date.now();
    const elapsedSec = Math.max(1, Math.round((now - this.startedAt) / 1000));
    const trail =
      this.latest.steps.length > 0
        ? `\n\n**关键执行轨迹**：\n${this.latest.steps
            .slice(-4)
            .map((s) => formatStepLine(s, now))
            .join("\n")}`
        : this.latest.recentTools.length > 0
          ? `\n使用工具：${this.latest.recentTools.map((t) => `\`${t}\``).join(" → ")}`
          : "";

    if (outcome === "ok") {
      return buildProgressCard(
        `✅ 处理完成（耗时 ${elapsedSec}s · 共 ${this.latest.stepCount} 步）`,
        `最终结果已回复在下方。${trail}`,
        "green",
      );
    }
    if (outcome === "aborted") {
      return buildProgressCard(
        `⏹️ 任务已中止（耗时 ${elapsedSec}s · 共 ${this.latest.stepCount} 步）`,
        `已收到 \`/stop\` 指令并停止当前执行。${trail}`,
        "orange",
      );
    }
    return buildProgressCard(
      `❌ 处理中断（耗时 ${elapsedSec}s · 共 ${this.latest.stepCount} 步）`,
      `任务执行过程中遇到异常，详情见下方回复。${trail}`,
      "red",
    );
  }

  private async ensureCardAndSchedule(): Promise<void> {
    if (this.finished || this.cardMessageId || this.sendInFlight) return;
    this.sendInFlight = true;
    try {
      const msgId = await this.opts.sendCard(this.renderRunningCard());
      if (msgId) {
        this.cardMessageId = msgId;
      }
    } catch {
      // 忽略飞书发卡异常，不影响主任务
    } finally {
      this.sendInFlight = false;
    }

    if (this.finished) {
      if (this.cardMessageId && this.finalOutcome) {
        await this.safePatch(this.cardMessageId, this.renderFinalCard(this.finalOutcome));
      }
      return;
    }

    if (this.cardMessageId && !this.intervalTimer) {
      this.intervalTimer = setInterval(() => {
        if (this.finished || !this.cardMessageId) {
          this.clearTimers();
          return;
        }
        void this.safePatch(this.cardMessageId, this.renderRunningCard());
      }, this.updateIntervalMs);
    }
  }

  private async safePatch(messageId: string, cardJson: string): Promise<void> {
    try {
      await this.opts.patchCard(messageId, cardJson);
    } catch {
      // 忽略原地刷新失败（限频/权限/网络）
    }
  }

  private clearTimers(): void {
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
  }

  public async finish(outcome: "ok" | "aborted" | "error"): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.finalOutcome = outcome;
    this.clearTimers();
    if (this.cardMessageId) {
      await this.safePatch(this.cardMessageId, this.renderFinalCard(outcome));
    }
  }
}
