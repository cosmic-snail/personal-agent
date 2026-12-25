import fs from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "./config.js";
import { KnowledgeDB } from "./knowledge-db.js";

/**
 * 传递给 Pi compaction 的默认精简指令：
 * 防止 ## Goal 无限堆积早已完结的旧任务，旧任务由 knowledge.db 情景索引按需召回。
 */
export const COMPACT_LEAN_GOAL_INSTRUCTION =
  "精简 ## Goal 与 ## Progress：仅保留「当前尚未完成的任务」与「最近刚完成的 1~2 个任务」；更早早已完结的历史任务不要继续堆积在 ## Goal 中（它们已自动归档至第二大脑情景索引，需要时可通过 brain_search 检索）。";

async function defaultEmbedText(config: AppConfig, text: string): Promise<number[]> {
  const resp = await fetch(`${config.ollamaBaseUrl}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.ollamaEmbedModel,
      input: text.slice(0, 2000),
      options: { num_ctx: 2048 },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`Ollama embed HTTP ${resp.status}`);
  const data = (await resp.json()) as { embeddings?: number[][] };
  if (!data.embeddings?.[0]) throw new Error("empty embedding");
  return data.embeddings[0];
}

export function extractEpisodeTitle(summary: string, dateTag: string): string {
  const goalMatch = summary.match(/##\s*Goal\s*\n([\s\S]*?)(?:\n##\s|$)/i);
  if (goalMatch) {
    const firstBullet = goalMatch[1]
      .split("\n")
      .map((l) => l.replace(/^\s*(?:\d+\.|[-*])\s*/, "").replace(/\*\*/g, "").trim())
      .find((l) => l.length >= 4);
    if (firstBullet) {
      return `情景归档：${firstBullet.slice(0, 48)}`;
    }
  }
  return `会话情景归档 (${dateTag})`;
}

export interface ArchiveEpisodeOptions {
  summary: string;
  chatId: string;
  reason: string;
  config: AppConfig;
  embed?: (text: string) => Promise<number[]>;
}

export async function archiveEpisodeSummary(
  opts: ArchiveEpisodeOptions,
): Promise<{ filePath: string; title: string; vectorIndexed: boolean } | null> {
  const cleaned = opts.summary.trim();
  if (!cleaned) return null;

  const now = new Date();
  const iso = now.toISOString();
  const dateTag = iso.slice(0, 16).replace("T", " ");
  const stamp = iso.replace(/[:.]/g, "-").slice(0, 19);
  const id = `episode-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  const title = extractEpisodeTitle(cleaned, dateTag);
  const tags = ["episode", opts.reason];

  const episodesDir = path.join(opts.config.brainNotesDir, "episodes");
  await fs.mkdir(episodesDir, { recursive: true });
  const filePath = path.join(episodesDir, `${id}.md`);

  const md = [
    "---",
    `title: "${title.replace(/"/g, '\\"')}"`,
    `created_at: "${iso}"`,
    `tags: [${tags.map((t) => `"${t}"`).join(", ")}]`,
    "---",
    "",
    `# ${title}`,
    "",
    `> 来源会话: \`${opts.chatId}\` · 归档触发: \`${opts.reason}\``,
    "",
    cleaned,
    "",
  ].join("\n");

  await fs.writeFile(filePath, md, "utf8");

  const embedFn = opts.embed ?? ((text: string) => defaultEmbedText(opts.config, text));
  const dbPath = path.join(opts.config.dataDir, "knowledge.db");
  const db = new KnowledgeDB(dbPath, embedFn);
  let vectorIndexed = false;
  try {
    let vec: number[] | null = null;
    try {
      const v = await embedFn(`${title}\n${tags.join(" ")}\n${cleaned}`);
      if (Array.isArray(v) && v.length > 0) {
        vec = v;
        vectorIndexed = true;
      }
    } catch {
      // Ollama 暂不可用时仍写入 FTS5 关键词索引
    }
    db.upsert(
      {
        id,
        title,
        tags,
        filePath,
        createdAt: iso,
        content: cleaned,
      },
      vec,
    );
  } finally {
    db.close();
  }

  return { filePath, title, vectorIndexed };
}

/**
 * Pi 扩展：在每次自动或手动压缩完成（session_compact）后，
 * 自动将结构化摘要归档到 data/notes/episodes/ 并写入 knowledge.db（FTS5 + 向量索引），
 * 供未来新任务通过 brain_search 按需召回旧轨迹。
 */
export function createEpisodicArchiveExtension(
  config: AppConfig,
  chatId: string,
): (pi: ExtensionAPI) => void {
  return function episodicArchiveExtension(pi: ExtensionAPI): void {
    pi.on("session_compact", async (event) => {
      const summary = String(event.compactionEntry?.summary ?? "").trim();
      if (!summary) return;
      try {
        const res = await archiveEpisodeSummary({
          summary,
          chatId,
          reason: `compact:${event.reason}`,
          config,
        });
        if (res) {
          console.log(
            `[episodic-memory] archived compaction summary (${event.reason}) -> ${path.basename(res.filePath)} (vec=${res.vectorIndexed})`,
          );
        }
      } catch (err) {
        console.error("[episodic-memory] failed to archive compaction summary:", err);
      }
    });
  };
}
