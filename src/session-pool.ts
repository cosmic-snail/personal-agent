import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AppConfig, BrainMode } from "./config.js";
import {
  decideRouteSlot,
  extractPromptOverride,
  inspectMessagesPayload,
  maybeClassifySemantic,
  type RouteSlot,
  type RouterBranchState,
} from "./router.js";
import { SemanticIntentClassifier } from "./semantic-intent.js";
import { isVramLocked } from "./vram-lock.js";
import { TraceLogger } from "./trace-logger.js";
import type { TelemetryDB, ToolCallInput } from "./telemetry-db.js";
import type { GitManager } from "./git-manager.js";
import safetyGateExtension from "./safety-gate.js";
import memoryContextExtension, { createMemoryContextExtension } from "./memory-context.js";
import contextFoldingExtension, { foldOldToolResults } from "./context-folding.js";
import {
  archiveEpisodeSummary,
  COMPACT_LEAN_GOAL_INSTRUCTION,
  createEpisodicArchiveExtension,
} from "./episodic-memory.js";
import {
  summarizeToolArgs,
  summarizeToolError,
  type AskProgressInfo,
  type ProgressStep,
} from "./feishu-progress.js";
import type { ImageContent } from "./feishu-image.js";
import { extractMp4Paths, type OutboundKind } from "./outbound-files.js";
import { createRemoteOpsTools } from "./extensions/remote-ops.js";
import { createSecondBrainTools } from "./extensions/second-brain.js";

export type { AskProgressInfo, ProgressStep };

const VIRTUAL_PROVIDER = "hybrid";
const VIRTUAL_MODEL_ID = "auto";

interface SubtaskStats {
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  toolCalls: ToolCallInput[];
}

interface SubtaskProgressEvent {
  toolName: string;
  phase: "tool_start" | "tool_end";
  detail?: string;
  isError?: boolean;
  durationMs?: number;
  errorHint?: string;
}

interface ChatEntry {
  chatId: string;
  session: AgentSession;
  mode: BrainMode;
  pendingOverride?: RouteSlot;
  lastRouteSlot: RouteSlot;
  lastRouteNote: string;
  busy: Promise<void>;
  isRunning: boolean;
  aborted: boolean;
  steeredCount: number;
  sentFilesThisTurn: Set<string>;
  activeSubsession?: AgentSession;
  onSubtaskProgress?: (ev: SubtaskProgressEvent) => void;
  subtaskStats: SubtaskStats;
}

export type FileSenderFn = (
  chatId: string,
  filePath: string,
  caption?: string,
) => Promise<{ kind: OutboundKind; fileName: string; absPath: string }>;

export interface SessionPoolDeps {
  telemetry?: TelemetryDB;
  git?: GitManager;
}

