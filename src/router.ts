import type { BrainMode, AppConfig } from "./config.js";
import type { SemanticIntentClassifier, SemanticMatch } from "./semantic-intent.js";

export type RouteSlot = "local" | "workhorse" | "think" | "long_multimodal";

export interface RouterBranchState {
  turnSlot: RouteSlot;
  lastReasonNote: string;
}

export interface SlotDecision {
  slot: RouteSlot;
  reasonNote: string;
}

export interface AvailableProviders {
  local: boolean;
  deepseek: boolean;
  gemini: boolean;
}

export interface PrefixOverride {
  overrideSlot?: RouteSlot;
  cleanedPrompt: string;
}

export interface RouteEvalContext {
  reason: "user" | "continuation" | "retry" | "direct";
  mode: BrainMode;
  overrideSlot?: RouteSlot;
  lastUserText: string;
  estimatedTokens: number;
  hasImage: boolean;
  vramLocked: boolean;
  privacyLockedToLocal: boolean;
  previousState?: RouterBranchState;
  failedProvider?: string;
  failedModelId?: string;
  available: AvailableProviders;
  semanticMatch?: SemanticMatch;
}

const MEDIUM_CONTEXT_TOKENS = 3200;
const LONG_CONTEXT_TOKENS = 24000;

/**
 * 解析单次消息前缀（/local、/ds、/deepseek、/think、/gemini）
 */
export function extractPromptOverride(prompt: string): PrefixOverride {
  const trimmed = prompt.trim();
  const m = trimmed.match(/^\/(local|ds|deepseek|think|gemini)\s+([\s\S]+)$/i);
  if (!m) {
    return { cleanedPrompt: trimmed };
  }
  const tag = m[1].toLowerCase();
  const cleanedPrompt = m[2].trim();
  if (tag === "local") return { overrideSlot: "local", cleanedPrompt };
  if (tag === "ds" || tag === "deepseek") return { overrideSlot: "workhorse", cleanedPrompt };
  if (tag === "think") return { overrideSlot: "think", cleanedPrompt };
  if (tag === "gemini") return { overrideSlot: "long_multimodal", cleanedPrompt };
  return { cleanedPrompt: trimmed };
}

/**
 * 估算消息列表的上下文 token 水位与特征
 */
export function inspectMessagesPayload(
  messages: readonly unknown[],
  privacyForceLocalTags: Set<string>,
  privacyLocalOnlyTools: Set<string>,
): {
  lastUserText: string;
  estimatedTokens: number;
  hasImage: boolean;
  privacyLockedToLocal: boolean;
} {
  let totalChars = 0;
  let hasImage = false;
  let lastUserText = "";
  let privacyLockedToLocal = false;

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as { role?: string; toolName?: string; content?: unknown };

    if (msg.role === "toolResult" && msg.toolName && privacyLocalOnlyTools.has(msg.toolName)) {
      privacyLockedToLocal = true;
    }

    const content = msg.content;
    if (typeof content === "string") {
      totalChars += content.length;
      if (msg.role === "user") lastUserText = content;
    } else if (Array.isArray(content)) {
      const textParts: string[] = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as { type?: string; text?: string; thinking?: string };
        if (b.type === "image") {
          hasImage = true;
          totalChars += 1000;
        } else if (typeof b.text === "string") {
          totalChars += b.text.length;
          textParts.push(b.text);
        } else if (typeof b.thinking === "string") {
          totalChars += b.thinking.length;
        }
      }
      if (msg.role === "user" && textParts.length > 0) {
        lastUserText = textParts.join("\n");
      }
    }
  }

  if (!privacyLockedToLocal && privacyForceLocalTags.size > 0 && lastUserText) {
    const lower = lastUserText.toLowerCase();
    for (const tag of privacyForceLocalTags) {
      if (lower.includes(`#${tag.toLowerCase()}`)) {
        privacyLockedToLocal = true;
        break;
      }
    }
  }

  // 中英混合文本按 ~2.5 字符 ≈ 1 token 保守估算
  const estimatedTokens = Math.ceil(totalChars / 2.5);
  return { lastUserText, estimatedTokens, hasImage, privacyLockedToLocal };
}

