import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../config.js";
import { KnowledgeDB } from "../knowledge-db.js";

async function embedText(config: AppConfig, text: string): Promise<number[]> {
  // Embedding 仅需前 2000 字即可准确表征语义，且显式限制 num_ctx=2048 防止 bge-m3 分配过大显存
  const clipped = text.slice(0, 2000);
  const callEmbed = () =>
    fetch(`${config.ollamaBaseUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.ollamaEmbedModel,
        input: clipped,
        options: { num_ctx: 2048 },
      }),
    });

  let resp = await callEmbed();
  if (!resp.ok && resp.status >= 500) {
    // 显存紧张时自动卸载对话模型腾出显存，然后重试一次
    await fetch(`${config.ollamaBaseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: config.ollamaChatModel, prompt: "", keep_alive: 0 }),
    }).catch(() => undefined);
    resp = await callEmbed();
  }
  if (!resp.ok) {
    throw new Error(`Ollama embed failed (${resp.status}): ${await resp.text()}`);
  }
  const data = (await resp.json()) as { embeddings?: number[][] };
  if (!data.embeddings?.[0]) {
    throw new Error("Ollama embed returned empty embeddings");
  }
  return data.embeddings[0];
}

function slugify(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "note";
}

/**
 * Plugin A: 随身第二大脑（SQLite FTS5 trigram 关键词 + 本地 bge-m3 向量 RRF 混合检索）
 */
