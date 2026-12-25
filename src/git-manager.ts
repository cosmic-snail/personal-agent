import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TelemetryDB } from "./telemetry-db.js";

const execFileAsync = promisify(execFile);

export const EVOLVABLE_PATHS = ["memory", ".agents/skills", "schedules.json"] as const;

const HASH_RE = /^[0-9a-f]{4,40}$/;

export interface EvolutionCommitResult {
  hash: string;
  files: string[];
  summary: string;
}

export interface EvolutionLogItem {
  hash: string;
  fullHash: string;
  ts: string;
  summary: string;
  reverted: boolean;
}

export interface RevertResult {
  reverted: string;
  newHash: string;
  files: string[];
}

function inferScope(files: string[]): string {
  const first = files[0] ?? "";
  if (first.startsWith("memory/") || first === "memory") return "memory";
  if (first.startsWith(".agents/skills")) return "skills";
  if (first === "schedules.json") return "schedules";
  return first.split("/")[0] || "misc";
}

function sanitizeHint(hint: string): string {
  return hint.replace(/\s+/g, " ").trim().slice(0, 60) || "auto update";
}

/**
 * 模式 A 自进化 Git 管理器：
 * - 所有 git 命令串行排队，避免 index.lock 竞争
 * - 用 fs.existsSync(<root>/.git) 检测仓库，防止向上误命中 / 下的仓库
 */