function clampSlotToAvailable(
  desired: RouteSlot,
  available: AvailableProviders,
  vramLocked: boolean,
): { slot: RouteSlot; fallbackNote?: string } {
  const canLocal = available.local && !vramLocked;
  const canCloud = available.deepseek || available.gemini;

  if (desired === "local") {
    if (canLocal) return { slot: "local" };
    if (canCloud) {
      return {
        slot: "workhorse",
        fallbackNote: vramLocked ? "本地 GPU 正忙于视频生成(VRAM Lock)，自动避让至云端" : "本地模型不可用，自动切云端",
      };
    }
    return { slot: "local" };
  }

  if (desired === "long_multimodal") {
    if (available.gemini || available.deepseek) return { slot: "long_multimodal" };
    return { slot: "local", fallbackNote: "云端未就绪，降级本地" };
  }

  if (desired === "think") {
    if (available.deepseek || available.gemini) return { slot: "think" };
    return { slot: "local", fallbackNote: "云端未就绪，降级本地" };
  }

  // workhorse
  if (available.deepseek || available.gemini) return { slot: "workhorse" };
  return { slot: "local", fallbackNote: "云端未就绪，降级本地" };
}

const SLOT_RANK: Record<RouteSlot, number> = {
  local: 0,
  workhorse: 1,
  long_multimodal: 2,
  think: 3,
};

/**
 * 四槽位状态机核心决策函数（纯函数，支持全覆盖离线单测）
 */
