import { describe, expect, it } from "vitest";
import { evaluateToolCall } from "../src/safety-gate.js";

const CWD = "/home/user/projects/personalAgent";

describe("safety-gate", () => {
  it("blocks writes and edits to LOCKED paths", () => {
    expect(evaluateToolCall("write", { path: "src/index.ts" }, CWD).blocked).toBe(true);
    expect(evaluateToolCall("edit", { path: ".env" }, CWD).blocked).toBe(true);
    expect(evaluateToolCall("write", { path: ".pi/mcp.json" }, CWD).blocked).toBe(true);
    expect(evaluateToolCall("edit", { path: "package.json" }, CWD).blocked).toBe(true);
    expect(evaluateToolCall("write", { path: "AGENTS.md" }, CWD).blocked).toBe(true);
  });

  it("allows writes to EVOLVABLE paths", () => {
    expect(evaluateToolCall("write", { path: "memory/USER.md" }, CWD).blocked).toBe(false);
    expect(evaluateToolCall("edit", { path: ".agents/skills/x/SKILL.md" }, CWD).blocked).toBe(
      false,
    );
    expect(evaluateToolCall("write", { path: "schedules.json" }, CWD).blocked).toBe(false);
    expect(evaluateToolCall("write", { path: "data/notes/2026-12-23/a.md" }, CWD).blocked).toBe(
      false,
    );
  });

  it("blocks dangerous and locked-path mutating bash commands", () => {
    expect(evaluateToolCall("bash", { command: "echo x > src/a.ts" }, CWD).blocked).toBe(true);
    expect(
      evaluateToolCall("bash", { command: "sed -i 's/a/b/' package.json" }, CWD).blocked,
    ).toBe(true);
    expect(evaluateToolCall("bash", { command: "git reset --hard HEAD~1" }, CWD).blocked).toBe(
      true,
    );
    expect(evaluateToolCall("bash", { command: "sudo systemctl restart ollama" }, CWD).blocked).toBe(
      true,
    );
  });

  it("allows safe read-only bash commands", () => {
    expect(evaluateToolCall("bash", { command: "ls src" }, CWD).blocked).toBe(false);
    expect(evaluateToolCall("bash", { command: "git log -n 5" }, CWD).blocked).toBe(false);
    expect(evaluateToolCall("bash", { command: "cat src/index.ts" }, CWD).blocked).toBe(false);
  });
});
