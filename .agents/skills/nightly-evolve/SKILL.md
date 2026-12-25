---
name: nightly-evolve
description: 元技能：夜间复盘 telemetry.db 中的真实用户纠偏、路由误判、高频报错工具与失败任务，精准执行最小自进化并在无变更时静默输出 NO_CHANGE。
---

# Nightly Evolve（夜间自进化复盘）

仅基于**真实交互轨迹与系统遥测**做克制、可回滚的微进化。

## 执行步骤

1. **提取真实信号**：执行以下命令读取近 24 小时的遥测信号（JSON）：
   ```bash
   node .agents/skills/nightly-evolve/scripts/extract-signals.mjs --hours 24
   ```
2. **严格信息边界（强制红线）**：
   - **严禁**读取 `data/notes/`、每日早报或任何外部新闻/论文内容。
   - **严禁**把一次性提问、临时测试或偶然话题泛化为长期偏好。
   - **严禁**编造“跨界灵感”、脑洞或凑字数的建议。
   - **严禁**触碰 `src/`、`.pi/`、`.env`、`package.json` 等 LOCKED 文件。
3. **仅针对高置信真实信号执行最小修改**：
   - `misroutes` 非空且含 `targetSlot`（`workhorse` 或 `think`）：将脱敏后的用户原话去重追加到 `memory/router_learned_anchors.json`（每项格式 `{"slot":"workhorse"|"think","text":"..."}`，自动热重载生效）。
   - `userCorrections` 含有明确的**长期偏好或输出格式纠偏**：最小化补充进 `memory/USER.md` 或对应 `.agents/skills/<name>/SKILL.md`。
   - `memory/MEMORY.md` 中若有已完成/过时的项目状态：精简更新为最新状态。
   - `toolErrors` / `failedCrons` 明显指向某个 Skill 脚本的明确缺陷：修补对应 Skill 脚本并跑 `node --check` 自测。
4. **严格输出协议**：
   - **若无任何高置信需要修改的信号**：不做任何文件改动，**最终回复严格只输出 `NO_CHANGE`**（调度器将静默跳过飞书推送）。
   - **若实际修改了文件**：最终回复只输出 **2 行以内简洁中文摘要**（说明改了哪些文件、依据哪条真实信号、并提示 `/undo` 可回滚）。
