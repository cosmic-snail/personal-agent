---
name: find-skills
description: 元技能：遇到新需求、新工具或新集成任务时，先检查现有 MCP/Skills，再调研开源社区现成轮子（MCP Server / Agent Skills），绝不重复造轮子。
---

# Find Skills（先查轮子，不重复造轮子）

当用户提出的新需求超出当前已安装能力时，按以下顺序处理：

## 1. 先查本地已有能力
- 读取 `.pi/mcp.json`（确认 `lark`、`playwright`、`openalex` 等已挂载 MCP 是否已能满足）。
- 检查 `.agents/skills/` 下现有 `SKILL.md` 列表。

## 2. 再调研开源社区现成方案
- 优先搜索成熟开源 MCP Server（npm / PyPI / 官方仓库）或符合 [Agent Skills](https://agentskills.io) 标准的 `SKILL.md`。
- 评估维度：维护活跃度、是否免原生编译/可在 Ubuntu 用户空间安装、所需凭证与权限、是否受网络环境限制。

## 3. 安全边界（LOCKED vs EVOLVABLE）
- **严禁自行修改** `.pi/mcp.json`、`src/`、`.env`、`package.json` 等 LOCKED 文件。
- 如果推荐接入新的 MCP Server，请向用户列出：
  1. 包名、版本号与用途；
  2. 安装命令（如 `~/.local/mcp` 下 `npm i --ignore-scripts ...`）；
  3. 需要追加进 `.pi/mcp.json` 的配置片段与权限清单。
- 如果属于纯流程/轻脚本需求（无需新增 MCP），交由 `skill-creator` 在 `.agents/skills/<name>/` 下创建标准 Skill。