export function decideRouteSlot(ctx: RouteEvalContext): SlotDecision {
  // 0. Pi 后台自动/手动会话压缩 (direct)：小体积免费走本地 8B，大体积 (>6K tok) 走云端主力防截断
  if (ctx.reason === "direct") {
    const LOCAL_COMPACT_MAX_TOKENS = 6000;
    if (ctx.estimatedTokens > LOCAL_COMPACT_MAX_TOKENS) {
      const c = clampSlotToAvailable("workhorse", ctx.available, ctx.vramLocked);
      return {
        slot: c.slot,
        reasonNote:
          c.fallbackNote ?? `后台大上下文压缩 (~${ctx.estimatedTokens} tok) → 云端主力防截断`,
      };
    }
    const c = clampSlotToAvailable("local", ctx.available, ctx.vramLocked);
    return { slot: c.slot, reasonNote: c.fallbackNote ?? "后台上下文压缩 → 本地免费处理" };
  }

  // 1. 隐私红线锁（预留扩展：命中 #private 标签或私有工具结果时强制留本地）
  if (ctx.privacyLockedToLocal) {
    return { slot: "local", reasonNote: "命中隐私红线规则 → 强制锁定本地模型不出网" };
  }

  // 2. 失败级联重试 (FrugalGPT Cascade Retry)
  if (ctx.reason === "retry") {
    if (ctx.failedProvider === "ollama") {
      const c = clampSlotToAvailable("workhorse", ctx.available, ctx.vramLocked);
      return { slot: c.slot, reasonNote: "本地推理重试 → 自动级联升级至云端主力" };
    }
    if (ctx.failedProvider === "deepseek" && ctx.failedModelId?.includes("flash")) {
      return { slot: "think", reasonNote: "主力模型重试 → 升级至深度思考模型" };
    }
    if (ctx.failedProvider === "google" && ctx.available.deepseek) {
      return { slot: "think", reasonNote: "Gemini 重试 → 切换至 DeepSeek 兜底" };
    }
    const c = clampSlotToAvailable("local", ctx.available, ctx.vramLocked);
    return { slot: c.slot, reasonNote: "云端请求异常 → 降级本地 2080 Ti 兜底" };
  }

  // 3. 单次消息前缀强制覆盖 (/local /ds /think /gemini)
  if (ctx.overrideSlot) {
    const c = clampSlotToAvailable(ctx.overrideSlot, ctx.available, ctx.vramLocked);
    return {
      slot: c.slot,
      reasonNote: c.fallbackNote ?? `手动指定槽位 (${ctx.overrideSlot})`,
    };
  }

  // 4. 会话锁定模式 (local / deepseek / think / gemini)
  if (ctx.mode !== "auto") {
    const desired: RouteSlot =
      ctx.mode === "local"
        ? "local"
        : ctx.mode === "deepseek"
          ? "workhorse"
          : ctx.mode === "think"
            ? "think"
            : "long_multimodal";
    const c = clampSlotToAvailable(desired, ctx.available, ctx.vramLocked);
    return { slot: c.slot, reasonNote: c.fallbackNote ?? `会话固定模式 (${ctx.mode})` };
  }

  // 5. 多模态与上下文水位线硬护栏（在 user 首跳和 continuation 工具返回后均实时生效！）
  if (ctx.hasImage) {
    const c = clampSlotToAvailable("long_multimodal", ctx.available, ctx.vramLocked);
    return { slot: c.slot, reasonNote: c.fallbackNote ?? "检测到图像输入 → 多模态大窗口槽" };
  }

  if (ctx.estimatedTokens >= LONG_CONTEXT_TOKENS) {
    const c = clampSlotToAvailable("long_multimodal", ctx.available, ctx.vramLocked);
    return {
      slot: c.slot,
      reasonNote: c.fallbackNote ?? `超长上下文水位 (~${ctx.estimatedTokens} tok) → 大窗口精读槽`,
    };
  }

  // 工具执行后的下一跳 (continuation)：保持同轮粘性（保 Prompt Cache），但若工具刚抓回长文突破 3.2K 水位则当场半途接管升级！
  if (ctx.reason === "continuation" && ctx.previousState) {
    const prevSlot = ctx.previousState.turnSlot;
    if (prevSlot === "local" && ctx.estimatedTokens >= MEDIUM_CONTEXT_TOKENS) {
      const c = clampSlotToAvailable("workhorse", ctx.available, ctx.vramLocked);
      return {
        slot: c.slot,
        reasonNote:
          c.fallbackNote ?? `工具返回长文本 (~${ctx.estimatedTokens} tok > 3.2K) → 云端半途无缝接管`,
      };
    }
    const c = clampSlotToAvailable(prevSlot, ctx.available, ctx.vramLocked);
    return {
      slot: c.slot,
      reasonNote: c.fallbackNote ?? `${ctx.previousState.lastReasonNote} (同轮粘性保持)`,
    };
  }

  // 6. 新一轮用户消息 (reason === "user")：跨轮高水位粘性（防止读完长论文后追问短句掉回 8K 本地模型失忆）
  if (ctx.estimatedTokens >= MEDIUM_CONTEXT_TOKENS) {
    const stickySlot =
      ctx.previousState && SLOT_RANK[ctx.previousState.turnSlot] >= SLOT_RANK.workhorse
        ? ctx.previousState.turnSlot
        : "workhorse";
    const c = clampSlotToAvailable(stickySlot, ctx.available, ctx.vramLocked);
    return {
      slot: c.slot,
      reasonNote: c.fallbackNote ?? `长会话高水位粘性 (~${ctx.estimatedTokens} tok) → 保持云端大窗口`,
    };
  }

  // 7. 快速结构特征识别（0ms 免嵌入开销）
  const text = ctx.lastUserText;
  const lower = text.toLowerCase();
  if (/\.pdf(\?|\s|$)/i.test(text) || /arxiv\.org|aclanthology\.org/i.test(text)) {
    const c = clampSlotToAvailable("long_multimodal", ctx.available, ctx.vramLocked);
    return { slot: c.slot, reasonNote: c.fallbackNote ?? "检测到论文/PDF 链接 → 长文档精读槽" };
  }

  if (
    /飞书文档|云文档|多维表格|bitable|日历|日程|会议邀请|openalex|顶会|发表在|引用数|作者.*(实验室|机构)|浏览器|打开网页|网页截图/i.test(
      text,
    )
  ) {
    const c = clampSlotToAvailable("workhorse", ctx.available, ctx.vramLocked);
    return {
      slot: c.slot,
      reasonNote: c.fallbackNote ?? "检测到飞书/学术检索/浏览器 MCP 工具意图 → 云端主力槽",
    };
  }

  if (
    /```[\s\S]+```/.test(text) ||
    /traceback \(most recent call last\)|error:|exception:/i.test(text) ||
    /https?:\/\/\S+/i.test(text)
  ) {
    const c = clampSlotToAvailable("workhorse", ctx.available, ctx.vramLocked);
    return { slot: c.slot, reasonNote: c.fallbackNote ?? "检测到代码/报错/外部链接 → 云端主力槽" };
  }

  // 8. 本地 2080 Ti bge-m3 向量空间语义意图识别 (~25ms)
  if (ctx.semanticMatch) {
    const { slot: semSlot, score } = ctx.semanticMatch;
    if (semSlot === "think" && score >= 0.62) {
      const c = clampSlotToAvailable("think", ctx.available, ctx.vramLocked);
      return {
        slot: c.slot,
        reasonNote: c.fallbackNote ?? `bge-m3 语义识别：深度架构/推理 (${score.toFixed(2)}) → Think 槽`,
      };
    }
    if (semSlot === "long_doc" && score >= 0.60) {
      const c = clampSlotToAvailable("long_multimodal", ctx.available, ctx.vramLocked);
      return {
        slot: c.slot,
        reasonNote: c.fallbackNote ?? `bge-m3 语义识别：长文档精读 (${score.toFixed(2)}) → 大窗口槽`,
      };
    }
    if (semSlot === "workhorse" && score >= 0.58) {
      const c = clampSlotToAvailable("workhorse", ctx.available, ctx.vramLocked);
      return {
        slot: c.slot,
        reasonNote: c.fallbackNote ?? `bge-m3 语义识别：编程/排错/网页 (${score.toFixed(2)}) → 云端主力槽`,
      };
    }
  }

  // 兜底轻量启发式（当 bge-m3 未就绪或低置信时）
  if (lower.length >= 500) {
    const c = clampSlotToAvailable("workhorse", ctx.available, ctx.vramLocked);
    return { slot: c.slot, reasonNote: c.fallbackNote ?? "长输入请求 → 云端主力槽" };
  }

  const c = clampSlotToAvailable("local", ctx.available, ctx.vramLocked);
  return {
    slot: c.slot,
    reasonNote: c.fallbackNote ?? "日常高频/管家任务 → 本地 2080 Ti (0 成本)",
  };
}

