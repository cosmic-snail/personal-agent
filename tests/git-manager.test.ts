import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitManager } from "../src/git-manager.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("GitManager", () => {
  it("commits only EVOLVABLE paths, ignores src/, and undoes cleanly", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "git-evo-test-"));
    tmpDirs.push(dir);

    await fs.mkdir(path.join(dir, "memory"), { recursive: true });
    await fs.mkdir(path.join(dir, "src"), { recursive: true });
    await fs.writeFile(path.join(dir, "memory", "USER.md"), "# USER\n- 原始偏好\n", "utf8");
    await fs.writeFile(path.join(dir, "src", "x.ts"), "export const a = 1;\n", "utf8");

    const git = new GitManager(dir);
    const initRes = await git.ensureRepo();
    expect(initRes.initialized).toBe(true);

    // 仅修改 LOCKED 区的 src/x.ts 不应产生进化提交
    await fs.writeFile(path.join(dir, "src", "x.ts"), "export const a = 2;\n", "utf8");
    expect(await git.commitEvolution("chat", "should ignore src")).toBeNull();

    // 修改 EVOLVABLE 区的 memory/USER.md 应产生 evolve(memory) 提交
    await fs.writeFile(
      path.join(dir, "memory", "USER.md"),
      "# USER\n- 原始偏好\n- 新增测试偏好\n",
      "utf8",
    );
    const committed = await git.commitEvolution("chat", "更新用户偏好");
    expect(committed).not.toBeNull();
    expect(committed?.hash).toMatch(/^[0-9a-f]{4,}$/);
    expect(committed?.summary).toContain("evolve(memory)");

    const list = await git.listEvolution(5);
    expect(list).toHaveLength(1);
    expect(list[0].hash).toBe(committed?.hash);

    const diffText = await git.diff(committed!.hash);
    expect(diffText).toContain("新增测试偏好");

    const rev = await git.undoLast();
    expect(rev.reverted).toBe(committed?.hash);

    const restored = await fs.readFile(path.join(dir, "memory", "USER.md"), "utf8");
    expect(restored).toBe("# USER\n- 原始偏好\n");
  });

  it("skips already-reverted commits on undoLast and rejects duplicate revert", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "git-evo-undo-test-"));
    tmpDirs.push(dir);

    await fs.mkdir(path.join(dir, "memory"), { recursive: true });
    const userPath = path.join(dir, "memory", "USER.md");
    const initial = "# USER\n- base\n";
    await fs.writeFile(userPath, initial, "utf8");

    const git = new GitManager(dir);
    await git.ensureRepo();

    // 顺序产生 A、B 两次自进化提交
    const vA = "# USER\n- base\n- A\n";
    await fs.writeFile(userPath, vA, "utf8");
    const commitA = await git.commitEvolution("chat", "add A");
    expect(commitA).not.toBeNull();

    const vB = "# USER\n- base\n- A\n- B\n";
    await fs.writeFile(userPath, vB, "utf8");
    const commitB = await git.commitEvolution("chat", "add B");
    expect(commitB).not.toBeNull();

    // 第一次 undoLast 回滚 B
    const rev1 = await git.undoLast();
    expect(rev1.reverted).toBe(commitB!.hash);
    expect(await fs.readFile(userPath, "utf8")).toBe(vA);

    // 重复 revert B 应抛错
    await expect(git.revert(commitB!.hash)).rejects.toThrow("已回滚过");

    // 第二次 undoLast 跳过已回滚的 B，回滚 A
    const rev2 = await git.undoLast();
    expect(rev2.reverted).toBe(commitA!.hash);
    expect(await fs.readFile(userPath, "utf8")).toBe(initial);

    // 第三次 undoLast 无可回滚提交
    await expect(git.undoLast()).rejects.toThrow("没有可回滚");

    const list = await git.listEvolution(10);
    expect(list).toHaveLength(2);
    expect(list.find((it) => it.hash === commitA!.hash)?.reverted).toBe(true);
    expect(list.find((it) => it.hash === commitB!.hash)?.reverted).toBe(true);
  });
});
