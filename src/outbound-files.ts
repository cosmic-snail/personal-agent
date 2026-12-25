import fs from "node:fs/promises";
import path from "node:path";

export const FEISHU_FILE_MAX_BYTES = 30 * 1024 * 1024;
export const FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export type OutboundKind = "image" | "video" | "file";
export type FeishuFileType = "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream";

export interface OutboundClassification {
  kind: OutboundKind;
  feishuFileType: FeishuFileType;
}

export interface ValidatedOutboundFile {
  absPath: string;
  size: number;
  kind: OutboundKind;
  feishuFileType: FeishuFileType;
}

const SENSITIVE_DIR_SEGMENTS = new Set([".git", ".ssh", ".config", ".pi", "node_modules"]);
const SENSITIVE_FILE_RE =
  /^\.env|auth\.json|sso-state|cookie|secret|token|keys?\.json|\.pem$|\.key$|\.db$|\.sqlite|\.jsonl$/i;

export function classifyOutbound(filePath: string): OutboundClassification {
  const ext = path.extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext)) {
    return { kind: "image", feishuFileType: "stream" };
  }
  if (ext === ".mp4") {
    return { kind: "video", feishuFileType: "mp4" };
  }
  if (ext === ".pdf") {
    return { kind: "file", feishuFileType: "pdf" };
  }
  if (ext === ".doc" || ext === ".docx") {
    return { kind: "file", feishuFileType: "doc" };
  }
  if (ext === ".xls" || ext === ".xlsx" || ext === ".csv") {
    return { kind: "file", feishuFileType: "xls" };
  }
  if (ext === ".ppt" || ext === ".pptx") {
    return { kind: "file", feishuFileType: "ppt" };
  }
  return { kind: "file", feishuFileType: "stream" };
}

function isInsideRoot(targetReal: string, rootReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export async function validateOutboundPath(
  rawPath: string,
  roots: string[],
): Promise<ValidatedOutboundFile> {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("文件路径不能为空");
  }
  if (roots.length === 0) {
    throw new Error("未配置允许外发的目录");
  }

  const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(roots[0], trimmed);

  let absPath: string;
  try {
    absPath = await fs.realpath(candidate);
  } catch {
    throw new Error(`找不到要发送的文件：${trimmed}`);
  }

  const stat = await fs.stat(absPath);
  if (!stat.isFile()) {
    throw new Error(`目标路径不是普通文件：${trimmed}`);
  }

  const resolvedRoots: string[] = [];
  for (const r of roots) {
    try {
      resolvedRoots.push(await fs.realpath(r));
    } catch {
      // 忽略不存在的根目录
    }
  }

  if (!resolvedRoots.some((rootReal) => isInsideRoot(absPath, rootReal))) {
    throw new Error("出于安全考虑，禁止外发允许目录以外的文件");
  }

  const segments = absPath.split(path.sep);
  const fileName = path.basename(absPath);
  if (
    segments.some((seg) => SENSITIVE_DIR_SEGMENTS.has(seg)) ||
    SENSITIVE_FILE_RE.test(fileName)
  ) {
    throw new Error("出于安全考虑，禁止外发该文件");
  }

  if (stat.size <= 0) {
    throw new Error("文件为空，无法发送");
  }

  const { kind, feishuFileType } = classifyOutbound(absPath);
  const maxBytes = kind === "image" ? FEISHU_IMAGE_MAX_BYTES : FEISHU_FILE_MAX_BYTES;
  if (stat.size > maxBytes) {
    throw new Error("文件超过飞书上限（图片 10MB / 文件 30MB）");
  }

  return { absPath, size: stat.size, kind, feishuFileType };
}

export function extractMp4Paths(text: string): string[] {
  const re = /(?:\/[\w.\-\/\u4e00-\u9fa5]+|data\/[\w.\-\/]+)\.mp4\b/g;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(re)) {
    const p = match[0];
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}
