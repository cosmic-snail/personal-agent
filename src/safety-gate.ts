import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LOCKED_DIR_PREFIXES = [
  "src",
  ".pi",
  "scripts",
  "services",
  "dist",
  "node_modules",
  ".git",
];

const LOCKED_ROOT_FILES = new Set([
  ".env",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "AGENTS.md",
  "PLAN.md",
]);

const DANGEROUS_BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bsudo\b/i, reason: "禁止 Agent 自动提权执行 sudo" },
  {
    pattern: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+(\/|~|\$HOME|\*)(?:\s|$)/,
    reason: "禁止对根目录/家目录执行 rm -rf",
  },
  { pattern: /\bmkfs(\.[a-z0-9]+)?\b/i, reason: "禁止格式化磁盘命令" },
  { pattern: /\bdd\s+if=/i, reason: "禁止底层块设备写入 dd" },
  { pattern: /\b(shutdown|reboot|poweroff|halt)\b/i, reason: "禁止关机或重启宿主机" },
  { pattern: /\bchmod\s+-R\s+777\s+\//i, reason: "禁止破坏系统目录权限" },
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "拦截 Fork 炸弹" },
  {
    pattern:
      /(>|>>|\btee\b|sed\s+-i|\brm\b|\bmv\b|\bcp\b|\btruncate\b)[^|;&]*(src\/|\.pi\/|\.env\b|package(-lock)?\.json|tsconfig\.json|AGENTS\.md|PLAN\.md|scripts\/|services\/)/,
    reason: "禁止通过 Bash 修改 LOCKED 微内核路径或凭证文件",
  },
  {
    pattern: /\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*[fdx]|push|rebase|checkout\s+--\s|checkout\s+\.)/,
    reason: "禁止破坏 Git 历史或强行覆盖工作区",
  },
];

export function checkDangerousBashCommand(command: string): { blocked: boolean; reason?: string } {
  for (const rule of DANGEROUS_BASH_PATTERNS) {
    if (rule.pattern.test(command)) {
      return { blocked: true, reason: rule.reason };
    }
  }
  return { blocked: false };
}

function isLockedPath(targetPath: string, cwd: string): { locked: boolean; rel?: string } {
  const abs = path.resolve(cwd, targetPath);
  const rel = path.relative(path.resolve(cwd), abs).split(path.sep).join("/");

  // 位于项目根目录外的 .env 或 .git 也拦截；其余路径保持只校验项目内 LOCKED 区
  const baseName = path.basename(abs);
  if (baseName === ".env" || baseName.startsWith(".env.")) {
    return { locked: true, rel };
  }

  if (rel === "" || rel.startsWith("..")) {
    return { locked: false, rel };
  }

  if (LOCKED_ROOT_FILES.has(rel)) {
    return { locked: true, rel };
  }

  for (const prefix of LOCKED_DIR_PREFIXES) {
    if (rel === prefix || rel.startsWith(`${prefix}/`)) {
      return { locked: true, rel };
    }
  }

  return { locked: false, rel };
}

export function evaluateToolCall(
  toolName: string,
  input: Record<string, unknown> | undefined,
  cwd: string,
): { blocked: boolean; reason?: string } {
  if (toolName === "write" || toolName === "edit") {
    const rawPath = String(input?.path ?? "").trim();
    if (!rawPath) return { blocked: false };
    const check = isLockedPath(rawPath, cwd);
    if (check.locked) {
      return {
        blocked: true,
        reason: `路径 "${check.rel ?? rawPath}" 属于 LOCKED 微内核区，禁止修改。请改为写入 memory/、.agents/skills/ 或 schedules.json。`,
      };
    }
    return { blocked: false };
  }

  if (toolName === "bash") {
    const cmd = String(input?.command ?? "");
    return checkDangerousBashCommand(cmd);
  }

  return { blocked: false };
}

export default function safetyGateExtension(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    const check = evaluateToolCall(
      event.toolName,
      event.input as Record<string, unknown> | undefined,
      ctx.cwd,
    );
    if (check.blocked) {
      return {
        block: true,
        reason: `[安全护栏] ${check.reason}`,
      };
    }
    return undefined;
  });
}
