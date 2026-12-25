import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AppConfig } from "./config.js";
import type { TelemetryDB } from "./telemetry-db.js";

const execFileAsync = promisify(execFile);

export interface CronJobConfig {
  id: string;
  skill: string;
  cron: string;
  enabled: boolean;
  description?: string;
  mode?: "script" | "agent";
  command?: string[];
  prompt?: string;
  targetChatId?: string;
  pushResult?: boolean;
  timeoutMs?: number;
}

export interface SchedulesFile {
  version: number;
  defaultChatId?: string;
  jobs: CronJobConfig[];
}

export interface CronRunResult {
  jobId: string;
  skill: string;
  status: "ok" | "error";
  output: string;
  durationMs: number;
  pushed: boolean;
  skippedNoChange?: boolean;
  error?: string;
}

export type AgentSkillRunner = (
  skillName: string,
  prompt?: string,
) => Promise<{ reply: string; durationMs?: number; costUsd?: number }>;

function matchCronField(expr: string, value: number): boolean {
  if (expr === "*") return true;
  for (const part of expr.split(",")) {
    if (part.startsWith("*/")) {
      const step = Number(part.slice(2));
      if (step > 0 && value % step === 0) return true;
    } else if (part.includes("-")) {
      const [a, b] = part.split("-").map(Number);
      if (!Number.isNaN(a) && !Number.isNaN(b) && value >= a && value <= b) return true;
    } else if (Number(part) === value) {
      return true;
    }
  }
  return false;
}

export function matchesCron(cronExpr: string, date: Date): boolean {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hour, dom, mon, dow] = parts;
  return (
    matchCronField(min, date.getMinutes()) &&
    matchCronField(hour, date.getHours()) &&
    matchCronField(dom, date.getDate()) &&
    matchCronField(mon, date.getMonth() + 1) &&
    matchCronField(dow, date.getDay())
  );
}

/**
 * 通用声明式调度器：
 * - 每次 tick / 查询 / 试跑均动态读取 `<projectRoot>/schedules.json`，修改热生效无需重启。
 * - 支持 `script` 模式（执行 Skill 独立脚本）与 `agent` 模式（拉起隔离 Pi 会话执行 Skill）。
 * - 统一记录 `cron_runs` 遥测并支持按 `jobId` 防重入手动试跑。
 */
export class CronRunner {
  private timer: NodeJS.Timeout | undefined;
  private lastTriggeredMinute = "";
  private readonly runningJobs = new Set<string>();
  public readonly schedulesPath: string;

  constructor(
    private readonly config: AppConfig,
    private readonly pushText: (chatId: string, text: string) => Promise<void>,
    private readonly telemetry?: TelemetryDB,
    private readonly runAgentSkill?: AgentSkillRunner,
  ) {
    this.schedulesPath = path.join(config.projectRoot, "schedules.json");
  }

