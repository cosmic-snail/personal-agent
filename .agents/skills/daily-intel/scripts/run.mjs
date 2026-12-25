import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_SOURCES = [
  {
    name: "阮一峰的网络日志",
    url: "https://www.ruanyifeng.com/blog/atom.xml",
    category: "科技周刊",
    addedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    name: "InfoQ 中文",
    url: "https://www.infoq.cn/feed",
    category: "工程架构",
    addedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    name: "Hacker News Frontpage",
    url: "https://hnrss.org/frontpage?count=15",
    category: "AI & Tech",
    addedAt: "2026-01-01T00:00:00.000Z",
  },
];

function stripCdata(raw) {
  return String(raw ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseFeedXml(xml, sourceName, category) {
  const items = [];

  // RSS 2.0 <item>
  const rssMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
  for (const m of rssMatches) {
    const block = m[1];
    const title = stripCdata(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
    const link = stripCdata(block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? "");
    const desc = stripCdata(
      block.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? "",
    ).slice(0, 240);
    if (title && link) {
      items.push({ source: sourceName, category, title, link, summary: desc });
    }
  }

  if (items.length > 0) return items;

  // Atom <entry>
  const atomMatches = xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi);
  for (const m of atomMatches) {
    const block = m[1];
    const title = stripCdata(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
    const link =
      block.match(/<link[^>]+href=["']([^"']+)["']/i)?.[1]?.trim() ??
      stripCdata(block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? "");
    const summary = stripCdata(
      block.match(/<(?:summary|content)[^>]*>([\s\S]*?)<\/(?:summary|content)>/i)?.[1] ?? "",
    ).slice(0, 240);
    if (title && link) {
      items.push({ source: sourceName, category, title, link, summary });
    }
  }

  return items;
}

function resolveRuntimeConfig() {
  const projectRoot = process.env.AGENT_PROJECT_ROOT ?? process.cwd();
  const dataDir = process.env.AGENT_DATA_DIR ?? path.join(projectRoot, "data");
  const brainNotesDir = process.env.BRAIN_NOTES_DIR ?? path.join(dataDir, "notes");
  const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
  const ollamaChatModel = process.env.OLLAMA_CHAT_MODEL ?? "qwen3:8b";
  return { projectRoot, dataDir, brainNotesDir, ollamaBaseUrl, ollamaChatModel };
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

export async function getIntelSources(dataDir) {
  const sourcesPath = path.join(dataDir, "intel_sources.json");
  const list = await loadJson(sourcesPath, []);
  if (!Array.isArray(list) || list.length === 0) {
    await saveJson(sourcesPath, DEFAULT_SOURCES);
    return DEFAULT_SOURCES;
  }
  return list;
}

export async function runIntelDigest(cfg = resolveRuntimeConfig()) {
  const sources = await getIntelSources(cfg.dataDir);
  const seenPath = path.join(cfg.dataDir, "intel_seen.json");
  const seenUrls = new Set(await loadJson(seenPath, []));

  const failedSources = [];
  const allItems = [];

  await Promise.all(
    sources.map(async (src) => {
      try {
        const resp = await fetch(src.url, {
          headers: { "User-Agent": "PersonalAgent-Intel/0.3" },
          signal: AbortSignal.timeout(12000),
        });
        if (!resp.ok) {
          failedSources.push(`${src.name} (HTTP ${resp.status})`);
          return;
        }
        const xml = await resp.text();
        const parsed = parseFeedXml(xml, src.name, src.category).slice(0, 10);
        allItems.push(...parsed);
      } catch (err) {
        failedSources.push(`${src.name} (${err instanceof Error ? err.message : "timeout"})`);
      }
    }),
  );

  const freshItems = allItems.filter((item) => !seenUrls.has(item.link));
  const candidates = (freshItems.length > 0 ? freshItems : allItems).slice(0, 25);

  if (candidates.length === 0) {
    return {
      briefing: `📡 本次情报巡检未能抓到有效条目。失败信源：${failedSources.join("、") || "无"}`,
      fetchedCount: 0,
      newCount: 0,
      failedSources,
    };
  }

  const candidateText = candidates
    .map(
      (it, idx) =>
        `${idx + 1}. [${it.source}/${it.category}] ${it.title}\n   URL: ${it.link}\n   摘要: ${it.summary || "(无)"}`,
    )
    .join("\n");

  const systemPrompt =
    "你是一名高效的个人科技情报官。请从候选条目中剔除水文、软广和低价值资讯，精选出最值得关注的 5~8 条，用简洁中文输出每日情报简报。每条必须包含：加粗标题、一句话核心看点、以及原始 URL。严禁编造未提供的事实或链接。";

  let briefing = "";
  try {
    const resp = await fetch(`${cfg.ollamaBaseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.ollamaChatModel,
        stream: false,
        options: { num_ctx: 12288, temperature: 0.2 },
        messages: [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: `/no_think 以下是今日抓取的 ${candidates.length} 条候选资讯，请筛选并生成今日情报简报：\n\n${candidateText}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(90000),
    });
    if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}`);
    const data = await resp.json();
    briefing = String(data?.message?.content ?? "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .trim();
  } catch (err) {
    briefing =
      `（本地模型摘要异常: ${err instanceof Error ? err.message : String(err)}，以下为原始精选列表）\n\n` +
      candidates
        .slice(0, 8)
        .map((c, i) => `${i + 1}. [${c.source}] ${c.title}\n   ${c.link}`)
        .join("\n");
  }

  for (const item of freshItems) {
    seenUrls.add(item.link);
  }
  await saveJson(seenPath, Array.from(seenUrls).slice(-500));

  const today = new Date().toISOString().slice(0, 10);
  const archiveDir = path.join(cfg.brainNotesDir, today);
  await fs.mkdir(archiveDir, { recursive: true });
  await fs.writeFile(
    path.join(archiveDir, `intel-digest-${today}.md`),
    `# 每日情报简报 (${today})\n\n${briefing}\n`,
    "utf8",
  );

  const header = `📰 **每日情报简报 (${today})**\n抓取 ${allItems.length} 条 · 新增 ${freshItems.length} 条 · 由本地 2080 Ti (\`${cfg.ollamaChatModel}\`) 免费降噪精编\n\n`;
  const footer =
    failedSources.length > 0 ? `\n\n> ⚠️ 部分信源本次未拉通：${failedSources.join("；")}` : "";

  return {
    briefing: `${header}${briefing}${footer}`,
    fetchedCount: allItems.length,
    newCount: freshItems.length,
    failedSources,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const cfg = resolveRuntimeConfig();

  if (args[0] === "--list-sources") {
    const list = await getIntelSources(cfg.dataDir);
    if (args.includes("--json")) {
      console.log(JSON.stringify(list, null, 2));
      return;
    }
    const lines = list.map((s, i) => `${i + 1}. [${s.category}] ${s.name} — ${s.url}`);
    console.log(`📡 **当前情报信源 (${list.length})**\n\n${lines.join("\n")}`);
    return;
  }

  if (args[0] === "--add-source") {
    const [, name, url, category] = args;
    if (!name || !url) {
      console.error("用法: --add-source <name> <url> [category]");
      process.exit(1);
    }
    const list = await getIntelSources(cfg.dataDir);
    if (list.some((item) => item.url === url)) {
      console.log(`信源已存在：${url}`);
      return;
    }
    list.push({
      name,
      url,
      category: category ?? "综合",
      addedAt: new Date().toISOString(),
    });
    await saveJson(path.join(cfg.dataDir, "intel_sources.json"), list);
    console.log(`已添加情报源 **${name}** (${url})，当前共 ${list.length} 个信源。`);
    return;
  }

  const res = await runIntelDigest(cfg);
  console.log(res.briefing);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[daily-intel] error:", err);
    process.exit(1);
  });
}
