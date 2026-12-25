---
name: rl-paper-watch
description: 大模型强化学习与信用分配（Credit Assignment）论文追踪：检索 arXiv + 联查 OpenAlex 顶会发表 Venue 与作者实验室/机构背景，生成结构化中文速读并归档。
---

# RL Paper Watch（强化学习 × 信用分配论文追踪）

检索 arXiv 最新论文（聚焦 LLM RL × Credit Assignment / Process Reward / GRPO / Verifier），自动提取 arXiv `comment` / `journal_ref`，并**联查 OpenAlex 学术图谱**（Works DOI → Title Search → Authors `last_known_institutions` 兜底）补齐顶会发表状态、引用数与作者所属机构/实验室背景，最后由本地 `qwen3:8b` 生成中文速读并归档至第二大脑。

## 使用方式

```bash
# 运行一次论文追踪并更新去重记录 paper_seen.json
node .agents/skills/rl-paper-watch/scripts/run.mjs

# 试跑（不写入 paper_seen.json）
node .agents/skills/rl-paper-watch/scripts/run.mjs --dry-run
```

## 输出结构（严格四段 + 一句话）

1. **顶会 / 发表状态**：优先展示 OpenAlex `venue` / `journal_ref` / arXiv `comment`；未发表或未收录时诚实标注 `arXiv 预印本`。
2. **作者与实验室背景**：展示 OpenAlex Works `authorships[].institutions`；若新论文尚未入库，自动反查第一作者与末位作者的 OpenAlex 档案 `last_known_institutions` 并注明为“按作者 OpenAlex 档案推断”。严禁编造。
3. **一句话**：核心解决的问题。
4. **核心方法**：2~3 条机制要点。
5. **参考价值**：对大模型 RL / 信用分配研究的启发。

## 可选联动飞书多维表格

当用户要求把论文记录同步进飞书多维表格时，先运行本脚本或阅读归档 Markdown，再通过 `lark` MCP（`bitable_v1_appTableRecord_create`）将标题、Venue、年份、引用数、作者机构与链接写入指定表格。

## 环境变量

- `OPENALEX_DEFAULT_EMAIL`（可选）：OpenAlex 礼貌池邮箱，提升 API 限额。
- `SEMANTIC_SCHOLAR_API_KEY`（可选）：仅在配置了 Key 时才补充调用 S2 API（未配置时不请求以避免 429）。
