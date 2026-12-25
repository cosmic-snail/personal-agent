import { describe, expect, it } from "vitest";
import {
  bufferToImageContent,
  detectImageMime,
  MAX_IMAGE_BYTES,
  parsePostContent,
} from "../src/feishu-image.js";

describe("feishu-image helpers", () => {
  it("detects PNG, JPEG, GIF, WEBP by magic bytes and rejects random data", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const gif = Buffer.from("GIF89a......", "ascii");
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);
    const invalid = Buffer.from("hello world not an image", "utf8");

    expect(detectImageMime(png)).toBe("image/png");
    expect(detectImageMime(jpg)).toBe("image/jpeg");
    expect(detectImageMime(gif)).toBe("image/gif");
    expect(detectImageMime(webp)).toBe("image/webp");
    expect(detectImageMime(invalid)).toBeNull();
  });

  it("converts valid image buffers and rejects oversized or unsupported buffers", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const item = bufferToImageContent(png);
    expect(item.type).toBe("image");
    expect(item.mimeType).toBe("image/png");
    expect(item.data).toBe(png.toString("base64"));

    const tooBig = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    tooBig.set(png, 0);
    expect(() => bufferToImageContent(tooBig)).toThrow(/8MB/);

    expect(() => bufferToImageContent(Buffer.from("not-an-image"))).toThrow(/不支持的图片格式/);
  });

  it("parses plain and language-wrapped post payloads with title, links, at stripping, and images", () => {
    const plain = JSON.stringify({
      title: "报错截图",
      content: [
        [
          { tag: "at", user_id: "ou_123", user_name: "bot" },
          { tag: "text", text: "@_user_1 帮我看看 " },
          { tag: "a", text: "这个链接", href: "https://example.com" },
        ],
        [{ tag: "img", image_key: "img_v3_001" }],
        [{ tag: "text", text: "第二行说明" }, { tag: "img", image_key: "img_v3_002" }],
      ],
    });
    const resPlain = parsePostContent(plain);
    expect(resPlain.text).toBe("报错截图\n帮我看看 这个链接\n第二行说明");
    expect(resPlain.imageKeys).toEqual(["img_v3_001", "img_v3_002"]);

    const wrapped = JSON.stringify({
      zh_cn: {
        title: "图解",
        content: [
          [{ tag: "text", text: "@_user_2 分析一下" }],
          [{ tag: "img", image_key: "img_v3_zh" }],
        ],
      },
    });
    const resWrapped = parsePostContent(wrapped);
    expect(resWrapped.text).toBe("图解\n分析一下");
    expect(resWrapped.imageKeys).toEqual(["img_v3_zh"]);
  });
});
