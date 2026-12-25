---
name: daily-intel
description: 每日科技情报降噪早报：并行抓取 RSS/Atom 信源、去重并用本地 2080 Ti (qwen3:8b) 精选中文摘要归档至第二大脑。
---

# Daily Intel（每日科技情报官）

抓取已订阅的 RSS/Atom 科技与工程信源，过滤历史已读链接后，调用本地 RTX 2080 Ti (`qwen3:8b`) 零成本降噪精编中文早报，并自动归档至 `data/notes/YYYY-MM-DD/intel-digest-YYYY-MM-DD.md`。

## 使用方式

运行独立脚本：

```bash
# 立即抓取并生成今日降噪早报（输出 Markdown 到 stdout）
node .agents/skills/daily-intel/scripts/run.mjs

# 查看当前订阅信源
node .agents/skills/daily-intel/scripts/run.mjs --list-sources

# 添加新信源
node .agents/skills/daily-intel/scripts/run.mjs --add-source "信源名" "https://example.com/feed.xml" "AI"
```

## 数据文件（运行期）

- `data/intel_sources.json`：订阅信源清单（缺失时自动生成默认清单）。
- `data/intel_seen.json`：已推送 URL 去重记录（最多保留最近 500 条）。
- 归档位置：`data/notes/YYYY-MM-DD/intel-digest-YYYY-MM-DD.md`。

## 约束

- 严格只基于抓取到的条目生成摘要，严禁编造标题、事实或 URL。
- 本地 Ollama 不可用时自动降级输出原始精选列表。