export function createSecondBrainTools(config: AppConfig): ToolDefinition[] {
  const legacyIndexPath = path.join(config.dataDir, "brain_index.json");
  const dbPath = path.join(config.dataDir, "knowledge.db");
  let dbInstance: KnowledgeDB | null = null;
  let initPromise: Promise<KnowledgeDB> | null = null;

  const ensureKnowledgeDb = async (): Promise<KnowledgeDB> => {
    if (dbInstance) return dbInstance;
    if (!initPromise) {
      initPromise = (async () => {
        const db = new KnowledgeDB(dbPath, (text) => embedText(config, text));
        await db.migrate(legacyIndexPath, config.brainNotesDir);
        dbInstance = db;
        return db;
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  };

  const brainSaveTool: ToolDefinition = {
    name: "brain_save",
    label: "Save to Second Brain",
    description: "将用户的想法、闪念、会议要点、网页摘要保存为本地 Markdown 笔记，并写入混合知识库（FTS5 关键词 + bge-m3 语义索引）。",
    promptSnippet: "brain_save: 保存笔记/闪念到第二大脑 Markdown 知识库并建混合索引",
    parameters: Type.Object({
      title: Type.String({ description: "简短标题" }),
      content: Type.String({ description: "Markdown 正文内容" }),
      tags: Type.Optional(Type.Array(Type.String(), { description: "标签列表" })),
    }),
    async execute(_toolCallId, params) {
      const p = params as { title: string; content: string; tags?: string[] };
      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10);
      const id = `${Date.now()}-${slugify(p.title)}`;
      const dir = path.join(config.brainNotesDir, dateStr);
      await fs.mkdir(dir, { recursive: true });
      const filePath = path.join(dir, `${id}.md`);

      const tags = p.tags ?? [];
      const md = [
        "---",
        `title: "${p.title.replace(/"/g, '\\"')}"`,
        `created_at: "${now.toISOString()}"`,
        `tags: [${tags.map((t) => `"${t}"`).join(", ")}]`,
        "---",
        "",
        `# ${p.title}`,
        "",
        p.content,
        "",
      ].join("\n");

      await fs.writeFile(filePath, md, "utf8");

      const db = await ensureKnowledgeDb();
      let embedding: number[] | null = null;
      let embedErr: string | undefined;
      try {
        embedding = await embedText(config, `${p.title}\n${tags.join(" ")}\n${p.content}`);
      } catch (err) {
        embedErr = err instanceof Error ? err.message : String(err);
      }

      db.upsert(
        {
          id,
          title: p.title,
          tags,
          filePath,
          createdAt: now.toISOString(),
          content: p.content,
        },
        embedding,
      );

      if (embedErr) {
        return {
          content: [
            {
              type: "text",
              text: `已保存 Markdown 笔记并建立 FTS5 关键词索引：${filePath}（向量索引暂不可用: ${embedErr}）`,
            },
          ],
          details: { filePath, indexed: true, vectorIndexed: false },
        };
      }

      return {
        content: [{ type: "text", text: `已保存并建立 FTS5 + bge-m3 混合索引：${filePath}` }],
        details: { filePath, indexed: true, vectorIndexed: true },
      };
    },
  };

  const brainSearchTool: ToolDefinition = {
    name: "brain_search",
    label: "Search Second Brain",
    description: "关键词(FTS5)+语义(bge-m3)混合检索，专有名词与模糊语义都能命中。",
    promptSnippet: "brain_search: 混合检索第二大脑历史笔记与归档（FTS5 关键词 + bge-m3 语义）",
    parameters: Type.Object({
      query: Type.String({ description: "检索问题或关键词" }),
      topK: Type.Optional(Type.Number({ description: "返回条数，默认 5" })),
    }),
    async execute(_toolCallId, params) {
      const p = params as { query: string; topK?: number };
      const topK = Math.min(Math.max(p.topK ?? 5, 1), 10);
      const db = await ensureKnowledgeDb();
      if (db.count() === 0) {
        return {
          content: [{ type: "text", text: "第二大脑知识库目前为空，尚未保存任何笔记。" }],
          details: { count: 0 },
        };
      }

      const { results, vectorOk, vectorError } = await db.search(p.query, topK);
      if (results.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `未找到与「${p.query}」匹配的笔记。${vectorOk ? "" : `（向量通道降级：${vectorError ?? "不可用"}）`}`,
            },
          ],
          details: { count: 0, vectorOk },
        };
      }

      const lines = results.map(
        (r, idx) =>
          `${idx + 1}. **${r.title}** (RRF ${r.score.toFixed(4)}, 命中: ${r.matchedBy.join("+")}, ${r.createdAt.slice(0, 10)})\n   - 文件: \`${r.filePath}\`\n   - 摘要: ${r.snippet}`,
      );
      const footer = vectorOk ? "" : `\n\n_注：向量语义通道暂不可用（${vectorError ?? "error"}），本次仅返回关键词检索结果。_`;

      return {
        content: [{ type: "text", text: `${lines.join("\n\n")}${footer}` }],
        details: { count: results.length, vectorOk },
      };
    },
  };

  const brainIngestUrlTool: ToolDefinition = {
    name: "brain_ingest_url",
    label: "Ingest Webpage to Second Brain",
    description: "抓取指定网页链接的正文内容并清洗 HTML，便于总结后存入第二大脑知识库。",
    promptSnippet: "brain_ingest_url: 抓取网页链接正文内容（供阅读总结与归档）",
    parameters: Type.Object({
      url: Type.String({ description: "要抓取的网页 URL (http/https)" }),
    }),
    async execute(_toolCallId, params) {
      const p = params as { url: string };
      if (!/^https?:\/\//i.test(p.url)) {
        return {
          content: [{ type: "text", text: `无效的 URL：${p.url}` }],
          details: { ok: false },
        };
      }
      try {
        const resp = await fetch(p.url, {
          headers: { "User-Agent": "PersonalAgent/0.2 (+https://local)" },
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          return {
            content: [{ type: "text", text: `网页抓取失败：HTTP ${resp.status} (${p.url})` }],
            details: { ok: false, status: resp.status },
          };
        }
        const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("application/pdf") || /\.pdf(\?|$)/i.test(p.url)) {
          const pdfBuf = new Uint8Array(await resp.arrayBuffer());
          const form = new FormData();
          form.append("file", new Blob([pdfBuf], { type: "application/pdf" }), "document.pdf");
          const pdfResp = await fetch(`${config.whisperBaseUrl}/extract-pdf`, {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(60000),
          });
          if (!pdfResp.ok) {
            return {
              content: [{ type: "text", text: `PDF 解析服务报错 (${pdfResp.status}): ${await pdfResp.text()}` }],
              details: { ok: false },
            };
          }
          const pdfData = (await pdfResp.json()) as {
            title?: string;
            author?: string;
            total_pages?: number;
            extracted_pages?: number;
            text?: string;
          };
          const extracted = (pdfData.text ?? "").trim();
          if (!extracted) {
            return {
              content: [{ type: "text", text: `PDF (${pdfData.total_pages ?? 0} 页) 未检测到可提取文本层，可能是纯扫描图片版 PDF。` }],
              details: { ok: false, scanned: true },
            };
          }
          return {
            content: [
              {
                type: "text",
                text: `PDF 标题: ${pdfData.title || p.url}\n作者: ${pdfData.author || "未知"}\n页数: ${pdfData.extracted_pages}/${pdfData.total_pages}\n来源: ${p.url}\n\n正文内容:\n${extracted.slice(0, 10000)}`,
              },
            ],
            details: { ok: true, isPdf: true, totalPages: pdfData.total_pages, chars: extracted.length },
          };
        }
        const html = await resp.text();
        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : p.url;
        const cleaned = html
          .replace(/<script[\s\S]*?<\/script>/gi, " ")
          .replace(/<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
          .replace(/<[^>]+>/g, "\n")
          .replace(/&nbsp;/g, " ")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/\n{3,}/g, "\n\n")
          .trim()
          .slice(0, 10000);

        return {
          content: [
            {
              type: "text",
              text: `标题: ${title}\n来源: ${p.url}\n\n正文节选:\n${cleaned}`,
            },
          ],
          details: { ok: true, title, url: p.url, chars: cleaned.length },
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `抓取网页失败: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          details: { ok: false },
        };
      }
    },
  };

  return [brainSaveTool, brainSearchTool, brainIngestUrlTool];
}
