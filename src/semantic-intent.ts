import fs from "node:fs";

export type SemanticSlot = "local" | "workhorse" | "think" | "long_doc";

const VALID_SLOTS = new Set<SemanticSlot>(["local", "workhorse", "think", "long_doc"]);
const MAX_LEARNED_ANCHORS = 100;

export interface AnchorSample {
  slot: SemanticSlot;
  text: string;
}

export interface EmbeddedAnchor extends AnchorSample {
  vector: number[];
}

export interface SemanticMatch {
  slot: SemanticSlot;
  score: number;
  matchedText: string;
}

export const INTENT_ANCHORS: AnchorSample[] = [
  // 1. local: 日常管家、闪念笔记、状态查询、闲聊翻译
  { slot: "local", text: "帮我记一条闪念笔记或待办事项到第二大脑" },
  { slot: "local", text: "查一下我之前记过的笔记和想法" },
  { slot: "local", text: "看看现在 Ubuntu 服务器显卡显存温度和运行状态" },
  { slot: "local", text: "查看或添加每日情报早报的 RSS 订阅源" },
  { slot: "local", text: "你好，帮我把这句话翻译成英文或润色一下" },
  { slot: "local", text: "简单问个日常常识问题，简短回答即可" },

  // 2. workhorse: 编程实现、脚本排错、Linux 运维、常规网页总结
  { slot: "workhorse", text: "帮我写一段 Python 或 TypeScript 代码实现这个功能" },
  { slot: "workhorse", text: "帮我排查一下服务为什么报错，看看日志怎么修复 bug" },
  { slot: "workhorse", text: "在服务器上执行脚本检查进程端口、Docker 容器与配置文件" },
  { slot: "workhorse", text: "阅读这篇文章网页并提炼核心要点总结归档" },
  { slot: "workhorse", text: "重构优化这段函数的结构、类型定义与异常处理" },
  { slot: "workhorse", text: "帮我新建一篇飞书云文档并写入内容，或在多维表格里加一条记录" },
  { slot: "workhorse", text: "查一下这篇论文发表在哪个顶会、引用数和作者所在实验室" },

  // 3. think: 深度架构权衡、疑难推理、算法数学推导、系统级方案设计
  { slot: "think", text: "深度设计一套完整的系统架构方案，全面对比不同技术路线的优缺点与权衡" },
  { slot: "think", text: "这个问题非常棘手复杂，请一步步深入推理分析根本原因与边界条件" },
  { slot: "think", text: "严谨推导这个算法或数学模型的时间空间复杂度与正确性证明" },
  { slot: "think", text: "全面审查当前工程架构的技术债务、并发安全隐患并制定分阶段演进蓝图" },
  { slot: "think", text: "从第一性原理出发深度思考，给出逻辑严密的决策建议" },

  // 4. long_doc: 学术论文精读、超长 PDF 报告拆解
  { slot: "long_doc", text: "精读这篇学术论文 PDF，详细拆解研究背景、核心方法、消融实验与局限性" },
  { slot: "long_doc", text: "深度对比分析这几篇长篇技术报告的核心论点与实验数据" },
  { slot: "long_doc", text: "系统梳理这份多页 PDF 文档的完整章节结构与关键结论" },
];

export function cosineSim(a: number[], b: number[]): number {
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

export function matchSemanticAnchor(
  queryVector: number[],
  anchors: readonly EmbeddedAnchor[],
): SemanticMatch | undefined {
  let best: SemanticMatch | undefined;
  for (const item of anchors) {
    const score = cosineSim(queryVector, item.vector);
    if (!best || score > best.score) {
      best = { slot: item.slot, score, matchedText: item.text };
    }
  }
  return best;
}

export function loadLearnedAnchors(filePath: string): AnchorSample[] {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];

    const staticKeys = new Set(INTENT_ANCHORS.map((a) => `${a.slot}::${a.text.trim()}`));
    const seen = new Set<string>(staticKeys);
    const valid: AnchorSample[] = [];

    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { slot?: unknown; text?: unknown };
      const slot = String(rec.slot ?? "").trim() as SemanticSlot;
      const text = String(rec.text ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
      if (!VALID_SLOTS.has(slot) || !text) continue;
      const key = `${slot}::${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      valid.push({ slot, text });
    }

    return valid.length > MAX_LEARNED_ANCHORS
      ? valid.slice(-MAX_LEARNED_ANCHORS)
      : valid;
  } catch {
    return [];
  }
}

export class SemanticIntentClassifier {
  private anchorsPromise: Promise<EmbeddedAnchor[]> | null = null;
  private lastLearnedMtimeMs = -1;

  constructor(
    private readonly ollamaBaseUrl: string,
    private readonly embedModel: string,
    private readonly learnedAnchorsPath?: string,
    private readonly embedFn?: (inputs: string[], timeoutMs: number) => Promise<number[][]>,
  ) {}

  private readLearnedMtime(): number {
    if (!this.learnedAnchorsPath) return 0;
    try {
      return fs.statSync(this.learnedAnchorsPath).mtimeMs;
    } catch {
      return 0;
    }
  }

  private async embedBatch(inputs: string[], timeoutMs: number): Promise<number[][]> {
    if (this.embedFn) {
      return this.embedFn(inputs, timeoutMs);
    }
    const resp = await fetch(`${this.ollamaBaseUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.embedModel,
        input: inputs,
        options: { num_ctx: 512 },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      throw new Error(`bge-m3 embed HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { embeddings?: number[][] };
    if (!data.embeddings || data.embeddings.length !== inputs.length) {
      throw new Error("bge-m3 returned mismatched embedding count");
    }
    return data.embeddings;
  }

  private async ensureAnchors(): Promise<EmbeddedAnchor[]> {
    const mtime = this.readLearnedMtime();
    if (!this.anchorsPromise || mtime !== this.lastLearnedMtimeMs) {
      this.lastLearnedMtimeMs = mtime;
      const learned = this.learnedAnchorsPath
        ? loadLearnedAnchors(this.learnedAnchorsPath)
        : [];
      const merged = [...INTENT_ANCHORS, ...learned];
      this.anchorsPromise = (async () => {
        try {
          const vectors = await this.embedBatch(
            merged.map((a) => a.text),
            15000,
          );
          return merged.map((a, idx) => ({ ...a, vector: vectors[idx] }));
        } catch (err) {
          this.anchorsPromise = null;
          this.lastLearnedMtimeMs = -1;
          throw err;
        }
      })();
    }
    return this.anchorsPromise;
  }

  public async classify(userText: string): Promise<SemanticMatch | undefined> {
    const clipped = userText.trim().slice(0, 400);
    if (!clipped) return undefined;
    try {
      const anchors = await this.ensureAnchors();
      const [qVec] = await this.embedBatch([clipped], 1800);
      return matchSemanticAnchor(qVec, anchors);
    } catch {
      return undefined;
    }
  }
}
