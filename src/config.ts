import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

export type BrainMode = "auto" | "local" | "deepseek" | "think" | "gemini";

export interface AppConfig {
  feishuAppId: string;
  feishuAppSecret: string;
  feishuAllowedOpenIds: Set<string>;
  ollamaBaseUrl: string;
  ollamaChatModel: string;
  ollamaEmbedModel: string;
  defaultBrainMode: BrainMode;
  deepseekWorkhorseModel: string;
  deepseekThinkModel: string;
  geminiModel: string;
  privacyForceLocalTags: Set<string>;
  privacyLocalOnlyTools: Set<string>;
  projectRoot: string;
  workspaceDir: string;
  dataDir: string;
  brainNotesDir: string;
  telemetryDbPath: string;
  dashboardPort: number;
  dashboardHosts: string[];
  dashboardPublicUrl: string;
  alertChatId: string;
  whisperBaseUrl: string;
  intelCron: string;
  paperCron: string;
  comfyuiBaseUrl: string;
}

function parseBrainMode(raw: string | undefined): BrainMode {
  const v = (raw ?? "auto").trim().toLowerCase();
  if (v === "local" || v === "deepseek" || v === "think" || v === "gemini" || v === "auto") {
    return v;
  }
  return "auto";
}

function parseCsvSet(raw: string | undefined): Set<string> {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return new Set();
  return new Set(
    trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function loadConfig(): AppConfig {
  const feishuAppId = (process.env.FEISHU_APP_ID ?? "").trim();
  const feishuAppSecret = (process.env.FEISHU_APP_SECRET ?? "").trim();
  const feishuAllowedOpenIds = parseCsvSet(process.env.FEISHU_ALLOWED_OPEN_IDS);

  const cwd = process.cwd();
  const projectRoot = path.resolve(process.env.AGENT_PROJECT_ROOT ?? cwd);
  const dataDir = path.resolve(process.env.AGENT_DATA_DIR ?? path.join(projectRoot, "data"));
  const workspaceDir = path.resolve(
    process.env.AGENT_WORKSPACE_DIR ?? path.join(projectRoot, "workspace"),
  );
  const brainNotesDir = path.resolve(process.env.BRAIN_NOTES_DIR ?? path.join(dataDir, "notes"));
  const telemetryDbPath = path.resolve(
    process.env.TELEMETRY_DB_PATH ?? path.join(dataDir, "telemetry.db"),
  );
  const dashboardPort = Number(process.env.DASHBOARD_PORT ?? 3100) || 3100;
  const dashboardHosts = Array.from(parseCsvSet(process.env.DASHBOARD_HOSTS));
  const dashboardPublicUrl = (
    process.env.DASHBOARD_PUBLIC_URL?.trim() ||
    `http://${dashboardHosts[0] ?? "127.0.0.1"}:${dashboardPort}`
  ).replace(/\/+$/, "");
  const alertChatId = (process.env.ALERT_CHAT_ID ?? "").trim();

  // 兼容旧配置若填了 deepseek-chat，自动规范化为 Pi 1.11 / DeepSeek API 现行模型 ID
  const rawDs = (process.env.DEEPSEEK_MODEL ?? "deepseek-flash").trim();
  const deepseekWorkhorseModel = rawDs === "deepseek-chat" ? "deepseek-flash" : rawDs;
  const rawThink = (process.env.DEEPSEEK_THINK_MODEL ?? "deepseek-v4-pro").trim();
  const deepseekThinkModel = rawThink === "deepseek-reasoner" ? "deepseek-v4-pro" : rawThink;

  return {
    feishuAppId,
    feishuAppSecret,
    feishuAllowedOpenIds,
    ollamaBaseUrl: (process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, ""),
    ollamaChatModel: (process.env.OLLAMA_CHAT_MODEL ?? "qwen3:8b").trim(),
    ollamaEmbedModel: (process.env.OLLAMA_EMBED_MODEL ?? "bge-m3").trim(),
    defaultBrainMode: parseBrainMode(process.env.DEFAULT_BRAIN_MODE),
    deepseekWorkhorseModel,
    deepseekThinkModel,
    geminiModel: (process.env.GEMINI_MODEL ?? "gemini-pro-latest").trim(),
    // 预留隐私红线扩展能力：命中指定标签（如 #private）或指定工具结果时强制锁死本地模型不出网
    privacyForceLocalTags: parseCsvSet(process.env.PRIVACY_FORCE_LOCAL_TAGS),
    privacyLocalOnlyTools: parseCsvSet(process.env.PRIVACY_LOCAL_ONLY_TOOLS),
    projectRoot,
    workspaceDir,
    dataDir,
    brainNotesDir,
    telemetryDbPath,
    dashboardPort,
    dashboardHosts,
    dashboardPublicUrl,
    alertChatId,
    whisperBaseUrl: (process.env.WHISPER_BASE_URL ?? "http://127.0.0.1:8765").replace(/\/+$/, ""),
    intelCron: (process.env.INTEL_CRON ?? "30 8 * * *").trim(),
    paperCron: (process.env.PAPER_CRON ?? "0 9 * * *").trim(),
    comfyuiBaseUrl: (process.env.COMFYUI_BASE_URL ?? "http://127.0.0.1:8188").replace(/\/+$/, ""),
  };
}