/**
 * 辅助：按需执行 bge-m3 语义分类（仅在 user 首跳、auto 模式、无显式覆盖、无显存锁、低水位且无硬结构信号时才调用）
 */
export async function maybeClassifySemantic(
  classifier: SemanticIntentClassifier,
  evalBase: Omit<RouteEvalContext, "semanticMatch">,
): Promise<SemanticMatch | undefined> {
  if (evalBase.reason !== "user") return undefined;
  if (evalBase.mode !== "auto") return undefined;
  if (evalBase.overrideSlot) return undefined;
  if (evalBase.vramLocked || evalBase.privacyLockedToLocal) return undefined;
  if (evalBase.hasImage || evalBase.estimatedTokens >= MEDIUM_CONTEXT_TOKENS) return undefined;
  const t = evalBase.lastUserText;
  if (/https?:\/\/\S+|```[\s\S]+```|traceback \(most recent call last\)/i.test(t)) return undefined;
  return classifier.classify(t);
}

export function describeSlotTarget(slot: RouteSlot, config: AppConfig, geminiReady: boolean): string {
  switch (slot) {
    case "local":
      return `ollama/${config.ollamaChatModel}`;
    case "workhorse":
      return `deepseek/${config.deepseekWorkhorseModel}`;
    case "think":
      return `deepseek/${config.deepseekThinkModel} (think:high)`;
    case "long_multimodal":
      return geminiReady
        ? `google/${config.geminiModel}`
        : `deepseek/${config.deepseekThinkModel}`;
  }
}
