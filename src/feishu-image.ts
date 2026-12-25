export const PENDING_IMAGE_TTL_MS = 10 * 60 * 1000;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGES_PER_TURN = 4;

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const MIME_EXT: Record<SupportedImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export function imageExtForMime(mime: SupportedImageMime): string {
  return MIME_EXT[mime];
}

/**
 * 通过魔数识别图片 MIME 类型（不信任文件名或请求头）
 */
export function detectImageMime(buf: Buffer): SupportedImageMime | null {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export function bufferToImageContent(buf: Buffer): ImageContent {
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new Error("图片超过 8MB，请压缩后再发");
  }
  const mimeType = detectImageMime(buf);
  if (!mimeType) {
    throw new Error("不支持的图片格式");
  }
  return {
    type: "image",
    data: buf.toString("base64"),
    mimeType,
  };
}

interface PostElement {
  tag?: string;
  text?: string;
  image_key?: string;
}

interface PostBody {
  title?: string;
  content?: PostElement[][];
}

/**
 * 解析飞书 post（富文本图文混排）消息，同时兼容直铺与语言包裹（如 { zh_cn: { title, content } }）
 */
export function parsePostContent(raw: string): { text: string; imageKeys: string[] } {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { text: raw.replace(/@_user_\d+\s*/g, "").trim(), imageKeys: [] };
  }

  let body: PostBody = parsed as PostBody;
  if (!Array.isArray(body.content)) {
    const firstLangKey = Object.keys(parsed).find((k) => {
      const val = parsed[k];
      return Boolean(val && typeof val === "object" && Array.isArray((val as PostBody).content));
    });
    if (firstLangKey) {
      body = parsed[firstLangKey] as PostBody;
    }
  }

  const lines: string[] = [];
  const imageKeys: string[] = [];

  if (typeof body.title === "string" && body.title.trim()) {
    lines.push(body.title.trim());
  }

  if (Array.isArray(body.content)) {
    for (const row of body.content) {
      if (!Array.isArray(row)) continue;
      const parts: string[] = [];
      for (const el of row) {
        if (!el || typeof el !== "object") continue;
        if (el.tag === "text" || el.tag === "a") {
          if (typeof el.text === "string" && el.text) {
            parts.push(el.text);
          }
        } else if (el.tag === "img" && typeof el.image_key === "string" && el.image_key) {
          imageKeys.push(el.image_key);
        }
        // 显式忽略 tag === "at" 等非正文元素
      }
      const line = parts.join("").trim();
      if (line) lines.push(line);
    }
  }

  const text = lines.join("\n").replace(/@_user_\d+\s*/g, "").trim();
  return { text, imageKeys };
}
