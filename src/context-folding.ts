import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const FOLDED_MARKER_PREFIX = "[历史工具输出已折叠";

export interface FoldOptions {
  /** 保留最近 N 轮用户对话的完整原始工具输出不折叠（默认 2：当前活跃轮 + 上一轮） */
  keepRecentUserTurns?: number;
  /** 早于保护窗口的 toolResult 超过该字符数才折叠（默认 600） */
  maxChars?: number;
}

export interface FoldResult<T> {
  messages: T[];
  foldedCount: number;
  savedChars: number;
}

function extractToolResultInfo(content: unknown): {
  text: string;
  hasImage: boolean;
} {
  if (typeof content === "string") {
    return { text: content, hasImage: false };
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    let hasImage = false;
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const block = item as { type?: string; text?: unknown };
      if (block.type === "image") {
        hasImage = true;
      } else if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    return { text: parts.join("\n"), hasImage };
  }
  return { text: "", hasImage: false };
}

/**
 * 范式 2：非破坏性折叠老旧回合中的大体积 toolResult 草稿与历史图片。
 * - 100% 保留所有 user 与 assistant 文本消息（对话上下文零丢失）；
 * - 100% 保留最近 keepRecentUserTurns 轮内的全部原始工具输出与图片（保障当前多步调试、看图与近期 Prefix Cache）；
 * - 对更早历史中的 user 图片块替换为 `[历史图片已省略]`，防止单张旧图把后续所有轮次锁死在多模态槽位；
 * - 仅对更早历史中超过 maxChars（或含图片）的 toolResult 折叠为单行摘要，保留 toolCallId/toolName/isError。
 */
export function foldOldToolResults<T>(
  messages: readonly T[],
  opts: FoldOptions = {},
): FoldResult<T> {
  const keepRecent = Math.max(1, opts.keepRecentUserTurns ?? 2);
  const maxChars = Math.max(120, opts.maxChars ?? 600);

  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as { role?: string } | null;
    if (m && typeof m === "object" && m.role === "user") {
      userIndices.push(i);
    }
  }

  if (userIndices.length <= keepRecent) {
    return { messages: messages as T[], foldedCount: 0, savedChars: 0 };
  }

  const protectedFromIdx = userIndices[userIndices.length - keepRecent];
  let foldedCount = 0;
  let savedChars = 0;
  const out: T[] = new Array(messages.length);

  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i];
    if (i >= protectedFromIdx || !raw || typeof raw !== "object") {
      out[i] = raw;
      continue;
    }

    const msg = raw as {
      role?: string;
      toolName?: string;
      isError?: boolean;
      content?: unknown;
    };

    if (msg.role === "user" && Array.isArray(msg.content)) {
      const hasUserImage = msg.content.some(
        (b) => b && typeof b === "object" && (b as { type?: string }).type === "image",
      );
      if (hasUserImage) {
        const placeholder = "[历史图片已省略]";
        const nextContent = msg.content.map((b) => {
          if (b && typeof b === "object" && (b as { type?: string }).type === "image") {
            const dataLen =
              typeof (b as { data?: unknown }).data === "string"
                ? (b as { data: string }).data.length
                : 1000;
            foldedCount += 1;
            savedChars += Math.max(0, dataLen - placeholder.length);
            return { type: "text", text: placeholder };
          }
          return b;
        });
        out[i] = {
          ...(raw as Record<string, unknown>),
          content: nextContent,
        } as T;
        continue;
      }
      out[i] = raw;
      continue;
    }

    if (msg.role !== "toolResult") {
      out[i] = raw;
      continue;
    }

    const { text, hasImage } = extractToolResultInfo(msg.content);
    if (text.startsWith(FOLDED_MARKER_PREFIX)) {
      out[i] = raw;
      continue;
    }

    if (!hasImage && text.length <= maxChars) {
      out[i] = raw;
      continue;
    }

    const preview = text.replace(/\s+/g, " ").trim().slice(0, 120);
    const toolLabel = msg.toolName || "unknown";
    const errTag = msg.isError ? " (error)" : "";
    const imgTag = hasImage ? " +image" : "";
    const stub = `${FOLDED_MARKER_PREFIX} · tool=${toolLabel}${errTag}${imgTag} · 原长 ${text.length} 字符 · 摘要: ${preview || "(无文本)"}]`;

    foldedCount += 1;
    savedChars += Math.max(0, text.length - stub.length);
    out[i] = {
      ...(raw as Record<string, unknown>),
      content: [{ type: "text", text: stub }],
    } as T;
  }

  if (foldedCount === 0) {
    return { messages: messages as T[], foldedCount: 0, savedChars: 0 };
  }

  return { messages: out, foldedCount, savedChars };
}

export default function contextFoldingExtension(pi: ExtensionAPI): void {
  pi.on("context", async (event) => {
    const res = foldOldToolResults(event.messages);
    // 无任何折叠时返回 undefined，保持 Pi 原生缓存前缀与中间系统消息不动
    if (res.foldedCount === 0) return undefined;
    return { messages: res.messages };
  });
}
