import path from "node:path";
import { loadConfig } from "./config.js";
import { setVramLockFile } from "./vram-lock.js";
import { TelemetryDB } from "./telemetry-db.js";
import { GitManager } from "./git-manager.js";
import { PiSessionPool } from "./session-pool.js";
import { FeishuGateway } from "./feishu-gateway.js";
import { CronRunner } from "./cron-runner.js";
import { DashboardServer } from "./dashboard-server.js";
import { Watchdog } from "./watchdog.js";

async function main(): Promise<void> {
  const config = loadConfig();
  setVramLockFile(path.join(config.dataDir, "vram.lock.json"));

  const telemetry = new TelemetryDB(config.telemetryDbPath);
  const git = new GitManager(config.projectRoot, telemetry);

  try {
    const repo = await git.ensureRepo();
    console.log(
      repo.initialized
        ? `[git-evolution] initialized repo at ${config.projectRoot}`
        : `[git-evolution] using existing repo at ${config.projectRoot}`,
    );
  } catch (err) {
    console.error("[git-evolution] ensureRepo failed (non-fatal):", err);
  }

  const pool = new PiSessionPool(config, { telemetry, git });
  let gateway!: FeishuGateway;
  const cronRunner = new CronRunner(
    config,
    (chatId, text) => gateway.pushText(chatId, text),
    telemetry,
    (skillName, prompt) => pool.runIsolatedSkill(skillName, prompt),
  );
  gateway = new FeishuGateway(config, pool, telemetry, git, cronRunner);
  pool.setFileSender((chatId, p, caption) => gateway.sendLocalFile(chatId, p, caption));
  const dashboard = new DashboardServer(config, telemetry, git, cronRunner);
  const watchdog = new Watchdog(config, telemetry, (chatId, text) => gateway.pushText(chatId, text));

  console.log("[personal-agent] starting with config:", {
    projectRoot: config.projectRoot,
    ollamaBaseUrl: config.ollamaBaseUrl,
    ollamaChatModel: config.ollamaChatModel,
    ollamaEmbedModel: config.ollamaEmbedModel,
    whisperBaseUrl: config.whisperBaseUrl,
    schedulesPath: cronRunner.schedulesPath,
    dashboardPort: config.dashboardPort,
    defaultBrainMode: config.defaultBrainMode,
    deepseekWorkhorseModel: config.deepseekWorkhorseModel,
    deepseekThinkModel: config.deepseekThinkModel,
    geminiModel: config.geminiModel,
  });

  gateway.start();
  cronRunner.start();
  await dashboard.start();
  watchdog.start();

  const shutdown = (signal: string) => {
    console.log(`[personal-agent] received ${signal}, shutting down...`);
    watchdog.stop();
    dashboard.stop();
    cronRunner.stop();
    pool.disposeAll();
    telemetry.close();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[personal-agent] fatal startup error:", err);
  process.exit(1);
});
