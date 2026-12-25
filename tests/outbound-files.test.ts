import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyOutbound,
  extractMp4Paths,
  FEISHU_FILE_MAX_BYTES,
  FEISHU_IMAGE_MAX_BYTES,
  validateOutboundPath,
} from "../src/outbound-files.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true });
  }
});

describe("outbound-files", () => {
  it("classifies image, video, and office/pdf/generic files accurately", () => {
    expect(classifyOutbound("shot.PNG")).toEqual({ kind: "image", feishuFileType: "stream" });
    expect(classifyOutbound("clip.mp4")).toEqual({ kind: "video", feishuFileType: "mp4" });
    expect(classifyOutbound("paper.pdf")).toEqual({ kind: "file", feishuFileType: "pdf" });
    expect(classifyOutbound("notes.docx")).toEqual({ kind: "file", feishuFileType: "doc" });
    expect(classifyOutbound("data.xlsx")).toEqual({ kind: "file", feishuFileType: "xls" });
    expect(classifyOutbound("deck.pptx")).toEqual({ kind: "file", feishuFileType: "ppt" });
    expect(classifyOutbound("archive.zip")).toEqual({ kind: "file", feishuFileType: "stream" });
  });

  it("allows valid png, mp4, and pdf inside allowed roots", async () => {
    const root = await makeTempDir("pa-outbound-");
    const pngPath = path.join(root, "frame.png");
    const mp4Path = path.join(root, "a.mp4");
    const pdfPath = path.join(root, "r.pdf");

    await fs.writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await fs.writeFile(mp4Path, Buffer.from("fake-mp4-bytes"));
    await fs.writeFile(pdfPath, Buffer.from("%PDF-1.4\n"));

    const resPng = await validateOutboundPath(pngPath, [root]);
    expect(resPng.kind).toBe("image");

    const resMp4 = await validateOutboundPath("a.mp4", [root]);
    expect(resMp4.kind).toBe("video");
    expect(resMp4.feishuFileType).toBe("mp4");

    const resPdf = await validateOutboundPath(pdfPath, [root]);
    expect(resPdf.kind).toBe("file");
    expect(resPdf.feishuFileType).toBe("pdf");
  });

  it("rejects outside-root, sensitive, symlink-escaped, empty, and oversized files", async () => {
    const root = await makeTempDir("pa-outbound-root-");
    const outside = await makeTempDir("pa-outbound-out-");

    const outsideFile = path.join(outside, "secret.txt");
    await fs.writeFile(outsideFile, "outside");
    await expect(validateOutboundPath(outsideFile, [root])).rejects.toThrow(/安全/);

    const envFile = path.join(root, ".env");
    await fs.writeFile(envFile, "KEY=VAL");
    await expect(validateOutboundPath(envFile, [root])).rejects.toThrow(/安全/);

    const ssoFile = path.join(root, "sso-state.json");
    await fs.writeFile(ssoFile, "{}");
    await expect(validateOutboundPath(ssoFile, [root])).rejects.toThrow(/安全/);

    const dbFile = path.join(root, "x.db");
    await fs.writeFile(dbFile, "sqlite");
    await expect(validateOutboundPath(dbFile, [root])).rejects.toThrow(/安全/);

    const gitDir = path.join(root, ".git");
    await fs.mkdir(gitDir, { recursive: true });
    const gitFile = path.join(gitDir, "config");
    await fs.writeFile(gitFile, "[core]");
    await expect(validateOutboundPath(gitFile, [root])).rejects.toThrow(/安全/);

    const symlinkPath = path.join(root, "escape.txt");
    await fs.symlink(outsideFile, symlinkPath);
    await expect(validateOutboundPath(symlinkPath, [root])).rejects.toThrow(/安全/);

    const emptyFile = path.join(root, "empty.mp4");
    await fs.writeFile(emptyFile, Buffer.alloc(0));
    await expect(validateOutboundPath(emptyFile, [root])).rejects.toThrow(/空/);

    const bigMp4 = path.join(root, "big.mp4");
    await fs.writeFile(bigMp4, Buffer.from("x"));
    await fs.truncate(bigMp4, FEISHU_FILE_MAX_BYTES + 1024 * 1024);
    await expect(validateOutboundPath(bigMp4, [root])).rejects.toThrow(/上限/);

    const bigPng = path.join(root, "big.png");
    await fs.writeFile(bigPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fs.truncate(bigPng, FEISHU_IMAGE_MAX_BYTES + 1024);
    await expect(validateOutboundPath(bigPng, [root])).rejects.toThrow(/上限/);
  });

  it("extracts and deduplicates mp4 paths from tool output text", () => {
    const sample = [
      'result: {"mp4Path":"/home/user/projects/personalAgent/data/videos/a_1.mp4"}',
      "also saved data/videos/b.mp4 and duplicate /home/user/projects/personalAgent/data/videos/a_1.mp4",
      "ignore image.png and data/videos/b.mp4",
    ].join("\n");
    expect(extractMp4Paths(sample)).toEqual([
      "/home/user/projects/personalAgent/data/videos/a_1.mp4",
      "data/videos/b.mp4",
    ]);
  });
});
