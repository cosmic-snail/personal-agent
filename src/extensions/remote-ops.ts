import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "@sinclair/typebox";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { checkDangerousBashCommand } from "../safety-gate.js";

const execFileAsync = promisify(execFile);

export { checkDangerousBashCommand };

async function runReadOnly(cmd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 8000 });
    return stdout.trim();
  } catch (err) {
    return `(unavailable: ${err instanceof Error ? err.message : String(err)})`;
  }
}

export async function collectServerStatus(): Promise<string> {
  const [gpu, mem, disk, uptime, ollamaPs] = await Promise.all([
    runReadOnly("nvidia-smi", [
      "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw",
      "--format=csv,noheader",
    ]),
    runReadOnly("free", ["-h"]),
    runReadOnly("df", ["-h", "/"]),
    runReadOnly("uptime", []),
    runReadOnly("ollama", ["ps"]),
  ]);

  return [
    "### Ubuntu 宿主机状态",
    `- **负载**: ${uptime}`,
    `- **GPU**: ${gpu}`,
    "",
    "**Ollama 已加载模型**:",
    "```",
    ollamaPs || "(空闲，未加载模型)",
    "```",
    "**内存**:",
    "```",
    mem,
    "```",
    "**磁盘 (`/`)**:",
    "```",
    disk,
    "```",
  ].join("\n");
}

export function createRemoteOpsTools(): ToolDefinition[] {
  const serverStatusTool: ToolDefinition = {
    name: "server_status",
    label: "Ubuntu Server Status",
    description: "查看 Ubuntu 宿主机的 RTX 2080 Ti 显存/温度/功耗、Ollama 已加载模型、内存和磁盘状态。",
    promptSnippet: "server_status: 查看 Ubuntu 2080 Ti GPU、Ollama 显存、内存与磁盘状态",
    parameters: Type.Object({}),
    async execute() {
      const text = await collectServerStatus();
      return {
        content: [{ type: "text", text }],
        details: {},
      };
    },
  };

  return [serverStatusTool];
}

/**
 * Plugin C: 远程干活副驾驶 Pi Extension
 * - 拦截高危 bash 命令（sudo / rm -rf / / shutdown 等）
 * - 注册只读 server_status 巡检工具
 */
export function remoteOpsExtension(pi: ExtensionAPI): void {
  for (const tool of createRemoteOpsTools()) {
    pi.registerTool(tool);
  }

  pi.on("tool_call", async (event) => {
    if (event.toolName === "bash") {
      const cmd = String((event.input as { command?: unknown })?.command ?? "");
      const check = checkDangerousBashCommand(cmd);
      if (check.blocked) {
        return {
          block: true,
          reason: `[安全护栏拦截] ${check.reason}。命令: ${cmd}`,
        };
      }
    }
    return undefined;
  });
}
