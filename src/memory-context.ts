import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_SECTION_CHARS = 3000;

function readSnippet(filePath: string): string {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return "";
    return raw.length > MAX_SECTION_CHARS ? raw.slice(0, MAX_SECTION_CHARS) : raw;
  } catch {
    return "";
  }
}

export interface MemoryContextOptions {
  /** 是否为主伴侣会话（主会话注入 delegate_task 主从分工规则；隔离子会话不注入） */
  isMainCompanion?: boolean;
}

export function createMemoryContextExtension(
  opts: MemoryContextOptions = {},
): (pi: ExtensionAPI) => void {
  return function memoryContextExtension(pi: ExtensionAPI): void {
    pi.on("before_agent_start", async (event, ctx) => {
      const userMd = readSnippet(path.join(ctx.cwd, "memory", "USER.md"));
      const memoryMd = readSnippet(path.join(ctx.cwd, "memory", "MEMORY.md"));

      const sections: string[] = [];
      if (userMd) {
        sections.push(`## 用户画像 (memory/USER.md)\n${userMd}`);
      }
      if (memoryMd) {
        sections.push(`## 当前记忆 (memory/MEMORY.md)\n${memoryMd}`);
      }

      const ownerOpenId = process.env.FEISHU_OWNER_OPEN_ID?.trim();
      if (ownerOpenId) {
        sections.push(
          `## 飞书协作约定\n- 用户 open_id: ${ownerOpenId}\n- 通过 lark MCP 以应用身份创建云文档/多维表格后，必须调用权限接口把该 open_id 加为 full_access 协作者，并在回复中给出文档链接。`,
        );
      }

      if (opts.isMainCompanion) {
        sections.push(
          [
            "## 主伴侣会话与子任务沙箱分工（保持主对话清爽）",
            "- **主会话直接处理**：日常问答、翻译润色、单步记/查第二大脑（`brain_save` / `brain_search`）、看服务器状态（`server_health`）、修改单处 `memory/` 或 `SKILL.md`。",
            "- **调用 `delegate_task` 委派子任务沙箱**：预计需要 ≥3 步工具试错的复杂任务（如编写并调试脚本、浏览器/Playwright 自动化探索、抓取探测陌生网页接口、长篇多源对比调研）。子任务会在独立上下文中完成试错并只把干净结论与产物路径带回主会话。",
            "- **历史轨迹按需检索**：早期已完结的旧任务不再堆积在当前上下文摘要中；当新任务涉及过去做过的方案、接口结论或历史坑点时，主动调用 `brain_search` 检索已自动归档的情景记忆（`episode`）与笔记。",
          ].join("\n"),
        );
      }

      if (sections.length === 0) return undefined;

      return {
        systemPrompt: `${event.systemPrompt}\n\n${sections.join("\n\n")}\n`,
      };
    });
  };
}

export default createMemoryContextExtension({ isMainCompanion: false });