function extractTextFromMessage(msg: unknown): string {
  if (!msg || typeof msg !== "object") return "";
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export class PiSessionPool {
  private readonly sessions = new Map<string, ChatEntry>();
  private readonly classifier: SemanticIntentClassifier;
  public readonly trace: TraceLogger;
  private readonly telemetry?: TelemetryDB;
  private readonly git?: GitManager;
  private fileSender?: FileSenderFn;

  constructor(private readonly config: AppConfig, deps: SessionPoolDeps = {}) {
    this.classifier = new SemanticIntentClassifier(
      config.ollamaBaseUrl,
      config.ollamaEmbedModel,
      path.join(config.projectRoot, "memory", "router_learned_anchors.json"),
    );
    this.trace = new TraceLogger(config.dataDir);
    this.telemetry = deps.telemetry;
    this.git = deps.git;
  }

  public setFileSender(fn: FileSenderFn): void {
    this.fileSender = fn;
  }

  private resolveVisionModel(session: AgentSession) {
    const rt = session.modelRuntime;
    const available = rt.getAvailableSnapshot();
    const supportsImage = (m: { provider: string; input?: readonly string[] }) =>
      m.provider !== VIRTUAL_PROVIDER &&
      rt.hasConfiguredAuth(m.provider) &&
      Boolean(m.input?.includes("image"));

    // 优先使用已登录的 Google/Gemini 视觉模型
    const geminiPreferred =
      rt.getPhysicalModel("google", this.config.geminiModel) ??
      available.find((m) => m.provider === "google" && supportsImage(m));
    if (geminiPreferred && supportsImage(geminiPreferred)) {
      return geminiPreferred;
    }

    // 其次使用配置的主力 DeepSeek 模型（如 deepseek-flash）
    const dsPreferred = rt.getPhysicalModel("deepseek", this.config.deepseekWorkhorseModel);
    if (dsPreferred && supportsImage(dsPreferred)) {
      return dsPreferred;
    }

    // 兜底：任意已配置鉴权且支持 image 输入的非虚拟物理模型
    return available.find(supportsImage);
  }

  private resolvePhysicalForSlot(session: AgentSession, slot: RouteSlot, needsVision = false) {
    if (needsVision) {
      const visionModel = this.resolveVisionModel(session);
      if (!visionModel) {
        throw new Error("当前没有可用的看图模型（需要 deepseek-flash 或 Gemini）");
      }
      return { model: visionModel, thinkingLevel: "low" as const };
    }

    const rt = session.modelRuntime;
    const localModel = rt.getPhysicalModel("ollama", this.config.ollamaChatModel);
    const dsWorkhorse =
      rt.getPhysicalModel("deepseek", this.config.deepseekWorkhorseModel) ??
      rt.getAvailableSnapshot().find((m) => m.provider === "deepseek");
    const dsThink =
      rt.getPhysicalModel("deepseek", this.config.deepseekThinkModel) ?? dsWorkhorse;
    const gemini =
      rt.getPhysicalModel("google", this.config.geminiModel) ??
      rt.getAvailableSnapshot().find((m) => m.provider === "google");

    const dsReady = rt.hasConfiguredAuth("deepseek") && Boolean(dsWorkhorse);
    const gmReady = rt.hasConfiguredAuth("google") && Boolean(gemini);

    if (slot === "local" && localModel) {
      return { model: localModel, thinkingLevel: "off" as const };
    }
    if (slot === "long_multimodal") {
      if (gmReady && gemini) return { model: gemini, thinkingLevel: "medium" as const };
      if (dsReady && dsThink) return { model: dsThink, thinkingLevel: "medium" as const };
    }
    if (slot === "think") {
      if (dsReady && dsThink) return { model: dsThink, thinkingLevel: "high" as const };
      if (gmReady && gemini) return { model: gemini, thinkingLevel: "high" as const };
    }
    if (slot === "workhorse") {
      if (dsReady && dsWorkhorse) return { model: dsWorkhorse, thinkingLevel: "low" as const };
      if (gmReady && gemini) return { model: gemini, thinkingLevel: "low" as const };
    }
    if (localModel) {
      return { model: localModel, thinkingLevel: "off" as const };
    }
    const anyAvailable = rt.getAvailableSnapshot().find((m) => m.provider !== VIRTUAL_PROVIDER);
    if (!anyAvailable) {
      throw new Error("未找到任何可用物理模型，请检查 Ollama 或 DeepSeek/Gemini 凭证");
    }
    return { model: anyAvailable, thinkingLevel: "off" as const };
  }

  private chatSessionDir(chatId: string): string {
    const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default";
    return path.join(this.config.dataDir, "sessions", safe);
  }

  private recentPushesPath(chatId: string): string {
    return path.join(this.chatSessionDir(chatId), "recent_pushes.json");
  }

  /**
   * 记录机器人主动推送给某会话的消息（如每日早报、论文推送、试跑结果），
   * 以便用户紧接着追问时，Pi Session 能完整看到刚刚推送的内容。
   */
  public async recordBotPush(chatId: string, text: string): Promise<void> {
    const cleaned = text.trim();
    if (!cleaned) return;
    const p = this.recentPushesPath(chatId);
    await fs.mkdir(path.dirname(p), { recursive: true });
    let items: Array<{ ts: string; text: string }> = [];
    try {
      items = JSON.parse(await fs.readFile(p, "utf8")) as Array<{ ts: string; text: string }>;
    } catch {
      items = [];
    }
    items.push({ ts: new Date().toISOString(), text: cleaned.slice(0, 3000) });
    // 只保留最近 3 条未消费推送，避免上下文膨胀
    await fs.writeFile(p, JSON.stringify(items.slice(-3), null, 2), "utf8");
  }

  private async consumeBotPushes(chatId: string): Promise<string> {
    const p = this.recentPushesPath(chatId);
    try {
      const items = JSON.parse(await fs.readFile(p, "utf8")) as Array<{ ts: string; text: string }>;
      if (!items.length) return "";
      await fs.unlink(p).catch(() => undefined);
      return items
        .map((it, idx) => `[主动推送 #${idx + 1} (${it.ts.slice(11, 16)})]\n${it.text}`)
        .join("\n\n---\n\n");
    } catch {
      return "";
    }
  }

  private createSendFileTool(getEntry: () => ChatEntry): ToolDefinition {
    return {
      name: "send_file_to_user",
      label: "Send File To Feishu",
      description:
        "把本机生成或已有的文件（视频 mp4、图片 png/jpg/gif、PDF、文档等）直接发送到用户当前飞书会话。生成视频/图片/报告后必须调用本工具交付，不要只在文字里给路径或把图片读进工具结果。",
      promptSnippet:
        "send_file_to_user: 把本机生成或已有的视频/图片/PDF/文档直接发送到用户当前飞书会话",
      parameters: Type.Object({
        path: Type.String({ description: "要发送的本地文件路径（绝对路径或相对项目根的路径）" }),
        caption: Type.Optional(Type.String({ description: "可选：随文件一并发送的简短说明文字" })),
      }),
      execute: async (_toolCallId, params) => {
        const p = params as { path: string; caption?: string };
        if (!this.fileSender) {
          return {
            content: [{ type: "text" as const, text: "当前环境未接入飞书回传通道" }],
            details: {},
          };
        }
        const entry = getEntry();
        const res = await this.fileSender(entry.chatId, p.path, p.caption);
        entry.sentFilesThisTurn.add(res.absPath);
        return {
          content: [
            {
              type: "text" as const,
              text: `✅ 已发送到飞书：${res.fileName}（${res.kind}）`,
            },
          ],
          details: { absPath: res.absPath, kind: res.kind },
        };
      },
    };
  }

  private createDelegateTaskTool(getEntry: () => ChatEntry): ToolDefinition {
    return {
      name: "delegate_task",
      label: "Delegate Multi-Step Subtask",
      description:
        "在独立隔离的子会话沙箱中执行多步探索、脚本编写调试、Playwright 网页自动化或深读分析任务，只将精炼结论与产物文件路径返回主会话，避免多步工具输出污染主对话上下文。",
      promptSnippet:
        "delegate_task: 将多步探索/写脚本调试/网页自动化任务交给隔离沙箱子会话执行，只带回精炼结论",
      parameters: Type.Object({
        goal: Type.String({ description: "明确的子任务目标与验收标准（希望返回什么结论或产出什么文件）" }),
        context: Type.Optional(
          Type.String({ description: "必要的背景信息、已知路径、账号/URL 线索或约束条件" }),
        ),
      }),
      execute: async (_toolCallId, params, signal) => {
        const p = params as { goal: string; context?: string };
        const entry = getEntry();
        return this.executeSubtask(entry, p, signal);
      },
    };
  }

  private async executeSubtask(
    entry: ChatEntry,
    params: { goal: string; context?: string },
    signal?: AbortSignal,
  ) {
    const resourceLoader = new DefaultResourceLoader({
      cwd: this.config.projectRoot,
      agentDir: getAgentDir(),
      noExtensions: true,
      extensionFactories: [
        { name: "safety-gate", factory: safetyGateExtension },
        { name: "memory-context", factory: memoryContextExtension },
        { name: "context-folding", factory: contextFoldingExtension },
        createCodemodeExtension({ mode: "on" }),
        createToolSearchExtension(),
        createMcpExtension(),
      ],
    });
    await resourceLoader.reload();

    const settingsManager = SettingsManager.create(this.config.projectRoot);
    settingsManager.applyOverrides({ defaultTools: ["+codemode", "+tool_search"] });

    // 注意：子会话绝不挂载 delegate_task，彻底杜绝递归套娃
    const { session: subSession } = await createAgentSession({
      cwd: this.config.projectRoot,
      resourceLoader,
      settingsManager,
      customTools: [
        ...createRemoteOpsTools(),
        ...createSecondBrainTools(this.config),
        this.createSendFileTool(() => entry),
      ],
      sessionManager: SessionManager.inMemory(),
    });

    entry.activeSubsession = subSession;
    const onAbort = () => {
      void subSession.abort().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    let subSteps = 0;
    const unsub = subSession.subscribe((ev) => {
      if (ev.type === "tool_execution_start") {
        subSteps += 1;
        entry.onSubtaskProgress?.({
          toolName: `sub:${ev.toolName}`,
          phase: "tool_start",
          detail: summarizeToolArgs(ev.toolName, ev.args),
        });
      } else if (ev.type === "tool_execution_end") {
        entry.onSubtaskProgress?.({
          toolName: `sub:${ev.toolName}`,
          phase: "tool_end",
          isError: Boolean(ev.isError),
          durationMs: typeof ev.durationMs === "number" ? ev.durationMs : undefined,
          errorHint: ev.isError ? summarizeToolError(ev.result) : undefined,
        });
      }
    });

    try {
      await subSession.bindExtensions({
        onError: (err) => console.error("[pi-extension][subtask]", err),
      });
      const targetSlot: RouteSlot = entry.mode === "think" ? "think" : "workhorse";
      const resolved = this.resolvePhysicalForSlot(subSession, targetSlot);
      await subSession.setModel(resolved.model);

      const subPrompt = [
        "你正在独立隔离子任务沙箱中执行专项任务。请直接使用可用工具（bash / read / write / edit / codemode / tool_search / MCP / Skills）完成目标，自行验证结果。",
        "完成后请用简洁中文输出：",
        "1. 最终结论与关键数据；",
        "2. 新建或修改的文件完整路径（如有）；",
        "3. 仍存在的阻塞或需用户配合事项（如有）。",
        "不要倾倒原始长日志或大段 HTML。",
        "",
        `【任务目标】\n${params.goal}`,
        params.context ? `\n【补充上下文】\n${params.context}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const prev = subSession.messages.length;
      await subSession.prompt(subPrompt);

      const msgs = subSession.messages.slice(prev);
      for (const m of msgs) {
        const rec = m as {
          role?: string;
          toolName?: string;
          isError?: boolean;
          content?: unknown;
          usage?: { input?: number; output?: number; cost?: { total?: number } };
        };
        if (rec.role === "assistant" && rec.usage) {
          entry.subtaskStats.promptTokens += Number(rec.usage.input ?? 0);
          entry.subtaskStats.completionTokens += Number(rec.usage.output ?? 0);
          entry.subtaskStats.costUsd += Number(rec.usage.cost?.total ?? 0);
        } else if (rec.role === "toolResult" && rec.toolName) {
          const isError = Boolean(rec.isError);
          entry.subtaskStats.toolCalls.push({
            toolName: `sub:${rec.toolName}`,
            durationMs: null,
            isError,
            errorPreview: isError ? extractTextFromMessage(rec).slice(0, 500) : undefined,
          });
        }
      }

      const lastA = [...msgs].reverse().find((m) => (m as { role?: string }).role === "assistant");
      const rawText = extractTextFromMessage(lastA)
        .replace(/<think>[\s\S]*?<\/think>/gi, "")
        .trim();
      const summary =
        rawText.length > 3000 ? `${rawText.slice(0, 3000)}\n...(子任务输出已截断)` : rawText;

      return {
        content: [
          {
            type: "text" as const,
            text: `[子任务沙箱执行完毕 · 共执行 ${subSteps} 步工具]\n${summary || "（子任务已完成，无额外文本输出）"}`,
          },
        ],
        details: { subSteps },
      };
    } finally {
      unsub();
      signal?.removeEventListener("abort", onAbort);
      if (entry.activeSubsession === subSession) {
        entry.activeSubsession = undefined;
      }
      subSession.dispose();
    }
  }

  private async getOrCreate(chatId: string, forceNew = false): Promise<ChatEntry> {
    const existing = this.sessions.get(chatId);
    if (existing && !forceNew) return existing;

    await fs.mkdir(this.config.projectRoot, { recursive: true });
    await fs.mkdir(this.config.workspaceDir, { recursive: true });
    const sessionDir = this.chatSessionDir(chatId);
    await fs.mkdir(sessionDir, { recursive: true });

    let entry!: ChatEntry;
    const customTools = [
      ...createRemoteOpsTools(),
      ...createSecondBrainTools(this.config),
      this.createSendFileTool(() => entry),
      this.createDelegateTaskTool(() => entry),
    ];

    const resourceLoader = new DefaultResourceLoader({
      cwd: this.config.projectRoot,
      agentDir: getAgentDir(),
      noExtensions: true,
      extensionFactories: [
        { name: "safety-gate", factory: safetyGateExtension },
        { name: "memory-context", factory: createMemoryContextExtension({ isMainCompanion: true }) },
        { name: "context-folding", factory: contextFoldingExtension },
        { name: "episodic-archive", factory: createEpisodicArchiveExtension(this.config, chatId) },
        createCodemodeExtension({ mode: "on" }),
        createToolSearchExtension(),
        createMcpExtension(),
      ],
    });
    await resourceLoader.reload();

    const settingsManager = SettingsManager.create(this.config.projectRoot);
    settingsManager.applyOverrides({ defaultTools: ["+codemode", "+tool_search"] });

    // 使用磁盘持久化 SessionManager：服务重启后自动恢复该飞书会话的完整历史上下文！
    // cwd 指向 projectRoot（双端同脑，与终端 `pi` 共享目录、AGENTS.md、memory/、skills/）
    const sessionManager = forceNew
      ? SessionManager.create(this.config.projectRoot, sessionDir)
      : SessionManager.continueRecent(this.config.projectRoot, sessionDir);

    const { session } = await createAgentSession({
      cwd: this.config.projectRoot,
      resourceLoader,
      settingsManager,
      customTools,
      sessionManager,
    });

    await session.bindExtensions({
      onError: (err) => {
        console.error("[pi-extension]", err);
      },
    });

    entry = {
      chatId,
      session,
      mode: this.config.defaultBrainMode,
      lastRouteSlot: "local",
      lastRouteNote: "",
      busy: Promise.resolve(),
      isRunning: false,
      aborted: false,
      steeredCount: 0,
      sentFilesThisTurn: new Set(),
      subtaskStats: { promptTokens: 0, completionTokens: 0, costUsd: 0, toolCalls: [] },
    };

    // 注册 Pi 1.11 原生 VirtualModel：在 Agent 循环的每一跳 (user / continuation / retry / direct) 动态路由
    session.modelRuntime.registerVirtualModel({
      provider: VIRTUAL_PROVIDER,
      id: VIRTUAL_MODEL_ID,
      name: "Hybrid Brain v2 (bge-m3 + Slot State Machine)",
      thinkingLevels: ["off", "low", "medium", "high"],
      contextWindow: 96_000,
      maxTokens: 16_384,
      input: ["text", "image"],
      route: async (request) => {
        const rt = session.modelRuntime;
        const available = {
          local: Boolean(rt.getPhysicalModel("ollama", this.config.ollamaChatModel)),
          deepseek: rt.hasConfiguredAuth("deepseek"),
          gemini: rt.hasConfiguredAuth("google"),
        };

        // 先按 context-folding 规则折叠老旧回合的大体积工具草稿，保证折叠后日常短问答水位能回落到本地 2080 Ti
        const effectiveMessages = foldOldToolResults(request.messages).messages;
        const payloadInfo = inspectMessagesPayload(
          effectiveMessages,
          this.config.privacyForceLocalTags,
          this.config.privacyLocalOnlyTools,
        );

        const overrideSlot = request.reason === "user" ? entry.pendingOverride : undefined;
        const prevState = request.state as RouterBranchState | undefined;

        const evalBase = {
          reason: request.reason,
          mode: entry.mode,
          overrideSlot,
          lastUserText: payloadInfo.lastUserText,
          estimatedTokens: payloadInfo.estimatedTokens,
          hasImage: payloadInfo.hasImage,
          vramLocked: isVramLocked(),
          privacyLockedToLocal: payloadInfo.privacyLockedToLocal,
          previousState: prevState,
          failedProvider: request.failed?.model.provider,
          failedModelId: request.failed?.model.id,
          available,
        };

        const semanticMatch = await maybeClassifySemantic(this.classifier, evalBase);
        const decision = decideRouteSlot({ ...evalBase, semanticMatch });
        const resolved = this.resolvePhysicalForSlot(session, decision.slot, payloadInfo.hasImage);

        entry.lastRouteSlot = decision.slot;
        entry.lastRouteNote = decision.reasonNote;
        const nextState: RouterBranchState = {
          turnSlot: decision.slot,
          lastReasonNote: decision.reasonNote,
        };

        return {
          model: resolved.model,
          thinkingLevel: resolved.thinkingLevel,
          state: nextState,
        };
      },
    });

    const virtualModels = await session.modelRuntime.getAvailable(VIRTUAL_PROVIDER);
    const hybridModel = virtualModels.find((m) => m.id === VIRTUAL_MODEL_ID);
    if (hybridModel) {
      await session.setModel(hybridModel);
    }

    this.sessions.set(chatId, entry);
    return entry;
  }

  public getMode(chatId: string): BrainMode {
    return this.sessions.get(chatId)?.mode ?? this.config.defaultBrainMode;
  }

  public async setMode(chatId: string, mode: BrainMode): Promise<void> {
    const entry = await this.getOrCreate(chatId);
    entry.mode = mode;
  }

  public async reset(chatId: string): Promise<void> {
    const existing = this.sessions.get(chatId);
    if (existing) {
      // 重置前将当前会话对话要点归档为情景记忆，防止新会话彻底失忆
      try {
        const recent = existing.session.messages
          .filter((m) => {
            const role = (m as { role?: string }).role;
            return role === "user" || role === "assistant";
          })
          .slice(-16);
        if (recent.length >= 4) {
          const digest = recent
            .map((m) => {
              const role = (m as { role?: string }).role === "user" ? "用户" : "助手";
              const txt = extractTextFromMessage(m)
                .replace(/<think>[\s\S]*?<\/think>/gi, "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 300);
              return txt ? `- **${role}**: ${txt}` : "";
            })
            .filter(Boolean)
            .join("\n");
          if (digest) {
            await archiveEpisodeSummary({
              summary: `## 重置前会话快照\n${digest}`,
              chatId,
              reason: "reset",
              config: this.config,
            });
          }
        }
      } catch (err) {
        console.warn("[episodic-memory] archive on reset failed:", err);
      }

      existing.session.dispose();
      this.sessions.delete(chatId);
    }
    await fs.unlink(this.recentPushesPath(chatId)).catch(() => undefined);
    // 立即创建一个新的空白持久化会话文件，确保后续 continueRecent 不会重新加载旧对话
    await this.getOrCreate(chatId, true);
  }

  public isBusy(chatId: string): boolean {
    const entry = this.sessions.get(chatId);
    return Boolean(entry && (entry.isRunning || entry.session.isStreaming));
  }

  public async steer(chatId: string, text: string, images?: ImageContent[]): Promise<boolean> {
    const entry = this.sessions.get(chatId);
    if (!entry || !this.isBusy(chatId)) return false;
    entry.steeredCount += 1;
    const imgs = images && images.length > 0 ? images : undefined;
    // 若当前正处于 delegate_task 子任务沙箱中，直接引导子会话立即生效
    if (entry.activeSubsession && entry.activeSubsession.isStreaming) {
      await entry.activeSubsession.steer(text, imgs);
    } else {
      await entry.session.steer(text, imgs);
    }
    return true;
  }

  public async abort(chatId: string): Promise<boolean> {
    const entry = this.sessions.get(chatId);
    if (!entry || !this.isBusy(chatId)) return false;
    entry.aborted = true;
    if (entry.activeSubsession) {
      await entry.activeSubsession.abort().catch(() => undefined);
    }
    await entry.session.abort();
    return true;
  }

  public async compact(
    chatId: string,
    instructions?: string,
  ): Promise<{ tokensBefore: number; summaryPreview: string }> {
    if (this.isBusy(chatId)) {
      throw new Error("当前会话正在执行任务，请等待完成或先发送 /stop 再压缩。");
    }
    const entry = await this.getOrCreate(chatId);
    const mergedInstructions = instructions
      ? `${instructions}\n\n${COMPACT_LEAN_GOAL_INSTRUCTION}`
      : COMPACT_LEAN_GOAL_INSTRUCTION;
    const res = await entry.session.compact(mergedInstructions);
    return {
      tokensBefore: Number(res.tokensBefore ?? 0),
      summaryPreview: String(res.summary ?? "").trim().slice(0, 600),
    };
  }

  public async ask(
    chatId: string,
    userText: string,
    opts?: { onProgress?: (info: AskProgressInfo) => void; images?: ImageContent[] },
  ): Promise<{ reply: string; routeNote: string; aborted?: boolean }> {
    const entry = await this.getOrCreate(chatId);

    let result: { reply: string; routeNote: string; aborted?: boolean } = {
      reply: "",
      routeNote: "",
    };
    const run = async () => {
      const t0 = Date.now();
      entry.isRunning = true;
      entry.aborted = false;
      entry.steeredCount = 0;
      entry.sentFilesThisTurn = new Set();
      entry.subtaskStats = { promptTokens: 0, completionTokens: 0, costUsd: 0, toolCalls: [] };

      const { overrideSlot, cleanedPrompt } = extractPromptOverride(userText);
      entry.pendingOverride = overrideSlot;
      entry.lastRouteSlot = overrideSlot ?? "local";
      entry.lastRouteNote = "";

      const recentPushes = await this.consumeBotPushes(chatId);
      const finalPrompt = recentPushes
        ? `[以下是机器人刚刚主动推送到本会话的消息，用户接下来的提问可能正针对这些内容]\n${recentPushes}\n\n[用户当前消息]\n${cleanedPrompt}`
        : cleanedPrompt;

      let stepCount = 0;
      const recentTools: string[] = [];
      const steps: ProgressStep[] = [];
      let currentTool: string | undefined;
      let currentDetail: string | undefined;
      let latestNote: string | undefined;
      const USER_ACTION_HINT_RE = /请你|请您|请先|请去|去.*桌面|验证码|扫码|登录窗|等待你/;
      const emitProgress = (phase: AskProgressInfo["phase"], urgentNote = false) => {
        opts?.onProgress?.({
          phase,
          currentTool,
          currentDetail,
          latestNote,
          urgentNote,
          stepCount,
          recentTools: [...recentTools],
          steps: steps.map((s) => ({ ...s })),
          elapsedMs: Date.now() - t0,
          steeredCount: entry.steeredCount,
        });
      };
      const recordStepStart = (toolName: string, detail: string) => {
        stepCount += 1;
        currentTool = toolName;
        currentDetail = detail || undefined;
        recentTools.push(toolName);
        if (recentTools.length > 5) recentTools.shift();
        steps.push({
          seq: stepCount,
          toolName,
          detail,
          status: "running",
          startedAt: Date.now(),
        });
        if (steps.length > 10) steps.shift();
        emitProgress("tool_start");
      };
      const recordStepEnd = (
        toolName: string,
        isError: boolean,
        durationMs?: number,
        errorHint?: string,
      ) => {
        const match = [...steps]
          .reverse()
          .find((s) => s.toolName === toolName && s.status === "running");
        if (match) {
          match.status = isError ? "error" : "ok";
          match.durationMs = durationMs ?? Math.max(0, Date.now() - match.startedAt);
          if (isError && errorHint) match.errorHint = errorHint;
        }
        currentTool = toolName.startsWith("sub:") ? "delegate_task" : undefined;
        currentDetail = undefined;
        emitProgress("tool_end");
      };
      emitProgress("thinking");

      entry.onSubtaskProgress = (ev) => {
        if (ev.phase === "tool_start") {
          recordStepStart(ev.toolName, ev.detail ?? "");
        } else {
          recordStepEnd(ev.toolName, Boolean(ev.isError), ev.durationMs, ev.errorHint);
        }
      };

      const unsubscribe = entry.session.subscribe((event) => {
        if (event.type === "message_end") {
          const msg = (event as { message?: { role?: string; stopReason?: string; content?: unknown } }).message;
          if (msg?.role === "assistant" && msg.stopReason === "toolUse") {
            const note = extractTextFromMessage(msg)
              .replace(/<think>[\s\S]*?<\/think>/gi, "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 220);
            if (note) {
              latestNote = note;
              emitProgress("note", USER_ACTION_HINT_RE.test(note));
            }
          }
        } else if (event.type === "tool_execution_start") {
          recordStepStart(event.toolName, summarizeToolArgs(event.toolName, event.args));
        } else if (event.type === "tool_execution_end") {
          recordStepEnd(
            event.toolName,
            Boolean(event.isError),
            typeof event.durationMs === "number" ? event.durationMs : undefined,
            event.isError ? summarizeToolError(event.result) : undefined,
          );
        }
      });

      const prevCount = entry.session.messages.length;
      try {
        await entry.session.prompt(
          finalPrompt,
          opts?.images && opts.images.length > 0 ? { images: opts.images } : undefined,
        );
      } catch (err) {
        const durationMs = Date.now() - t0;
        if (entry.aborted) {
          await this.trace.log({
            chatId,
            kind: "chat",
            input: cleanedPrompt,
            output: "⏹️ 已中止当前任务。",
            routeNote: "用户手动 /stop 终止",
            durationMs,
            status: "ok",
          });
          this.telemetry?.recordTrace({
            chatId,
            kind: "chat",
            inputPreview: cleanedPrompt,
            outputPreview: "⏹️ 已中止当前任务。",
            routedSlot: entry.lastRouteSlot,
            routeReason: "用户手动 /stop 终止",
            durationMs,
            isManualOverride: overrideSlot !== undefined,
            status: "ok",
          });
          result = {
            reply: "⏹️ 已中止当前任务。",
            routeNote: "用户手动 /stop 终止",
            aborted: true,
          };
          return;
        }
        const errText = err instanceof Error ? err.message : String(err);
        await this.trace.log({
          chatId,
          kind: "chat",
          input: cleanedPrompt,
          routeNote: entry.lastRouteNote,
          durationMs,
          status: "error",
          error: errText,
        });
        this.telemetry?.recordTrace({
          chatId,
          kind: "chat",
          inputPreview: cleanedPrompt,
          routedSlot: entry.lastRouteSlot,
          routeReason: entry.lastRouteNote,
          durationMs,
          isManualOverride: overrideSlot !== undefined,
          status: "error",
          errorMsg: errText,
        });
        throw err;
      } finally {
        unsubscribe();
        entry.onSubtaskProgress = undefined;
        entry.pendingOverride = undefined;
        entry.isRunning = false;
      }

      let durationMs = Date.now() - t0;
      const newMessages = entry.session.messages.slice(prevCount);
      const toolResultItems: ToolCallInput[] = [
        ...newMessages
          .filter((m) => (m as { role?: string }).role === "toolResult")
          .map((m) => {
            const rec = m as { toolName?: string; isError?: boolean; content?: unknown };
            const isError = Boolean(rec.isError);
            return {
              toolName: String(rec.toolName ?? "unknown"),
              durationMs: null,
              isError,
              errorPreview: isError ? extractTextFromMessage(rec).slice(0, 500) : undefined,
            };
          })
          .filter((it) => Boolean(it.toolName)),
        ...entry.subtaskStats.toolCalls,
      ];
      const toolsCalled = toolResultItems.map((it) => it.toolName);

      // 汇总本轮所有 assistant 消息 + 子任务沙箱的 token 与 Pi 目录成本
      let promptTokens = entry.subtaskStats.promptTokens;
      let completionTokens = entry.subtaskStats.completionTokens;
      let costUsd = entry.subtaskStats.costUsd;
      for (const m of newMessages) {
        const rec = m as {
          role?: string;
          usage?: { input?: number; output?: number; cost?: { total?: number } };
        };
        if (rec.role === "assistant" && rec.usage) {
          promptTokens += Number(rec.usage.input ?? 0);
          completionTokens += Number(rec.usage.output ?? 0);
          costUsd += Number(rec.usage.cost?.total ?? 0);
        }
      }

      let lastAssistant = [...newMessages]
        .reverse()
        .find((m) => (m as { role?: string }).role === "assistant") as
        | {
            provider?: string;
            model?: string;
            thinkingLevel?: string;
            stopReason?: string;
            errorMessage?: string;
            content?: unknown;
          }
        | undefined;

      if (entry.aborted || lastAssistant?.stopReason === "aborted") {
        await this.trace.log({
          chatId,
          kind: "chat",
          input: cleanedPrompt,
          output: "⏹️ 已中止当前任务。",
          routeNote: "用户手动 /stop 终止",
          toolsCalled,
          durationMs,
          status: "ok",
        });
        const tid = this.telemetry?.recordTrace({
          chatId,
          kind: "chat",
          inputPreview: cleanedPrompt,
          outputPreview: "⏹️ 已中止当前任务。",
          routedSlot: entry.lastRouteSlot,
          physicalModel: lastAssistant?.model ? `${lastAssistant.provider}/${lastAssistant.model}` : "",
          routeReason: "用户手动 /stop 终止",
          promptTokens,
          completionTokens,
          costUsd,
          durationMs,
          isManualOverride: overrideSlot !== undefined,
          status: "ok",
        });
        if (tid !== undefined) this.telemetry?.recordToolCalls(tid, toolResultItems);
        result = {
          reply: "⏹️ 已中止当前任务。",
          routeNote: "用户手动 /stop 终止",
          aborted: true,
        };
        return;
      }

      if (lastAssistant?.stopReason === "error" && lastAssistant.errorMessage) {
        const phys = `${lastAssistant.provider}/${lastAssistant.model}`;
        const msg = `模型调用失败 (${phys}): ${lastAssistant.errorMessage}`;
        await this.trace.log({
          chatId,
          kind: "chat",
          input: cleanedPrompt,
          model: phys,
          routeNote: entry.lastRouteNote,
          toolsCalled,
          durationMs,
          status: "error",
          error: msg,
        });
        const tid = this.telemetry?.recordTrace({
          chatId,
          kind: "chat",
          inputPreview: cleanedPrompt,
          routedSlot: entry.lastRouteSlot,
          physicalModel: phys,
          routeReason: entry.lastRouteNote,
          promptTokens,
          completionTokens,
          costUsd,
          durationMs,
          isManualOverride: overrideSlot !== undefined,
          status: "error",
          errorMsg: msg,
        });
        if (tid !== undefined) this.telemetry?.recordToolCalls(tid, toolResultItems);
        throw new Error(msg);
      }

      // 去除本地 qwen3 可能夹带的 <think>...</think> 块
      let rawReply = extractTextFromMessage(lastAssistant);
      let cleanedReply = rawReply.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

      // 空回复补救：本地模型调完工具后偶发未输出最终文本，补发一次汇总指令
      if (!cleanedReply && toolsCalled.length > 0) {
        const retryPrevCount = entry.session.messages.length;
        try {
          await entry.session.prompt("请基于上面的工具结果，用中文直接给出最终回答（不要再调用工具）。");
          const retryMessages = entry.session.messages.slice(retryPrevCount);
          for (const m of retryMessages) {
            const rec = m as {
              role?: string;
              usage?: { input?: number; output?: number; cost?: { total?: number } };
            };
            if (rec.role === "assistant" && rec.usage) {
              promptTokens += Number(rec.usage.input ?? 0);
              completionTokens += Number(rec.usage.output ?? 0);
              costUsd += Number(rec.usage.cost?.total ?? 0);
            }
          }
          const retryAssistant = [...retryMessages]
            .reverse()
            .find((m) => (m as { role?: string }).role === "assistant") as typeof lastAssistant;
          if (retryAssistant && retryAssistant.stopReason !== "error") {
            lastAssistant = retryAssistant;
            rawReply = extractTextFromMessage(lastAssistant);
            cleanedReply = rawReply.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
          }
          durationMs = Date.now() - t0;
        } catch (err) {
          console.warn("[session-pool] empty-reply follow-up failed:", err);
        }
      }

      const reply = cleanedReply || "（已完成处理，但未返回文本内容）";

      // 真实回显实际执行的物理模型 ID + 思考档位 + 路由决策原因
      const actualModel = lastAssistant?.model
        ? `${lastAssistant.provider}/${lastAssistant.model}${
            lastAssistant.thinkingLevel && lastAssistant.thinkingLevel !== "off"
              ? `:${lastAssistant.thinkingLevel}`
              : ""
          }`
        : "unknown";

      let routeNote = `\`${actualModel}\` · ${entry.lastRouteNote || "自动路由"}`;

      // 兜底自动回传：若本轮工具结果中出现了新生成的 .mp4 且尚未通过 send_file_to_user 发出，自动补发
      if (this.fileSender && !entry.aborted) {
        const toolTexts = newMessages
          .filter((m) => (m as { role?: string }).role === "toolResult")
          .map((m) => extractTextFromMessage(m))
          .join("\n");
        const candidates = extractMp4Paths(toolTexts);
        let autoSentCount = 0;
        for (const rawCandidate of candidates) {
          if (autoSentCount >= 3) break;
          const resolvedPath = path.resolve(this.config.projectRoot, rawCandidate);
          try {
            const real = await fs.realpath(resolvedPath);
            if (entry.sentFilesThisTurn.has(real)) continue;
            const st = await fs.stat(real);
            if (!st.isFile() || st.mtimeMs < t0 - 5000) continue;
            const sent = await this.fileSender(chatId, real);
            entry.sentFilesThisTurn.add(sent.absPath);
            autoSentCount += 1;
          } catch (err) {
            // 文件不存在或发送失败仅告警，不中断主回复
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== "ENOENT") {
              console.warn(`[session-pool] auto-send mp4 failed (${resolvedPath}):`, err);
            }
          }
        }
        if (autoSentCount > 0) {
          routeNote += ` · 📎 已自动回传 ${autoSentCount} 个视频`;
        }
      }

      await this.trace.log({
        chatId,
        kind: "chat",
        input: cleanedPrompt,
        output: reply,
        model: actualModel,
        routeNote: entry.lastRouteNote || "自动路由",
        toolsCalled,
        durationMs,
        status: "ok",
      });

      const traceId = this.telemetry?.recordTrace({
        chatId,
        kind: "chat",
        inputPreview: cleanedPrompt,
        outputPreview: reply,
        routedSlot: entry.lastRouteSlot,
        physicalModel: actualModel,
        routeReason: entry.lastRouteNote || "自动路由",
        promptTokens,
        completionTokens,
        costUsd,
        durationMs,
        isManualOverride: overrideSlot !== undefined,
        status: "ok",
      });
      if (traceId !== undefined) this.telemetry?.recordToolCalls(traceId, toolResultItems);

      // 模式 A：若本轮修改了 EVOLVABLE 进化区文件，自动 git commit 并在回复末尾提示 /undo
      if (this.git) {
        try {
          const committed = await this.git.commitEvolution("chat", cleanedPrompt);
          if (committed) {
            routeNote += ` · 🧬 自进化已记录 (\`${committed.hash}\`) · \`/undo\` 可回滚`;
          }
        } catch (err) {
          console.error("[git-evolution] auto commit failed:", err);
        }
      }

      result = { reply, routeNote };
    };

    entry.busy = entry.busy.then(run, run);
    await entry.busy;
    return result;
  }

  /**
   * 在内存隔离会话中执行指定 Skill（供通用 CronRunner 的 agent 模式使用），
   * 结束自动释放会话，并在修改了 EVOLVABLE 区文件时触发 git commit。
   */
  public async runIsolatedSkill(
    skillName: string,
    prompt?: string,
  ): Promise<{ reply: string; durationMs: number; costUsd: number }> {
    const t0 = Date.now();
    const resourceLoader = new DefaultResourceLoader({
      cwd: this.config.projectRoot,
      agentDir: getAgentDir(),
      noExtensions: true,
      extensionFactories: [
        { name: "safety-gate", factory: safetyGateExtension },
        { name: "memory-context", factory: memoryContextExtension },
        createCodemodeExtension({ mode: "on" }),
        createToolSearchExtension(),
        createMcpExtension(),
      ],
    });
    await resourceLoader.reload();

    const settingsManager = SettingsManager.create(this.config.projectRoot);
    settingsManager.applyOverrides({ defaultTools: ["+codemode", "+tool_search"] });

    const { session } = await createAgentSession({
      cwd: this.config.projectRoot,
      resourceLoader,
      settingsManager,
      customTools: [...createRemoteOpsTools(), ...createSecondBrainTools(this.config)],
      sessionManager: SessionManager.inMemory(),
    });

    try {
      await session.bindExtensions({
        onError: (err) => console.error("[pi-extension][cron]", err),
      });
      const resolved = this.resolvePhysicalForSlot(session, "workhorse");
      await session.setModel(resolved.model);
      const instruction = prompt
        ? `/skill:${skillName} ${prompt}`
        : `/skill:${skillName} 请按 SKILL.md 指示执行任务，无变更时仅输出 NO_CHANGE。`;
      const prev = session.messages.length;
      await session.prompt(instruction);
      const newMessages = session.messages.slice(prev);
      let costUsd = 0;
      for (const m of newMessages) {
        const rec = m as { role?: string; usage?: { cost?: { total?: number } } };
        if (rec.role === "assistant" && rec.usage) {
          costUsd += Number(rec.usage.cost?.total ?? 0);
        }
      }
      const lastA = [...newMessages]
        .reverse()
        .find((m) => (m as { role?: string }).role === "assistant");
      const rawReply = extractTextFromMessage(lastA);
      const reply = rawReply.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

      if (this.git) {
        await this.git.commitEvolution("cron", `skill:${skillName}`).catch((err) => {
          console.error("[git-evolution] cron auto commit failed:", err);
        });
      }

      return { reply, durationMs: Date.now() - t0, costUsd };
    } finally {
      session.dispose();
    }
  }

  public disposeAll(): void {
    for (const entry of this.sessions.values()) {
      entry.session.dispose();
    }
    this.sessions.clear();
  }
}
