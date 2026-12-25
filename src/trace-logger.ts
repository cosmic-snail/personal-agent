import fs from "node:fs/promises";
import path from "node:path";

export type TraceKind = "chat" | "command" | "audio" | "file" | "image" | "video" | "push" | "error";

export interface InteractionTrace {
  ts: string;
  chatId: string;
  kind: TraceKind;
  input?: string;
  output?: string;
  model?: string;
  routeNote?: string;
  toolsCalled?: string[];
  durationMs?: number;
  status: "ok" | "error";
  error?: string;
}

/**
 * 轻量级交互轨迹收集器（append-only JSONL，按天切分存于 data/traces/YYYY-MM-DD.jsonl）
 * 记录真实路由模型、路由理由、工具调用链、耗时与报错，便于后续复盘与自进化（Dreaming/路由调优）。
 */
export class TraceLogger {
  private readonly tracesDir: string;

  constructor(dataDir: string) {
    this.tracesDir = path.join(dataDir, "traces");
  }

  public async log(entry: Omit<InteractionTrace, "ts"> & { ts?: string }): Promise<void> {
    const ts = entry.ts ?? new Date().toISOString();
    const day = ts.slice(0, 10);
    const record: InteractionTrace = {
      ...entry,
      ts,
      input: entry.input?.slice(0, 2000),
      output: entry.output?.slice(0, 2000),
      error: entry.error?.slice(0, 1000),
    };
    try {
      await fs.mkdir(this.tracesDir, { recursive: true });
      await fs.appendFile(
        path.join(this.tracesDir, `${day}.jsonl`),
        JSON.stringify(record) + "\n",
        "utf8",
      );
    } catch {
      // 轨迹落盘失败不影响主流程响应
    }
  }
}
