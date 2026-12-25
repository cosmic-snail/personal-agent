import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (filePath: string) => SqliteDatabase;
};

export interface KnowledgeNoteInput {
  id: string;
  title: string;
  tags: string[];
  filePath: string;
  createdAt: string;
  content: string;
}

export interface KnowledgeSearchResult {
  id: string;
  title: string;
  tags: string[];
  filePath: string;
  createdAt: string;
  snippet: string;
  score: number;
  matchedBy: Array<"fts" | "vec">;
}

export interface KnowledgeSearchResponse {
  results: KnowledgeSearchResult[];
  vectorOk: boolean;
  vectorError?: string;
}

export interface KnowledgeMigrateResult {
  imported: number;
  embedded: number;
}

interface LegacyIndexEntry {
  id?: string;
  title?: string;
  tags?: string[];
  filePath?: string;
  createdAt?: string;
  preview?: string;
  embedding?: number[];
}

const TOKEN_SPLIT_RE = /[\s,，。？?！!、;；:："'“”()（）]+/;
const RRF_K = 60;

function vectorToBuffer(vec: number[] | null | undefined): Buffer | null {
  if (!vec || vec.length === 0) return null;
  const f32 = Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function bufferToVector(raw: unknown): Float32Array | null {
  if (!raw) return null;
  if (raw instanceof Uint8Array) {
    const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    return new Float32Array(ab);
  }
  return null;
}

function cosineSimTyped(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

function stripFrontMatter(raw: string): {
  meta: { title?: string; createdAt?: string; tags?: string[] };
  body: string;
} {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n*/);
  if (!m) return { meta: {}, body: raw.trim() };
  const fm = m[1];
  const body = raw.slice(m[0].length).trim();
  const meta: { title?: string; createdAt?: string; tags?: string[] } = {};

  const titleMatch = fm.match(/^title:\s*(.+)$/m);
  if (titleMatch) {
    meta.title = titleMatch[1].trim().replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
  }
  const createdMatch = fm.match(/^created_at:\s*(.+)$/m);
  if (createdMatch) {
    meta.createdAt = createdMatch[1].trim().replace(/^"(.*)"$/, "$1");
  }
  const tagsInline = fm.match(/^tags:\s*\[([^\]]*)\]/m);
  if (tagsInline) {
    meta.tags = tagsInline[1]
      .split(",")
      .map((s) => s.trim().replace(/^["'](.*)["']$/, "$1"))
      .filter(Boolean);
  }
  return { meta, body };
}

function buildSnippet(content: string, tokens: string[]): string {
  const clean = content.replace(/\s+/g, " ").trim();
  if (clean.length <= 200) return clean;
  const lower = clean.toLowerCase();
  for (const tok of tokens) {
    const idx = lower.indexOf(tok.toLowerCase());
    if (idx !== -1) {
      const start = Math.max(0, idx - 60);
      const end = Math.min(clean.length, start + 200);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < clean.length ? "…" : "";
      return `${prefix}${clean.slice(start, end)}${suffix}`;
    }
  }
  return `${clean.slice(0, 200)}…`;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      results.push(...(await listMarkdownFiles(full)));
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
      results.push(path.resolve(full));
    }
  }
  return results;
}

/**
 * 混合知识库：SQLite FTS5 (trigram，支持中文子串 + 英文专有名词) + bge-m3 向量余弦 + RRF 双路融合。
 */
export class KnowledgeDB {
  private readonly db: SqliteDatabase;

  constructor(
    dbPath: string,
    private readonly embed: (text: string) => Promise<number[]>,
  ) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        file_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        content TEXT NOT NULL,
        embedding BLOB NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notes_file_path ON notes(file_path);
      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        id UNINDEXED,
        title,
        tags,
        content,
        tokenize='trigram'
      );
    `);
  }

  public upsert(note: KnowledgeNoteInput, embedding?: number[] | null): void {
    const resolvedPath = path.resolve(note.filePath);
    const tagsJson = JSON.stringify(note.tags ?? []);
    const tagsText = (note.tags ?? []).join(" ");
    const blob = vectorToBuffer(embedding);

    this.db
      .prepare(
        `INSERT INTO notes (id, title, tags, file_path, created_at, content, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           tags = excluded.tags,
           file_path = excluded.file_path,
           created_at = excluded.created_at,
           content = excluded.content,
           embedding = excluded.embedding`,
      )
      .run(note.id, note.title, tagsJson, resolvedPath, note.createdAt, note.content, blob);

    this.db.prepare("DELETE FROM notes_fts WHERE id = ?").run(note.id);
    this.db
      .prepare("INSERT INTO notes_fts (id, title, tags, content) VALUES (?, ?, ?, ?)")
      .run(note.id, note.title, tagsText, note.content);
  }

  public count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM notes").get();
    return Number(row?.cnt ?? 0);
  }

  public async migrate(
    legacyIndexPath: string,
    notesDir: string,
  ): Promise<KnowledgeMigrateResult> {
    let imported = 0;
    let embedded = 0;

    const existingRows = this.db.prepare("SELECT id, file_path FROM notes").all();
    const existingIds = new Set(existingRows.map((r) => String(r.id)));
    const existingPaths = new Set(existingRows.map((r) => path.resolve(String(r.file_path))));

    // 1. 导入旧版 brain_index.json（复用已有 embedding）
    try {
      const raw = await fsp.readFile(legacyIndexPath, "utf8");
      const entries = JSON.parse(raw) as LegacyIndexEntry[];
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (!entry?.id || !entry.filePath) continue;
          const absPath = path.resolve(entry.filePath);
          if (existingIds.has(entry.id) || existingPaths.has(absPath)) continue;

          let content = entry.preview ?? "";
          try {
            const mdRaw = await fsp.readFile(absPath, "utf8");
            content = stripFrontMatter(mdRaw).body || content;
          } catch {
            // 文件已移走或不可读时退回 preview
          }

          const vec =
            Array.isArray(entry.embedding) && entry.embedding.length > 0 ? entry.embedding : null;
          this.upsert(
            {
              id: entry.id,
              title: entry.title || path.basename(absPath, ".md"),
              tags: Array.isArray(entry.tags) ? entry.tags : [],
              filePath: absPath,
              createdAt: entry.createdAt || new Date().toISOString(),
              content,
            },
            vec,
          );
          existingIds.add(entry.id);
          existingPaths.add(absPath);
          imported++;
          if (vec) embedded++;
        }
      }
    } catch {
      // 无旧索引或格式异常时跳过，继续扫描 notesDir
    }

    // 2. 补充扫描 notesDir/**/*.md 中未入库的文件
    const mdFiles = await listMarkdownFiles(notesDir);
    for (const absPath of mdFiles) {
      if (existingPaths.has(absPath)) continue;
      let raw: string;
      try {
        raw = await fsp.readFile(absPath, "utf8");
      } catch {
        continue;
      }
      const { meta, body } = stripFrontMatter(raw);
      const headingMatch = body.match(/^#\s+(.+)$/m);
      const baseId = path.basename(absPath, ".md");
      const id = existingIds.has(baseId)
        ? path.relative(notesDir, absPath).replace(/[^\p{L}\p{N}_-]+/gu, "_")
        : baseId;
      const title = meta.title || headingMatch?.[1].trim() || baseId;
      const tags = meta.tags ?? [];
      let createdAt = meta.createdAt;
      if (!createdAt) {
        try {
          createdAt = (await fsp.stat(absPath)).mtime.toISOString();
        } catch {
          createdAt = new Date().toISOString();
        }
      }

      let vec: number[] | null = null;
      try {
        const v = await this.embed(`${title}\n${tags.join(" ")}\n${body}`);
        if (Array.isArray(v) && v.length > 0) {
          vec = v;
          embedded++;
        }
      } catch {
        // Embedding 服务暂不可用时仍保留 FTS 索引
      }

      this.upsert({ id, title, tags, filePath: absPath, createdAt, content: body }, vec);
      existingIds.add(id);
      existingPaths.add(absPath);
      imported++;
    }

    return { imported, embedded };
  }

  public async search(query: string, topK = 5): Promise<KnowledgeSearchResponse> {
    const k = Math.min(Math.max(Math.round(topK), 1), 20);
    const trimmed = query.trim();
    if (!trimmed) return { results: [], vectorOk: true };

    const tokens = trimmed
      .split(TOKEN_SPLIT_RE)
      .map((t) => t.trim())
      .filter(Boolean);
    const ftsTokens = tokens.filter((t) => t.length >= 3);
    const likeTokens = tokens.filter((t) => t.length === 2);

    // 1. 关键词通道：FTS5 trigram (>=3 字) + LIKE 补充 (2 字中文/短词)
    const ftsRankList: string[] = [];
    const seenFts = new Set<string>();

    if (ftsTokens.length > 0) {
      const matchExpr = ftsTokens
        .map((t) => `"${t.replace(/"/g, '""')}"`)
        .join(" OR ");
      try {
        const rows = this.db
          .prepare(
            `SELECT id, bm25(notes_fts) AS rank
             FROM notes_fts
             WHERE notes_fts MATCH ?
             ORDER BY rank
             LIMIT 20`,
          )
          .all(matchExpr);
        for (const r of rows) {
          const id = String(r.id);
          if (!seenFts.has(id)) {
            seenFts.add(id);
            ftsRankList.push(id);
          }
        }
      } catch {
        // FTS 语法异常时忽略，继续 LIKE/向量通道
      }
    }

    if (likeTokens.length > 0) {
      for (const tok of likeTokens) {
        const pattern = `%${escapeLike(tok)}%`;
        const rows = this.db
          .prepare(
            `SELECT id FROM notes
             WHERE title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\'
             LIMIT 20`,
          )
          .all(pattern, pattern, pattern);
        for (const r of rows) {
          const id = String(r.id);
          if (!seenFts.has(id)) {
            seenFts.add(id);
            ftsRankList.push(id);
          }
        }
      }
    }

    // 2. 向量语义通道
    let vecRankList: string[] = [];
    let vectorOk = true;
    let vectorError: string | undefined;
    try {
      const qArr = await this.embed(trimmed);
      if (Array.isArray(qArr) && qArr.length > 0) {
        const qVec = Float32Array.from(qArr);
        const rows = this.db
          .prepare("SELECT id, embedding FROM notes WHERE embedding IS NOT NULL")
          .all();
        const scored: Array<{ id: string; sim: number }> = [];
        for (const r of rows) {
          const v = bufferToVector(r.embedding);
          if (!v) continue;
          const sim = cosineSimTyped(qVec, v);
          if (Number.isFinite(sim) && sim > 0) {
            scored.push({ id: String(r.id), sim });
          }
        }
        scored.sort((a, b) => b.sim - a.sim);
        vecRankList = scored.slice(0, 20).map((s) => s.id);
      } else {
        vectorOk = false;
        vectorError = "empty embedding vector";
      }
    } catch (err) {
      vectorOk = false;
      vectorError = err instanceof Error ? err.message : String(err);
    }

    // 3. RRF 融合
    const fused = new Map<string, { score: number; matchedBy: Set<"fts" | "vec"> }>();
    const addRank = (list: string[], src: "fts" | "vec") => {
      for (let i = 0; i < list.length; i++) {
        const id = list[i];
        const prev = fused.get(id) ?? { score: 0, matchedBy: new Set<"fts" | "vec">() };
        prev.score += 1 / (RRF_K + i + 1);
        prev.matchedBy.add(src);
        fused.set(id, prev);
      }
    };
    addRank(ftsRankList, "fts");
    addRank(vecRankList, "vec");

    if (fused.size === 0) {
      return { results: [], vectorOk, vectorError };
    }

    const topEntries = [...fused.entries()]
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, k);

    const fetchRow = this.db.prepare(
      "SELECT id, title, tags, file_path, created_at, content FROM notes WHERE id = ?",
    );
    const results: KnowledgeSearchResult[] = [];
    for (const [id, info] of topEntries) {
      const row = fetchRow.get(id);
      if (!row) continue;
      let tags: string[] = [];
      try {
        tags = JSON.parse(String(row.tags ?? "[]")) as string[];
      } catch {
        tags = [];
      }
      results.push({
        id: String(row.id),
        title: String(row.title),
        tags,
        filePath: String(row.file_path),
        createdAt: String(row.created_at),
        snippet: buildSnippet(String(row.content ?? ""), tokens),
        score: Number(info.score.toFixed(6)),
        matchedBy: [...info.matchedBy],
      });
    }

    return { results, vectorOk, vectorError };
  }

  public close(): void {
    this.db.close();
  }
}
