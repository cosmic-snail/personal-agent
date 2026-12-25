import { describe, expect, it } from "vitest";
import { checkDangerousBashCommand } from "../src/extensions/remote-ops.js";

describe("Remote Ops Safety Guardrail", () => {
  it("blocks sudo and destructive commands", () => {
    expect(checkDangerousBashCommand("sudo apt update").blocked).toBe(true);
    expect(checkDangerousBashCommand("rm -rf /").blocked).toBe(true);
    expect(checkDangerousBashCommand("shutdown -h now").blocked).toBe(true);
    expect(checkDangerousBashCommand("dd if=/dev/zero of=/dev/sda").blocked).toBe(true);
  });

  it("allows safe read-only and project commands", () => {
    expect(checkDangerousBashCommand("nvidia-smi").blocked).toBe(false);
    expect(checkDangerousBashCommand("git status && npm test").blocked).toBe(false);
    expect(checkDangerousBashCommand("ls -la ~/projects").blocked).toBe(false);
  });
});
