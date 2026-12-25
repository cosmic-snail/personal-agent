---
name: skill-creator
description: 元技能：按 Agent Skills 标准在 .agents/skills/ 下创建或修补 SKILL.md 与独立脚本，支持自测与 schedules.json 定时热加载。
---

# Skill Creator（标准 Skill 创建与修补规范）

所有可自进化的新能力必须以标准 [Agent Skills](https://agentskills.io) 形式落在 `.agents/skills/<name>/` 中，热加载免编译、自动纳入 Git 版本控制并支持 `/undo`。

## 1. 目录与 Frontmatter 规范
```text
.agents/skills/<skill-name>/
├── SKILL.md             # 必需：YAML frontmatter + 清晰操作说明
└── scripts/
    └── run.mjs          # 可选：纯 Node 22 ESM 独立脚本（零额外 npm 依赖）
```

`SKILL.md` 开头必须包含合法 YAML frontmatter：
```yaml
---
name: <skill-name>       # 小写字母、数字、连字符，与父目录名一致，≤64 字符
description: <一句话说明> # 供路由器与 Agent 按需加载判断，≤1024 字符
---
```

## 2. 脚本与定时任务约定
- 优先使用 Node 22 内置模块（`node:fs/promises`、`node:path`、`node:sqlite`、原生 `fetch`），避免往 `package.json` 塞依赖。
- 严禁在脚本或文档中硬编码 API Key / Secret / Cookie，凭证一律从环境变量读取。
- 若需要定时执行，在根目录 `schedules.json` 的 `jobs` 数组中追加任务（支持 `mode: "script"` 或 `mode: "agent"`），保存后 `CronRunner` 下一分钟热生效，无需重启。
- 若任务无需每次发消息，约定“无变更时严格只输出 `NO_CHANGE`”，调度器会自动静默跳过推送。

## 3. 强制自测门禁
创建或修改 Skill 后必须执行：
1. 若包含 `.mjs` 脚本，先运行 `node --check .agents/skills/<name>/scripts/<file>.mjs`。
2. 支持并运行一次 `--dry-run` 或最小测试，确认退出码为 0、输出格式符合预期。
3. 改动会被宿主自动 `git commit`；回复中简述新增/修改的文件及用途，并提醒可用 `/undo` 回滚。
