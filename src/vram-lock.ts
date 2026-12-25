import fs from "node:fs";
import path from "node:path";

/**
 * 全局 GPU 显存互斥锁状态（供视频生成脚本与混合大脑路由器跨进程共享）
 * 当 ComfyUI / Wan2.2 / HyperFlow H3 持有锁时，路由器自动将聊天流量切至云端，不唤醒本地 Ollama 抢占 11GB 显存。
 */
let activeVideoTask: string | null = null;
let waitQueue: Promise<void> = Promise.resolve();
let configuredLockFile: string | null = null;

interface ExternalLockPayload {
  task?: string;
  pid?: number;
  startedAt?: string;
}

export function setVramLockFile(filePath: string): void {
  configuredLockFile = filePath;
}

function getLockFilePath(): string {
  if (configuredLockFile) return configuredLockFile;
  const dataDir = process.env.AGENT_DATA_DIR ?? path.join(process.cwd(), "data");
  return path.join(dataDir, "vram.lock.json");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function readExternalLock(): ExternalLockPayload | null {
  const lockPath = getLockFilePath();
  if (!fs.existsSync(lockPath)) return null;
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as ExternalLockPayload;
    if (parsed.pid && !isPidAlive(parsed.pid)) {
      fs.unlinkSync(lockPath);
      return null;
    }
    return parsed.task ? parsed : null;
  } catch {
    return null;
  }
}

function writeLockFile(taskName: string): void {
  try {
    const lockPath = getLockFilePath();
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        task: taskName,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      }),
      "utf8",
    );
  } catch {
    // 非致命：内存锁依然有效
  }
}

function clearLockFile(): void {
  try {
    const lockPath = getLockFilePath();
    if (fs.existsSync(lockPath)) {
      const raw = fs.readFileSync(lockPath, "utf8");
      const parsed = JSON.parse(raw) as ExternalLockPayload;
      if (!parsed.pid || parsed.pid === process.pid) {
        fs.unlinkSync(lockPath);
      }
    }
  } catch {
    // ignore
  }
}

export function isVramLocked(): boolean {
  return activeVideoTask !== null || readExternalLock() !== null;
}

export function getActiveVramTask(): string | null {
  return activeVideoTask ?? readExternalLock()?.task ?? null;
}

export async function withVramLock<T>(taskName: string, fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = waitQueue;
  waitQueue = new Promise<void>((resolve) => {
    release = resolve;
  });

  await prev;
  activeVideoTask = taskName;
  writeLockFile(taskName);
  try {
    return await fn();
  } finally {
    activeVideoTask = null;
    clearLockFile();
    release();
  }
}