export class GitManager {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly projectRoot: string,
    private readonly telemetry?: TelemetryDB,
  ) {}

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async git(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
      cwd: this.projectRoot,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.trimEnd();
  }

  public hasRepo(): boolean {
    return fs.existsSync(path.join(this.projectRoot, ".git"));
  }

  public async ensureRepo(): Promise<{ initialized: boolean }> {
    return this.runSerialized(async () => {
      if (this.hasRepo()) {
        return { initialized: false };
      }
      await this.git(["init", "-b", "main"]);
      await this.git(["config", "user.name", "personal-agent"]);
      await this.git(["config", "user.email", "agent@localhost"]);
      await this.git(["add", "-A"]);
      const status = await this.git(["status", "--porcelain"]);
      if (status.trim()) {
        await this.git(["commit", "-m", "chore: init evolution repo"]);
      }
      return { initialized: true };
    });
  }

  private async existingEvolvablePaths(): Promise<string[]> {
    const out: string[] = [];
    for (const p of EVOLVABLE_PATHS) {
      if (fs.existsSync(path.join(this.projectRoot, p))) {
        out.push(p);
        continue;
      }
      // 路径被删除但仍在 git index 中时也要纳入 add/status，才能提交删除
      const tracked = await this.git(["ls-files", "--", p]).catch(() => "");
      if (tracked.trim()) out.push(p);
    }
    return out;
  }

  public async commitEvolution(
    trigger: string,
    hint: string,
  ): Promise<EvolutionCommitResult | null> {
    return this.runSerialized(async () => {
      if (!this.hasRepo()) return null;
      const targets = await this.existingEvolvablePaths();
      if (targets.length === 0) return null;

      const statusRaw = await this.git(["status", "--porcelain", "--", ...targets]);
      const lines = statusRaw
        .split("\n")
        .map((l) => l.trimEnd())
        .filter(Boolean);
      if (lines.length === 0) return null;

      const files = lines.map((line) => line.slice(3).trim().replace(/^"(.*)"$/, "$1"));
      const scope = inferScope(files);
      const summary = `evolve(${scope}): ${sanitizeHint(hint)}`;

      await this.git(["add", "-A", "--", ...targets]);
      // 再确认确实有 staged 变化
      const staged = await this.git(["diff", "--cached", "--name-only"]);
      if (!staged.trim()) return null;

      await this.git(["commit", "-m", summary]);
      const hash = (await this.git(["rev-parse", "--short", "HEAD"])).trim();
      const ts = new Date().toISOString();

      this.telemetry?.recordCommit({
        commitHash: hash,
        ts,
        authorTrigger: trigger,
        changedFiles: files,
        summary,
      });

      return { hash, files, summary };
    });
  }

  private async revertedFullHashes(): Promise<Set<string>> {
    const out = await this.git([
      "log",
      "--format=%B",
      "--grep",
      "This reverts commit",
    ]).catch(() => "");
    const set = new Set<string>();
    for (const m of out.matchAll(/This reverts commit ([0-9a-f]{40})/g)) {
      if (m[1]) set.add(m[1]);
    }
    return set;
  }

  public async listEvolution(limit = 20): Promise<EvolutionLogItem[]> {
    return this.runSerialized(async () => {
      if (!this.hasRepo()) return [];
      const safeLimit = Math.min(Math.max(Math.round(limit), 1), 100);
      const [out, revertedSet] = await Promise.all([
        this.git([
          "log",
          "--grep",
          "^evolve",
          "--format=%H|%h|%cI|%s",
          "-n",
          String(safeLimit),
        ]).catch(() => ""),
        this.revertedFullHashes(),
      ]);
      if (!out.trim()) return [];
      return out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [fullHash, hash, ts, ...rest] = line.split("|");
          return {
            hash: hash ?? "",
            fullHash: fullHash ?? "",
            ts: ts ?? "",
            summary: rest.join("|"),
            reverted: revertedSet.has(fullHash ?? ""),
          };
        })
        .filter((it) => it.hash);
    });
  }

  public async diff(hash: string): Promise<string> {
    if (!HASH_RE.test(hash)) {
      throw new Error(`非法 commit hash: ${hash}`);
    }
    return this.runSerialized(async () => {
      if (!this.hasRepo()) throw new Error("Git 仓库尚未初始化");
      const out = await this.git(["show", "--stat", "--patch", hash]);
      return out.length > 20_000 ? `${out.slice(0, 20_000)}\n...(diff 已截断至 20000 字符)` : out;
    });
  }

  private async revertUnsafe(hash: string): Promise<RevertResult> {
    if (!HASH_RE.test(hash)) {
      throw new Error(`非法 commit hash: ${hash}`);
    }
    if (!this.hasRepo()) {
      throw new Error("Git 仓库尚未初始化");
    }
    const fullHash = (await this.git(["rev-parse", hash])).trim();
    const revertedSet = await this.revertedFullHashes();
    if (revertedSet.has(fullHash)) {
      throw new Error(`已回滚过该提交 ${hash}`);
    }

    const shortHash = (await this.git(["rev-parse", "--short", fullHash])).trim();
    const origSubjectRaw = await this.git(["log", "-1", "--format=%s", fullHash]);
    const origSubject = origSubjectRaw.replace(/\s+/g, " ").trim().slice(0, 50);

    const filesOut = await this.git(["show", "--name-only", "--pretty=format:", fullHash]);
    const files = filesOut
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);

    const commitTitle = `revert(evolve): undo ${shortHash} · ${origSubject}`;

    try {
      await this.git(["revert", "--no-commit", fullHash]);
      await this.git(["commit", "-m", commitTitle, "-m", `This reverts commit ${fullHash}.`]);
    } catch (err) {
      await this.git(["revert", "--abort"]).catch(async () => {
        await this.git(["reset", "--merge"]).catch(() => undefined);
      });
      throw new Error(
        `回滚 ${hash} 时发生冲突，已自动中止: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const newHash = (await this.git(["rev-parse", "--short", "HEAD"])).trim();
    this.telemetry?.recordCommit({
      commitHash: newHash,
      ts: new Date().toISOString(),
      authorTrigger: "undo",
      changedFiles: files,
      summary: commitTitle,
    });

    return { reverted: hash, newHash, files };
  }

  public async revert(hash: string): Promise<RevertResult> {
    return this.runSerialized(() => this.revertUnsafe(hash));
  }

  public async undoLast(): Promise<RevertResult> {
    return this.runSerialized(async () => {
      if (!this.hasRepo()) {
        throw new Error("Git 仓库尚未初始化");
      }
      const [out, revertedSet] = await Promise.all([
        this.git(["log", "--grep", "^evolve", "--format=%H|%h", "-n", "50"]).catch(() => ""),
        this.revertedFullHashes(),
      ]);
      const target = out
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [fullHash, hash] = line.split("|");
          return { fullHash: fullHash ?? "", hash: hash ?? "" };
        })
        .find((it) => it.fullHash && it.hash && !revertedSet.has(it.fullHash));
      if (!target) {
        throw new Error("没有可回滚的自进化提交");
      }
      return this.revertUnsafe(target.hash);
    });
  }
}
