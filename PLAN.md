# Personal Agent v2 架构设计与分步实施计划（防跑偏基准文档）

> **定位**：基于 **Ubuntu (RTX 2080 Ti 11GB + 64GB RAM) + Pi Agent (`@earendil-works/pi-coding-agent` 1.11+) + 飞书长连接 + 开源 MCP/Skills 生态**，构建一个**不重复造轮子、高可观测、真正会持续成长（Self-Evolving）**的个人常驻 AI 助理。
>
> **维护约定**：每完成一个阶段，必须在本文件勾选对应 `[x]` 并通过验收门禁后再进入下一阶段，严禁跨步改动或偏离架构边界。

---

## 一、三大设计铁律（防跑偏红线）

1. **铁律 1：围绕 Pi 原生生态与成熟插件，绝不重复造轮子**
   - 优先使用 Pi `1.11` 原生能力：`VirtualModel` 路由、`SessionManager` 磁盘会话树、`builtin:mcp`、`builtin:tool-search`、`builtin:codemode`、以及开放的 [Agent Skills (`SKILL.md`)](https://agentskills.io) 标准。
   - 外部集成优先挂载成熟开源 MCP Server（如飞书官方 `@larksuiteoapi/lark-mcp`、微软 `@playwright/mcp`、`MarkItDown`、Semantic Scholar 学术 API、SQLite FTS5 + `bge-m3` 混合检索），不在宿主代码里手搓脆弱的爬虫或私有存储。
2. **铁律 2：内核锁死 vs 认知自生长物理隔离（模式 A）**
   - **不可变微内核（LOCKED）**：`src/`、`.pi/extensions/`、`.pi/mcp.json`、`.env`、`package.json` 由 `safety-gate` 强制写保护，**严禁 Agent 在运行期自行修改宿主 TypeScript 源码**（彻底杜绝因改挂 `tsc` 导致主服务崩溃）。
   - **可自进化资产层（EVOLVABLE · Git 托管）**：Agent 的所有“成长”只允许发生在 `memory/`、`.agents/skills/`、`schedules.json` 与 `workspace/` 中（纯 Markdown + 独立脚本 + JSON 配置，热加载生效无需重编译）。
   - **Git 自动兜底**：进化层每次发生变更自动生成语义化 `git commit`，向飞书透明汇报变更摘要与 commit hash，并支持飞书 `/undo` 或监控面板一键回滚。
3. **铁律 3：可观测性内建 & 双端同脑**
   - **双端同脑**：手机飞书（Outbound WebSocket 长连接，**无需开启 Tailscale VPN、无需公网 IP**）与 SSH 终端直敲 `pi` TUI 共享同一个项目目录、同一套 `.pi/` 配置、MCP 工具链、记忆与技能树。
   - **白盒可观测**：所有对话路由、Token/预估费用、工具耗时/报错、定时任务执行、以及自进化 Git Diff 统一写入内置 SQLite 遥测库，通过 **Tailscale 内网 Web 看板 (`http://<your-tailscale-ip>:3100`)** 与 **飞书 `/metrics` + 异常主动告警** 实时掌控。

---

## 二、复用已验证的 Ubuntu 2080 Ti 算力底座（不重装、零破坏）

宿主机：`<your-tailscale-ip>`（`Ubuntu 24.04.4 LTS`，20 线程 CPU，62 GiB RAM，NVMe SSD，RTX 2080 Ti 11GB）

| 常驻服务 (`systemd --user`) | 监听地址 | 已验证配置与职责 | 显存策略 |
| :--- | :--- | :--- | :--- |
| `ollama.service` | `0.0.0.0:11434` | `qwen3:8b` (`num_ctx=8192`, `/no_think`, ~82 tok/s) + `bge-m3` (`num_ctx=2048`, 1024维向量) | 双驻仅占 `~6.3 GiB`，空闲 5m 自动卸载回落 15W |
| `whisper-svc.service` | `127.0.0.1:8765` | `Faster-Whisper large-v3-turbo` (`float16`, ~1.8 GiB) + `/extract-pdf` (`PyMuPDF`) | 按需懒加载、空闲 5m 卸载、支持 `/unload` 锁回调 |
| `comfyui.service` | `127.0.0.1:8188` | `ComfyUI 0.50` (`--lowvram --disable-cuda-malloc`)：<br>① `Wan2.2-TI2V-5B`（~39s 极速出片）<br>② `HyperFlow H3 Flash 14B Q3_K_M`（~7.8m 音画同步立体声） | 全局 `VRAM Lock` 互斥：渲染前卸载 Ollama/Whisper，期间聊天自动路由云端 DeepSeek，结束后 `/free` 归还显存 |
| `personal-agent.service` | 飞书 WS + `:3100` | Pi 微内核宿主 + 飞书长连接网关 + 通用 Cron + `:3100` 监控看板 | 常驻内存 `< 250 MB` |

---

## 三、目标工程目录契约（Target Directory Architecture）

```text
personalAgent/                         # Pi 标准工作区根目录（飞书网关与终端 `pi` 共用）
├── PLAN.md                            # [本文件] 架构基准与分步验收清单
├── AGENTS.md                          # [LOCKED] 行为宪法：目录权限边界、进化规范、安全红线、沟通基调
├── package.json                       # [LOCKED] 核心依赖
├── tsconfig.json                      # [LOCKED]
├── .env                               # [LOCKED, gitignore] 飞书凭证、API Key、端口配置
├── .pi/
│   ├── settings.json                  # [LOCKED] 启用 builtin:mcp, builtin:tool-search, builtin:codemode
│   ├── mcp.json                       # [LOCKED] 声明开源 MCP Servers (lark-mcp, playwright, 学术检索等)
│   └── extensions/                    # [LOCKED] 极简核心 Pi Extensions（不含具体业务逻辑）
│       ├── safety-gate.ts             # 路径写保护（锁 src/ .pi/ .env）+ 高危 Bash 命令拦截（禁 sudo/rm -rf /）
│       ├── git-evolution.ts           # 监控进化区文件变更 -> 自动 git commit + 提供回滚能力
│       └── knowledge-hybrid.ts        # 本地 SQLite FTS5 + bge-m3 向量混合知识库检索工具
├── src/                               # [LOCKED] 微内核宿主（严格控制在轻量级，禁塞业务脚本）
│   ├── config.ts                      # 环境变量与路径加载
│   ├── vram-lock.ts                   # GPU 显存互斥锁
│   ├── router.ts                      # Pi VirtualModel 四槽位双擎路由（静态锚点 + 动态学习锚点热加载）
│   ├── semantic-intent.ts             # 本地 bge-m3 意图相似度计算
│   ├── telemetry-db.ts                # node:sqlite 统一遥测存储（traces / tools / crons / commits / alerts）
│   ├── dashboard-server.ts            # :3100 内网 Web 可观测性实时看板 + API
│   ├── watchdog.ts                    # 硬件温度/磁盘/服务/定时任务健康巡检与飞书异常告警
│   ├── cron-runner.ts                 # 通用调度器：读取 schedules.json，在隔离会话中按时触发任意 Skill
│   ├── git-manager.ts                 # 进化仓库初始化、自动快照 commit、diff 查看与 /undo 回滚
│   ├── session-pool.ts                # 按飞书 chatId 持久化的 Pi AgentSession 池 + USER.md/MEMORY.md 注入
│   ├── feishu-gateway.ts              # 极薄飞书长连接网关（文本/语音/文件/图片/视频收发 + /status /metrics /undo）
│   └── index.ts                       # 宿主启动入口
├── memory/                            # [EVOLVABLE · Git 版本化] 分层认知记忆区
│   ├── USER.md                        # 慢变量：用户研究方向、工程品味、输出格式偏好（仅明确表态/纠偏时更新）
│   ├── MEMORY.md                      # 快变量：当前活跃项目与系统状态（带淘汰机制，严禁混入外部新闻！）
│   └── router_learned_anchors.json    # 从用户手动切换 /ds /think 反馈中自动习得的路由样本
├── .agents/skills/                    # [EVOLVABLE · Git 版本化] 标准 Agent Skills 技能树（热加载免编译）
│   ├── find-skills/SKILL.md           # [元技能] 新需求优先搜索社区现成 Skill / MCP 轮子
│   ├── skill-creator/SKILL.md         # [元技能] 按标准规范创建/修补 SKILL.md 与独立脚本并自测
│   ├── nightly-evolve/SKILL.md        # [元技能] 夜间复盘遥测库中的纠偏、路由漏判与高频重复操作，执行进化
│   ├── daily-intel/                   # [业务技能] RSS/科技源抓取 + 本地 8B 降噪精编早报
│   ├── rl-paper-watch/                # [业务技能] RL × 信用分配论文追踪（整合 Semantic Scholar 顶会与作者实验室背景）
│   └── video-studio/                  # [业务技能] 本地 2080 Ti 双引擎视频工作台（Wan2.2 + HyperFlow H3 Flash）
├── schedules.json                     # [EVOLVABLE · Git 版本化] 声明式定时任务清单（cron -> skill + targetChat）
└── data/                              # [RUNTIME, gitignore] 运行期数据
    ├── telemetry.db                   # SQLite 可观测性与交互轨迹数据库
    ├── knowledge.db                   # SQLite FTS5 + 向量混合知识库索引
    ├── notes/                         # 第二大脑原始 Markdown 归档库
    ├── sessions/                      # Pi 磁盘持久化多轮会话 JSONL
    └── videos/                        # 本地渲染产出的 MP4 文件
```

---

## 四、核心子系统设计规格

### 4.1 可观测性与监控系统（Observability Plane）
- **存储引擎**：Node 22 原生内置 `node:sqlite`（`data/telemetry.db`），零第三方 C++ 编译烦恼，支持毫秒级聚合查询。
- **5 张核心遥测表**：
  1. `traces`：`id, ts, chat_id, kind, input_preview, output_preview, routed_slot, physical_model, route_reason, prompt_tokens, completion_tokens, estimated_cost_cny, duration_ms, is_manual_override, misroute_flag, status, error_msg`
  2. `tool_calls`：`id, trace_id, ts, tool_name, duration_ms, is_error, error_preview`
  3. `cron_runs`：`id, job_id, skill_name, started_at, duration_ms, status, summary_or_error`
  4. `evolution_commits`：`commit_hash, ts, author_trigger, changed_files, summary`
  5. `host_snapshots`（每 60s 采样保留近 7 天）：`ts, gpu_mem_mib, gpu_util_pct, gpu_temp_c, gpu_power_w, ram_used_mib, disk_free_gb, vram_locked_by`
- **4 大核心诊断能力**：
  - **路由误判雷达（Misroute Detector）**：当同一 `chat_id` 在 `ollama/qwen3:8b` 回复后 120 秒内，用户紧接着使用 `/ds` 或 `/think` 发送请求，自动将上一条标记 `misroute_flag = 1`，在 Web 看板高亮并供夜间进化吸收进 `router_learned_anchors.json`。
  - **成本与本地拦截率统计**：按 DeepSeek 官方单价实时计算每日/每周 API 花费（RMB）以及本地 2080 Ti 免费分流占比。
  - **Web 实时看板 (`http://<your-tailscale-ip>:3100`)**：单页轻量深色仪表盘（支持总览指标卡、GPU/显存趋势、最近对话与工具耗时明细、路由误判列表、定时任务状态与一键 `Run Now`、自进化 Git Commit Diff 审阅与一键 `Revert`）。
  - **主动告警（Watchdog）**：当磁盘剩余 `< 15 GB`、GPU 连续 3 分钟 `> 89°C`、核心服务掉线、或定时任务执行报错时，主动推送飞书告警（带冷却去重，不刷屏）。

### 4.2 模式 A 自进化与安全边界
- **写保护边界 (`safety-gate.ts`)**：拦截 `write` / `edit` / `bash` 对 `src/`、`.pi/`、`.env`、`package.json`、`scripts/` 的写入；仅放行 `memory/`、`.agents/skills/`、`schedules.json`、`workspace/`、`data/notes/`。
- **进化版本控制 (`git-manager.ts`)**：将自进化资产纳入 Git 追踪；每轮对话或定时进化若修改了受控进化区文件，自动 `git add` & `git commit -m "evolve(<scope>): <summary>"`，写入 `evolution_commits` 表，并在飞书回复末尾附带：`🧬 自进化已记录 (<short_hash>) · 发送 /undo 可回滚`。

### 4.3 飞书与开源 MCP 插件协同
- **飞书官方 `@larksuiteoapi/lark-mcp`**：挂载至 `.pi/mcp.json`，直接复用应用 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`，赋予 Agent 创建/编辑飞书云文档、读写多维表格（Bitable，如建立“精读论文库”表格）、查询管理日历的能力。
- **Pi `builtin:mcp` + `builtin:tool-search` + `builtin:codemode`**：避免 MCP 工具过多挤占上下文窗口，按需搜索并编排调用。

---

## 五、分步实施与验收路线图（Step-by-Step Checklist）

### Step 1：微内核护栏 + 可观测性看板 (`:3100`) + 模式 A Git 进化底座
- [x] **1.1** 建立标准目录：`AGENTS.md`、`memory/USER.md`、`memory/MEMORY.md`、`memory/router_learned_anchors.json`、`.pi/settings.json`（待 Step 2 启用 MCP 配置）、`.pi/extensions/safety-gate.ts`、`src/safety-gate.ts`、`src/memory-context.ts`。
- [x] **1.2** 实现 `src/telemetry-db.ts`（`node:sqlite` 五张表 + 路由误判自动检测 + 成本估算）与 `src/watchdog.ts`（硬件与定时任务巡检告警）。
- [x] **1.3** 实现 `src/git-manager.ts`（进化区自动 Git Commit、Diff 提取、`/undo` 回滚）并接入 `session-pool.ts`（自动注入精悍的 `USER.md` + `MEMORY.md`）。
- [x] **1.4** 实现 `src/dashboard-server.ts`（监听 `3100` 端口的实时监控 Web 面板）与飞书 `/metrics`、`/undo`、`/evolution` 指令。
- **✅ Step 1 验收门禁**：
  1. `tsc --noEmit` 与全量 `vitest` 单元测试通过；
  2. `http://<your-tailscale-ip>:3100` 可在 Mac 浏览器正常打开，实时展示 2080 Ti GPU 状态、路由分布、对话 Trace 与进化记录；
  3. 飞书发送 `/metrics` 返回体检卡；模拟修改 `memory/USER.md` 自动产生 commit，发 `/undo` 成功回滚；尝试让 Agent 修改 `src/` 被 `safety-gate` 拦截。

### Step 2：启用 Pi 原生 MCP / Codemode + 接入优秀开源插件生态
- [x] **2.1** 在 `.pi/settings.json` 与 `createAgentSession` 中启用 Pi 原生 `builtin:mcp`、`builtin:tool-search`、`builtin:codemode`。
- [x] **2.2** 配置 `.pi/mcp.json` 接入：
  - 飞书官方 `@larksuiteoapi/lark-mcp`（附飞书后台需勾选的云文档/多维表格权限清单）；
  - `@playwright/mcp`（动态网页浏览与抓取）；
  - 学术检索能力（Semantic Scholar / OpenAlex API 封装或 MCP，支持查询顶会发表 Venue、年份、引用数、作者所属机构/实验室）。
  - *实施注记*：`lark-mcp@0.5.1`、`@playwright/mcp@0.0.88`、`openalex-mcp@0.1.8` 均在 Ubuntu 用户空间 `~/.local/mcp` 以 `--ignore-scripts` 固定版本安装（Playwright Chromium 通过 `npmmirror` 下载且无头启动通过）；Semantic Scholar 未授权访问返回 429，故改用 `openalex-mcp`。
- [x] **2.3** 升级本地第二大脑存储为 `SQLite FTS5 + bge-m3 向量` 混合检索（替代旧版 `brain_index.json`，支持关键词精确匹配 + 语义召回双路融合 RRF）。
- **✅ Step 2 验收门禁**：
  1. 在 Ubuntu 终端执行 `pi mcp list` 与在飞书会话中均能正常按需发现并调用 MCP 工具；
  2. 实测创建一篇飞书云文档或多维表格记录成功；
  3. 实测混合知识库对既有笔记的专有名词（如 `CREST`、`FocalRL`）与模糊语义检索均精准命中。

### Step 3：现有业务“去硬编码”——全部迁入 `.agents/skills/` + `schedules.json`
- [x] **3.1** 实现纯通用 `src/cron-runner.ts`（读取 `schedules.json`，到点拉起隔离会话或独立脚本执行指定 Skill，结果记入 `cron_runs` 遥测表并支持 Web 看板一键试跑）。
- [x] **3.2** 迁移三大业务为标准独立 Skill（并从 `src/` 删除旧的业务硬编码）：
  - `.agents/skills/daily-intel/SKILL.md` + 脚本（每日科技情报降噪早报）；
  - `.agents/skills/rl-paper-watch/SKILL.md` + 脚本（迁移原 `paper-push.ts`，**新增 OpenAlex 联查顶会发表 Venue 与作者实验室/机构背景**，支持 arXiv `comment`/`journal_ref` 与作者档案推断兜底，可选同步写入飞书多维表格）；
  - `.agents/skills/video-studio/SKILL.md` + 脚本（封装本地 2080 Ti `Wan2.2-TI2V-5B` 极速与 `HyperFlow H3 Flash` 音画同步双引擎，内置跨进程 `data/vram.lock.json` 互斥锁）。
- **✅ Step 3 验收门禁**：
  1. `src/` 内核代码彻底无业务耦合；
  2. 试跑 `rl-paper-watch` 产出的论文推送完整包含【顶会/发表状态 + 作者实验室背景 + 核心方法 + 参考价值】；
  3. Web 监控看板的 Cron 面板能看到所有定时任务状态并可手动点按钮触发试跑。

### Step 4：点亮「自生长三大回路」（真正会成长的 Personal Agent）
- [x] **4.1** 落地 `.agents/skills/find-skills/SKILL.md` 与 `.agents/skills/skill-creator/SKILL.md`：教会 Agent 遇到新需求先查开源轮子，定制流程自动生成标准 `SKILL.md` + 脚本 + 自测 + 热加载。
- [x] **4.2** 落地动态路由锚点学习：`router.ts` / `semantic-intent.ts` 启动与 `mtime` 变更热重载时合并 `memory/router_learned_anchors.json`。
- [x] **4.3** 落地 `.agents/skills/nightly-evolve/SKILL.md`（写入 `schedules.json` 凌晨 `03:30` 运行）：
  - 仅读取 `telemetry.db` 中的**用户纠偏对话、路由误判记录（`misroute_flag=1`）、高频报错工具、重复多步操作**；
  - 自动执行：① 更新 `memory/USER.md` 偏好；② 修补对应 `SKILL.md` 缺陷；③ 增补 `router_learned_anchors.json`；④ 淘汰 `memory/MEMORY.md` 中已完成状态；⑤ 自动 Git Commit 并在异常/重大进化时在晨间简报附 2 行变更说明（无变更则静默 `NO_CHANGE`）。
- **✅ Step 4 验收门禁**：
  1. **实时教学进化测试**：在飞书对机器人说一句格式纠偏（如 *“以后推论文时都在末尾加一行代码开源地址检查”*），Agent 自动修改 `rl-paper-watch/SKILL.md`、自动生成 Git Commit、Web 看板 `:3100` 实时显示 Diff，且 `/undo` 可一键撤回；
  2. **夜间自进化测试**：手动触发一次 `nightly-evolve`，验证其仅从真实交互轨迹提取偏好/经验/路由锚点，零外部新闻污染、零牵强脑洞。
