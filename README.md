# Personal Agent (Pi Agent + Feishu + Local GPU Hybrid Brain)

基于 **Pi Agent (`@earendil-works/pi-coding-agent`) + 飞书长连接机器人 + 本地 GPU / 云端混合大脑** 构建的自进化个人常驻 AI 助理。

## 核心能力

- **混合大脑四槽位路由 (`src/router.ts`, `src/semantic-intent.ts`)**
  - 基于 Pi `VirtualModel`，结合本地 `bge-m3` 语义意图识别、上下文水位与跨进程显存互斥锁 (`data/vram.lock.json`)，在 `local`（本地 Ollama `qwen3:8b`，0 成本）、`workhorse`（`deepseek-flash`）、`think`（`deepseek-v4-pro`）与 `long_multimodal`（视觉 / 长上下文）间动态分流。
  - 支持飞书内 `/mode auto|local|deepseek|think|gemini` 与单次覆盖 `/local`、`/ds`、`/think`、`/gemini`。
- **多模态飞书交互 (`src/feishu-gateway.ts`, `src/feishu-image.ts`, `src/outbound-files.ts`, `src/feishu-progress.ts`)**
  - **看图**：支持单发图片后提问、图文混排 (`post`)、引用历史图片提问与任务中发图引导。
  - **文件回传**：通过 `send_file_to_user` 工具与 `.mp4` 兜底机制，任意对话或子任务产出的视频/图片/PDF/文档均可直接回传飞书（带路径/符号链接/敏感文件安全校验）。
  - **长任务体验**：支持进度卡片实时刷新、需要人工介入时的独立提醒、任务中途引导 (`steer`) 与 `/stop` 立即中止。
  - **语音与文档**：接入本地 `Faster-Whisper`（飞书语音/音频转写）与 PDF 文本解析。
- **上下文管理与记忆 (`src/context-folding.ts`, `src/episodic-memory.ts`, `src/knowledge-db.ts`)**
  - 非破坏性折叠老旧工具输出与历史图片；支持 `delegate_task` 隔离沙箱子会话；会话压缩/重置时自动归档情景记忆至 `SQLite FTS5 + bge-m3` 混合检索库。
- **开放生态与自进化 (`src/safety-gate.ts`, `src/git-manager.ts`, `src/cron-runner.ts`, `src/dashboard-server.ts`)**
  - **安全护栏 + Git 回滚**：LOCKED 微内核区禁止 Agent 修改；EVOLVABLE 区（`memory/`、`.agents/skills/`、`schedules.json`）变更自动 Git 提交并支持 `/undo` 一键回滚。
  - **MCP + Agent Skills**：通过 `.pi/mcp.json` 挂载飞书 / Playwright / OpenAlex MCP，内置 `daily-intel`、`rl-paper-watch`、`video-studio`、`find-skills`、`skill-creator`、`nightly-evolve` 等标准 Skill。
  - **白盒可观测性**：内置 SQLite 遥测库 (`telemetry.db`)、`:3100` 实时 Web 看板、飞书 `/metrics` 体检卡与 Watchdog 异常告警。

## 快速开始

### 1. 飞书机器人配置

1. 打开 [飞书开放平台](https://open.feishu.cn/app) → 创建企业自建应用并启用 **机器人** 能力。
2. 在 **凭证与基础信息** 获取 `App ID` 和 `App Secret`。
3. 在 **权限管理** 开通核心权限：`im:message`、`im:message:send_as_bot`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:resource`（如需云文档/多维表格/日历 MCP，按需加开 `docx` / `drive` / `bitable` / `calendar` 权限）。
4. 在 **事件与回调** 中选择 **使用长连接接收事件（WebSocket）**（无需公网 IP），订阅 `im.message.receive_v1`，发布版本生效。

### 2. 配置模型凭证（Ubuntu 宿主机）

```bash
# DeepSeek API Key
pi auth login deepseek --api-key

# 可选：登录 Google / Gemini
pi auth login google --no-browser
```

### 3. 本地构建与部署到 Ubuntu

```bash
# 同步代码到 Ubuntu 并自动执行 typecheck / vitest / build
chmod +x scripts/deploy_to_ubuntu.sh
./scripts/deploy_to_ubuntu.sh <your-ubuntu-host>

# 在 Ubuntu 上配置环境变量并启动常驻服务
ssh <your-ubuntu-host>
cd ~/projects/personalAgent
cp .env.example .env
nano .env   # 填入 FEISHU_APP_ID / FEISHU_APP_SECRET / DASHBOARD_PUBLIC_URL 等
systemctl --user enable --now personal-agent
journalctl --user -u personal-agent -f
```

### 4. 本地开发测试

```bash
npm install
npm run typecheck
npm test
npm run build
```
