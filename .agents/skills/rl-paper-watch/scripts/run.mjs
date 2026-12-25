import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ARXIV_API = "https://export.arxiv.org/api/query";
const OPENALEX_API = "https://api.openalex.org";

const QUERIES = [
  'all:"credit assignment" AND all:"reinforcement learning"',
  'all:"credit assignment" AND (all:"language model" OR all:"LLM" OR all:"agent")',
  'all:"credit assignment" AND (all:"GRPO" OR all:"PPO" OR all:"policy optimization")',
  'all:"reinforcement learning" AND (all:"LLM agent" OR all:"language model")',
];

const STRONG_KEYWORDS = [
  "credit assignment",
  "credit-assignment",
  "process reward",
  "turn-level",
  "step-level",
  "advantage",
  "grpo",
  "verifier",
  "llm",
  "language model",
  "agent",
];

function decodeXml(s) {
  return String(s ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractArxivId(url) {
  const m = String(url ?? "").match(/arxiv\.org\/(?:abs|pdf)\/([a-zA-Z0-9._-]+?)(?:v\d+)?(?:\.pdf)?(?:[?#]|$)/i);
  return m ? m[1] : "";
}

export function parseArxivAtom(xml) {
  const items = [];
  const entries = xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi);
  for (const m of entries) {
    const block = m[1];
    const title = decodeXml(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
    const abstract = decodeXml(block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)?.[1] ?? "");
    const idUrl = block.match(/<id[^>]*>([\s\S]*?)<\/id>/i)?.[1]?.trim() ?? "";
    const url =
      block.match(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["']alternate["']/i)?.[1] ??
      block.match(/<link[^>]+rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)?.[1] ??
      idUrl;
    const published = block.match(/<published[^>]*>([\s\S]*?)<\/published>/i)?.[1]?.trim() ?? "";
    const authorList = Array.from(block.matchAll(/<name[^>]*>([\s\S]*?)<\/name>/gi))
      .map((a) => decodeXml(a[1]))
      .filter(Boolean);
    const categories = Array.from(block.matchAll(/term=["']([^"']+)["']/gi))
      .map((c) => c[1])
      .slice(0, 3)
      .join(", ");
    const comment = decodeXml(
      block.match(/<arxiv:comment[^>]*>([\s\S]*?)<\/arxiv:comment>/i)?.[1] ?? "",
    );
    const journalRef = decodeXml(
      block.match(/<arxiv:journal_ref[^>]*>([\s\S]*?)<\/arxiv:journal_ref>/i)?.[1] ?? "",
    );
    if (title && url) {
      items.push({
        title,
        abstract,
        url,
        arxivId: extractArxivId(url) || extractArxivId(idUrl),
        published,
        authorList,
        authors: authorList.slice(0, 8).join(", "),
        categories,
        comment,
        journalRef,
      });
    }
  }
  return items;
}

function scorePaper(p) {
  const text = `${p.title} ${p.abstract} ${p.comment} ${p.journalRef}`.toLowerCase();
  let score = 0;
  if (text.includes("credit assignment") || text.includes("credit-assignment")) score += 5;
  for (const kw of STRONG_KEYWORDS) {
    if (text.includes(kw)) score += 1;
  }
  if (/\b(neurips|icml|iclr|acl|emnlp|naacl|aaai|ijcai|cvpr|kdd)\b/i.test(text)) score += 2;
  return score;
}

function normalizeTitleWords(t) {
  return String(t ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

function titleMatches(a, b) {
  const wa = new Set(normalizeTitleWords(a));
  const wb = normalizeTitleWords(b);
  if (wa.size === 0 || wb.length === 0) return false;
  let hits = 0;
  for (const w of wb) {
    if (wa.has(w)) hits++;
  }
  return hits / Math.max(wa.size, wb.length) >= 0.7;
}

function buildMailtoParam(email) {
  return email ? `mailto=${encodeURIComponent(email)}` : "";
}

async function fetchJsonSafe(url, timeoutMs = 12000, headers = {}) {
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "PersonalAgent-PaperWatch/1.0", ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function lookupAuthorInstitution(authorName, mailto) {
  const qs = new URLSearchParams({ search: authorName, per_page: "3" });
  if (mailto) qs.set("mailto", mailto);
  const data = await fetchJsonSafe(`${OPENALEX_API}/authors?${qs.toString()}`, 10000);
  const results = Array.isArray(data?.results) ? data.results : [];
  if (results.length === 0) return null;

  const target = authorName.toLowerCase().trim();
  const exact = results.filter(
    (a) => String(a?.display_name ?? "").toLowerCase().trim() === target,
  );
  const pool = exact.length > 0 ? exact : results;
  pool.sort((a, b) => Number(b?.works_count ?? 0) - Number(a?.works_count ?? 0));
  const top = pool[0];
  const insts = new Set();
  for (const inst of top?.last_known_institutions ?? []) {
    if (inst?.display_name) insts.add(inst.display_name);
  }
  if (insts.size === 0) {
    for (const aff of top?.affiliations ?? []) {
      if (aff?.institution?.display_name) insts.add(aff.institution.display_name);
    }
  }
  if (insts.size === 0) return null;
  return {
    author: authorName,
    institutions: [...insts].slice(0, 3),
    source: "OpenAlex 作者档案",
  };
}

export async function lookupOpenAlexForPaper(paper, opts = {}) {
  const mailto = opts.mailto ?? process.env.OPENALEX_DEFAULT_EMAIL ?? "";
  const mailQs = buildMailtoParam(mailto);
  const suffix = mailQs ? `?${mailQs}` : "";

  let work = null;
  let source = "";

  // 1. 优先按 arXiv DOI 查询
  const arxivId = paper.arxivId || extractArxivId(paper.url);
  if (arxivId) {
    const doiUrl = `${OPENALEX_API}/works/https://doi.org/10.48550/arXiv.${encodeURIComponent(arxivId)}${suffix}`;
    const candidate = await fetchJsonSafe(doiUrl, 12000);
    if (candidate?.id) {
      work = candidate;
      source = "OpenAlex (arXiv DOI)";
    }
  }

  // 2. 404 时按标题检索
  if (!work && paper.title) {
    const cleanTitle = paper.title.replace(/[,:()[\]]/g, " ").replace(/\s+/g, " ").trim();
    const qs = new URLSearchParams({
      filter: `title.search:${cleanTitle}`,
      "per-page": "3",
    });
    if (mailto) qs.set("mailto", mailto);
    const searchData = await fetchJsonSafe(`${OPENALEX_API}/works?${qs.toString()}`, 12000);
    const hits = Array.isArray(searchData?.results) ? searchData.results : [];
    const matched = hits.find((w) => titleMatches(paper.title, w?.title ?? w?.display_name ?? ""));
    if (matched) {
      work = matched;
      source = "OpenAlex (标题匹配)";
    }
  }

  const institutions = new Set();
  let venue = "";
  let publicationYear = null;
  let citedByCount = null;
  let inferredAuthorInstitutions = [];

  if (work) {
    const primarySource = work?.primary_location?.source;
    if (primarySource?.display_name) {
      venue = String(primarySource.display_name);
    }
    if (typeof work?.publication_year === "number") publicationYear = work.publication_year;
    if (typeof work?.cited_by_count === "number") citedByCount = work.cited_by_count;
    for (const auth of work?.authorships ?? []) {
      for (const inst of auth?.institutions ?? []) {
        if (inst?.display_name) institutions.add(inst.display_name);
      }
    }
  }

  // 3. 若配置了 S2 Key，可选补充 venue / 引用数
  const s2Key = opts.s2ApiKey ?? process.env.SEMANTIC_SCHOLAR_API_KEY ?? "";
  if (s2Key && arxivId && (!venue || citedByCount === null)) {
    const s2Data = await fetchJsonSafe(
      `https://api.semanticscholar.org/graph/v1/paper/ARXIV:${encodeURIComponent(arxivId)}?fields=venue,year,citationCount,authors.affiliations`,
      10000,
      { "x-api-key": s2Key },
    );
    if (s2Data) {
      if (!venue && s2Data.venue) venue = String(s2Data.venue);
      if (publicationYear === null && typeof s2Data.year === "number") publicationYear = s2Data.year;
      if (citedByCount === null && typeof s2Data.citationCount === "number") {
        citedByCount = s2Data.citationCount;
      }
      if (institutions.size === 0) {
        for (const a of s2Data.authors ?? []) {
          for (const aff of a?.affiliations ?? []) {
            if (aff) institutions.add(String(aff));
          }
        }
      }
    }
  }

  // 4. 若 OpenAlex Works 未收录或机构为空，反查第一作者与末位作者档案推断机构
  if (institutions.size === 0) {
    const list =
      Array.isArray(paper.authorList) && paper.authorList.length > 0
        ? paper.authorList
        : String(paper.authors ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
    const probeAuthors = [];
    if (list[0]) probeAuthors.push(list[0]);
    if (list.length > 1 && list[list.length - 1] !== list[0]) {
      probeAuthors.push(list[list.length - 1]);
    }
    const inferred = await Promise.all(
      probeAuthors.map((name) => lookupAuthorInstitution(name, mailto)),
    );
    inferredAuthorInstitutions = inferred.filter(Boolean);
  }

  return {
    foundWork: Boolean(work),
    source,
    venue,
    publicationYear,
    citedByCount,
    institutions: [...institutions].slice(0, 8),
    inferredAuthorInstitutions,
  };
}

export function formatPaperMetadata(paper, enrichment) {
  const venueParts = [];
  if (enrichment?.venue && !/^arxiv\b/i.test(enrichment.venue)) {
    venueParts.push(enrichment.venue);
  }
  if (paper.journalRef) {
    venueParts.push(`journal_ref: ${paper.journalRef}`);
  }
  if (paper.comment) {
    venueParts.push(`arXiv 备注: ${paper.comment}`);
  }
  let venueLine = venueParts.length > 0 ? venueParts.join(" · ") : "arXiv 预印本（尚未标注顶会接收）";
  if (enrichment?.publicationYear) {
    venueLine += ` · ${enrichment.publicationYear}`;
  }
  if (typeof enrichment?.citedByCount === "number") {
    venueLine += ` · 引用 ${enrichment.citedByCount}`;
  }

  let labLine = "";
  if (enrichment?.institutions?.length > 0) {
    labLine = `${enrichment.institutions.join(" / ")}（来源：${enrichment.source || "OpenAlex"}）`;
  } else if (enrichment?.inferredAuthorInstitutions?.length > 0) {
    labLine =
      enrichment.inferredAuthorInstitutions
        .map((it) => `${it.author}: ${it.institutions.join(", ")}`)
        .join("；") + "（按作者 OpenAlex 档案推断）";
  } else {
    labLine = "arXiv 预印本（OpenAlex 暂未收录机构信息）";
  }

  return { venueLine, labLine };
}

async function fetchArxiv(query, maxResults) {
  const url =
    `${ARXIV_API}?search_query=${encodeURIComponent(query)}` +
    `&start=0&max_results=${maxResults}&sortBy=submittedDate&sortOrder=descending`;
  const resp = await fetch(url, {
    headers: { "User-Agent": "PersonalAgent-PaperWatch/1.0 (mailto:agent@example.com)" },
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) throw new Error(`arXiv HTTP ${resp.status}`);
  const xml = await resp.text();
  return parseArxivAtom(xml);
}

async function loadJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

async function saveJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
}

function resolveRuntimeConfig() {
  const projectRoot = process.env.AGENT_PROJECT_ROOT ?? process.cwd();
  const dataDir = process.env.AGENT_DATA_DIR ?? path.join(projectRoot, "data");
  const brainNotesDir = process.env.BRAIN_NOTES_DIR ?? path.join(dataDir, "notes");
  const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
  const ollamaChatModel = process.env.OLLAMA_CHAT_MODEL ?? "qwen3:8b";
  return { projectRoot, dataDir, brainNotesDir, ollamaBaseUrl, ollamaChatModel };
}

export async function pickDailyPaper(cfg = resolveRuntimeConfig(), opts = {}) {
  const seenPath = path.join(cfg.dataDir, "paper_seen.json");
  const seen = new Set(await loadJson(seenPath, []));

  const collected = [];
  const seenIds = new Set();
  for (const q of QUERIES) {
    try {
      const items = await fetchArxiv(q, 12);
      for (const it of items) {
        if (!seenIds.has(it.url)) {
          seenIds.add(it.url);
          collected.push(it);
        }
      }
    } catch (err) {
      console.error(`[rl-paper-watch] query failed (${q}):`, err instanceof Error ? err.message : err);
    }
  }
  if (collected.length === 0) return null;

  const now = Date.now();
  const ranked = collected
    .map((p) => {
      const ageDays = p.published ? (now - new Date(p.published).getTime()) / 86400000 : 30;
      const freshness = Math.max(0, 14 - ageDays) * 0.3;
      return { p, score: scorePaper(p) + freshness };
    })
    .sort((a, b) => b.score - a.score);

  const unseen = ranked.find((r) => !seen.has(r.p.url));
  const chosen = unseen ?? ranked[0];
  const paper = chosen.p;
  const alreadySeen = !unseen;

  if (!alreadySeen && !opts.dryRun) {
    seen.add(paper.url);
    await saveJson(seenPath, Array.from(seen).slice(-300));
  }
  return { paper, alreadySeen };
}

async function summarizePaper(cfg, paper, meta) {
  const systemPrompt =
    "你是一名严谨的 AI 研究助理，擅长解读大模型强化学习与信用分配方向的前沿论文。请用简洁中文输出，禁止编造摘要或元数据中不存在的数据、顶会名或机构名。";
  const userPrompt = `/no_think 请严格基于以下论文信息与元数据，输出面向研究者的中文速读（严格按五段格式输出，不要改写元数据中的事实）：

**顶会 / 发表状态**
${meta.venueLine}

**作者与实验室背景**
（基于下方查到的机构信息做 1 句客观说明；若标注“暂未收录”，直接如实说明，严禁猜测学校或实验室。）

**一句话**
（一句话讲清楚解决什么问题）

**核心方法**
- （2~3 条机制要点，尤其关注信用分配/强化学习设计）

**参考价值**
（一句对 LLM RL / 信用分配研究的参考价值）

论文标题：${paper.title}
作者：${paper.authors}
分类：${paper.categories}
顶会/发表元数据：${meta.venueLine}
作者机构元数据：${meta.labLine}
摘要：${paper.abstract}`;

  try {
    const resp = await fetch(`${cfg.ollamaBaseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.ollamaChatModel,
        stream: false,
        options: { num_ctx: 8192, temperature: 0.2 },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(120000),
    });
    if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}`);
    const data = await resp.json();
    const cleaned = String(data?.message?.content ?? "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .trim();
    if (cleaned) return cleaned;
    throw new Error("empty Ollama response");
  } catch (err) {
    return [
      `**顶会 / 发表状态**\n${meta.venueLine}`,
      `**作者与实验室背景**\n${meta.labLine}`,
      `**一句话**\n（本地模型解读失败: ${err instanceof Error ? err.message : String(err)}，以下为摘要原文）`,
      `**核心方法**\n- ${paper.abstract.slice(0, 600)}`,
      `**参考价值**\n建议结合 arXiv 原文评估与信用分配方向的关联性。`,
    ].join("\n\n");
  }
}

export async function runPaperPush(cfg = resolveRuntimeConfig(), opts = {}) {
  const picked = await pickDailyPaper(cfg, opts);
  if (!picked) {
    return "📄 今日论文追踪失败：arXiv 暂无可用结果（网络或检索异常）。";
  }
  const { paper, alreadySeen } = picked;
  const enrichment = await lookupOpenAlexForPaper(paper);
  const meta = formatPaperMetadata(paper, enrichment);
  const summary = await summarizePaper(cfg, paper, meta);
  const today = new Date().toISOString().slice(0, 10);

  const body = `# 今日 RL 论文追踪 (${today})
- 标题: ${paper.title}
- 作者: ${paper.authors}
- 发表状态: ${meta.venueLine}
- 机构/实验室: ${meta.labLine}
- 分类: ${paper.categories}
- 发布时间: ${paper.published}
- 链接: ${paper.url}

${summary}
`;
  const archiveDir = path.join(cfg.brainNotesDir, today);
  const archivePath = path.join(archiveDir, `paper-push-${today}.md`);
  if (!opts.dryRun) {
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.writeFile(archivePath, body, "utf8");
  }

  const header = `📄 **今日 AI 顶会论文追踪 · RL / 信用分配 (${today})**${alreadySeen ? "（今日无新论文，回放优选）" : ""}${opts.dryRun ? " [DRY-RUN]" : ""}\n\n`;
  return [
    `${header}**${paper.title}**`,
    `👥 ${paper.authors || "未知作者"} · 🏷️ ${paper.categories || "cs.LG"} · 📅 ${paper.published.slice(0, 10)}`,
    `🏛️ ${meta.venueLine}`,
    `🔬 ${meta.labLine}`,
    `🔗 ${paper.url}`,
    "",
    summary,
    "",
    opts.dryRun ? "> （dry-run 模式：未写入去重表与归档文件）" : `> 已归档到第二大脑：${archivePath}`,
  ].join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const out = await runPaperPush(resolveRuntimeConfig(), { dryRun });
  console.log(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[rl-paper-watch] error:", err);
    process.exit(1);
  });
}