  public async loadSchedules(): Promise<SchedulesFile> {
    try {
      const raw = await fs.readFile(this.schedulesPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SchedulesFile>;
      return {
        version: typeof parsed.version === "number" ? parsed.version : 1,
        defaultChatId: typeof parsed.defaultChatId === "string" ? parsed.defaultChatId : undefined,
        jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
      };
    } catch {
      return { version: 1, jobs: [] };
    }
  }

  public async listJobs(): Promise<{ defaultChatId?: string; jobs: Array<CronJobConfig & { running: boolean }> }> {
    const file = await this.loadSchedules();
    return {
      defaultChatId: file.defaultChatId,
      jobs: file.jobs.map((j) => ({ ...j, running: this.runningJobs.has(j.id) })),
    };
  }

  public async bindDefaultChat(chatId: string): Promise<void> {
    const file = await this.loadSchedules();
    file.defaultChatId = chatId;
    await fs.mkdir(path.dirname(this.schedulesPath), { recursive: true });
    await fs.writeFile(this.schedulesPath, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  }

  private async resolveTargetChatId(job: CronJobConfig, file: SchedulesFile): Promise<string> {
    if (job.targetChatId) return job.targetChatId;
    if (file.defaultChatId) return file.defaultChatId;
    if (this.config.alertChatId) return this.config.alertChatId;
    try {
      const raw = await fs.readFile(path.join(this.config.dataDir, "intel_state.json"), "utf8");
      const parsed = JSON.parse(raw) as { targetChatId?: string };
      return parsed.targetChatId ?? "";
    } catch {
      return "";
    }
  }

  public async runNow(
    jobId: string,
    opts: { push?: boolean } = {},
  ): Promise<CronRunResult> {
    const file = await this.loadSchedules();
    const job = file.jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new Error(`未在 schedules.json 中找到定时任务: ${jobId}`);
    }
    if (this.runningJobs.has(job.id)) {
      throw new Error(`定时任务 ${job.id} 正在运行中，请稍后再试`);
    }
    return this.executeJob(job, file, opts.push !== false);
  }

  private async executeJob(
    job: CronJobConfig,
    file: SchedulesFile,
    allowPush: boolean,
  ): Promise<CronRunResult> {
    this.runningJobs.add(job.id);
    const startedAt = new Date().toISOString();
    const t0 = Date.now();

    try {
      const mode = job.mode ?? (job.command && job.command.length > 0 ? "script" : "agent");
      let output = "";

      if (mode === "script") {
        if (!job.command || job.command.length === 0) {
          throw new Error(`任务 ${job.id} 配置为 script 模式但缺少 command`);
        }
        const [bin, ...args] = job.command;
        const { stdout } = await execFileAsync(bin, args, {
          cwd: this.config.projectRoot,
          timeout: job.timeoutMs ?? 180_000,
          maxBuffer: 4 * 1024 * 1024,
          env: {
            ...process.env,
            AGENT_PROJECT_ROOT: this.config.projectRoot,
            AGENT_DATA_DIR: this.config.dataDir,
            BRAIN_NOTES_DIR: this.config.brainNotesDir,
            OLLAMA_BASE_URL: this.config.ollamaBaseUrl,
            OLLAMA_CHAT_MODEL: this.config.ollamaChatModel,
            WHISPER_BASE_URL: this.config.whisperBaseUrl,
            COMFYUI_BASE_URL: this.config.comfyuiBaseUrl,
          },
        });
        output = stdout.trim();
      } else {
        if (!this.runAgentSkill) {
          throw new Error(`任务 ${job.id} 配置为 agent 模式，但未注入 AgentSkillRunner`);
        }
        const res = await this.runAgentSkill(job.skill, job.prompt);
        output = res.reply.trim();
      }

      const durationMs = Date.now() - t0;
      const isNoChange = output === "NO_CHANGE";
      let pushed = false;

      if (allowPush && job.pushResult !== false && output && !isNoChange) {
        const chatId = await this.resolveTargetChatId(job, file);
        if (chatId) {
          await this.pushText(chatId, output);
          pushed = true;
        }
      }

      const summaryPreview = isNoChange
        ? "NO_CHANGE"
        : output.replace(/\s+/g, " ").slice(0, 180);

      this.telemetry?.recordCronRun({
        jobId: job.id,
        skillName: job.skill,
        startedAt,
        durationMs,
        status: "ok",
        summaryOrError: summaryPreview,
      });

      return {
        jobId: job.id,
        skill: job.skill,
        status: "ok",
        output,
        durationMs,
        pushed,
        skippedNoChange: isNoChange,
      };
    } catch (err) {
      const durationMs = Date.now() - t0;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.telemetry?.recordCronRun({
        jobId: job.id,
        skillName: job.skill,
        startedAt,
        durationMs,
        status: "error",
        summaryOrError: errMsg.slice(0, 500),
      });
      return {
        jobId: job.id,
        skill: job.skill,
        status: "error",
        output: "",
        durationMs,
        pushed: false,
        error: errMsg,
      };
    } finally {
      this.runningJobs.delete(job.id);
    }
  }

  public start(): void {
    console.log(`[cron] generic scheduler started (${this.schedulesPath})`);
    this.timer = setInterval(() => {
      void this.tick();
    }, 30_000);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async tick(): Promise<void> {
    const now = new Date();
    const minuteKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`;
    if (minuteKey === this.lastTriggeredMinute) return;
    this.lastTriggeredMinute = minuteKey;

    const file = await this.loadSchedules();
    for (const job of file.jobs) {
      if (!job.enabled) continue;
      if (!matchesCron(job.cron, now)) continue;
      if (this.runningJobs.has(job.id)) continue;
      console.log(`[cron] triggering job=${job.id} skill=${job.skill}`);
      void this.executeJob(job, file, true);
    }
  }
}
