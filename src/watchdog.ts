import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AppConfig } from "./config.js";
import type { TelemetryDB } from "./telemetry-db.js";
import { getActiveVramTask } from "./vram-lock.js";

const execFileAsync = promisify(execFile);

const SAMPLE_INTERVAL_MS = 60_000;
const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const WATCHED_DAEMONS = ["ollama", "whisper-svc", "comfyui"] as const;

export class Watchdog {
  private timer: NodeJS.Timeout | undefined;
  private readonly cooldowns = new Map<string, number>();
  private hotGpuStreak = 0;
  private lastCronRunId = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly telemetry: TelemetryDB,
    private readonly pushText: (chatId: string, text: string) => Promise<void>,
  ) {}

  public start(): void {
    this.lastCronRunId = this.telemetry.getLatestCronRunId();
    console.log("[watchdog] started (interval=60s, cooldown=6h)");
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, SAMPLE_INTERVAL_MS);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async resolveAlertChatId(): Promise<string> {
    if (this.config.alertChatId) return this.config.alertChatId;
    try {
      const schedulesRaw = fs.readFileSync(
        path.join(this.config.projectRoot, "schedules.json"),
        "utf8",
      );
      const parsed = JSON.parse(schedulesRaw) as { defaultChatId?: string };
      if (parsed.defaultChatId) return parsed.defaultChatId;
    } catch {
      // ignore
    }
    try {
      const intelRaw = fs.readFileSync(
        path.join(this.config.dataDir, "intel_state.json"),
        "utf8",
      );
      const parsed = JSON.parse(intelRaw) as { targetChatId?: string };
      return parsed.targetChatId ?? "";
    } catch {
      return "";
    }
  }

  private async maybeAlert(key: string, message: string): Promise<void> {
    const now = Date.now();
    const last = this.cooldowns.get(key) ?? 0;
    if (now - last < ALERT_COOLDOWN_MS) return;
    this.cooldowns.set(key, now);

    console.warn(`[watchdog][alert:${key}] ${message}`);
    const chatId = await this.resolveAlertChatId();
    if (!chatId) return;

    try {
      await this.pushText(chatId, `🚨 **系统告警 [${key}]**\n${message}`);
      this.telemetry.recordTrace({
        chatId,
        kind: "alert",
        inputPreview: key,
        outputPreview: message,
        status: "ok",
      });
    } catch (err) {
      console.error("[watchdog] failed to send alert:", err);
    }
  }

  private async sampleGpu(): Promise<{
    memMib: number;
    utilPct: number;
    tempC: number;
    powerW: number;
  }> {
    try {
      const { stdout } = await execFileAsync(
        "nvidia-smi",
        [
          "--query-gpu=memory.used,utilization.gpu,temperature.gpu,power.draw",
          "--format=csv,noheader,nounits",
        ],
        { timeout: 5000 },
      );
      const parts = stdout
        .trim()
        .split("\n")[0]
        .split(",")
        .map((s) => Number(s.trim()));
      return {
        memMib: Number.isFinite(parts[0]) ? parts[0] : 0,
        utilPct: Number.isFinite(parts[1]) ? parts[1] : 0,
        tempC: Number.isFinite(parts[2]) ? parts[2] : 0,
        powerW: Number.isFinite(parts[3]) ? parts[3] : 0,
      };
    } catch {
      return { memMib: 0, utilPct: 0, tempC: 0, powerW: 0 };
    }
  }

  private sampleDiskFreeGb(): number {
    try {
      const st = fs.statfsSync(this.config.projectRoot);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      return Number((freeBytes / 1024 ** 3).toFixed(2));
    } catch {
      return -1;
    }
  }

  private async checkServices(): Promise<void> {
    for (const svc of WATCHED_DAEMONS) {
      let state = "inactive";
      try {
        const { stdout } = await execFileAsync("systemctl", ["--user", "is-active", svc], {
          timeout: 3000,
        });
        state = stdout.trim() || "inactive";
      } catch (err) {
        const stdout = (err as { stdout?: string })?.stdout;
        state = stdout?.trim() || "inactive";
      }
      if (state !== "active") {
        await this.maybeAlert(
          `service:${svc}`,
          `守护进程 \`${svc}\` 状态异常：\`${state}\`，请检查 \`journalctl --user -u ${svc}\``,
        );
      }
    }
  }

  private async checkFailedCrons(): Promise<void> {
    const failed = this.telemetry.getFailedCronRunsAfter(this.lastCronRunId);
    const maxId = this.telemetry.getLatestCronRunId();
    this.lastCronRunId = Math.max(this.lastCronRunId, maxId);
    for (const row of failed) {
      const jobId = String(row.job_id ?? "unknown");
      await this.maybeAlert(
        `cron:${jobId}`,
        `定时任务 \`${jobId}\` 执行失败：${String(row.summary_or_error ?? "").slice(0, 300)}`,
      );
    }
  }

  private async tick(): Promise<void> {
    try {
      const gpu = await this.sampleGpu();
      const ramUsedMib = Math.round((os.totalmem() - os.freemem()) / (1024 * 1024));
      const diskFreeGb = this.sampleDiskFreeGb();

      this.telemetry.recordHostSnapshot({
        gpuMemMib: gpu.memMib,
        gpuUtilPct: gpu.utilPct,
        gpuTempC: gpu.tempC,
        gpuPowerW: gpu.powerW,
        ramUsedMib,
        diskFreeGb,
        vramLockedBy: getActiveVramTask(),
      });

      if (diskFreeGb >= 0 && diskFreeGb < 15) {
        await this.maybeAlert("disk:low", `NVMe 磁盘剩余空间仅 **${diskFreeGb} GB**（低于 15 GB 阈值）`);
      }

      if (gpu.tempC > 89) {
        this.hotGpuStreak++;
        if (this.hotGpuStreak >= 3) {
          await this.maybeAlert(
            "gpu:hot",
            `RTX 2080 Ti 连续 ${this.hotGpuStreak} 分钟温度超过 89°C（当前 **${gpu.tempC}°C**），请检查散热`,
          );
        }
      } else {
        this.hotGpuStreak = 0;
      }

      await this.checkServices();
      await this.checkFailedCrons();
    } catch (err) {
      console.error("[watchdog] tick failed:", err);
    }
  }
}
