import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as lark from "@larksuiteoapi/node-sdk";
import type { AppConfig, BrainMode } from "./config.js";
import { PiSessionPool } from "./session-pool.js";
import type { TelemetryDB } from "./telemetry-db.js";
import type { GitManager } from "./git-manager.js";
import type { CronRunner } from "./cron-runner.js";
import { collectServerStatus } from "./extensions/remote-ops.js";
import { FeishuProgressTracker } from "./feishu-progress.js";
import {
  bufferToImageContent,
  detectImageMime,
  imageExtForMime,
  MAX_IMAGES_PER_TURN,
  parsePostContent,
  PENDING_IMAGE_TTL_MS,
  type ImageContent,
} from "./feishu-image.js";
import {
  validateOutboundPath,
  type FeishuFileType,
  type OutboundKind,
} from "./outbound-files.js";

const execFileAsync = promisify(execFile);

const HELP_TEXT = [
  "🤖 **Personal Agent (Pi Core + 2080 Ti 混合大脑)**",
  "",
  "可用快捷指令：",
  "- `/status` — 查看 Ubuntu 2080 Ti 显存/温度、Ollama 状态与当前大脑模式",
  "- `/metrics` — 查看 24h 运行体检卡（分流率、花费、耗时、误判、工具与进化）",
  "- `/evolution` — 查看最近 5 条自进化 Git 提交",
  "- `/undo` — 一键回滚最近一次自进化提交",
  "- `/mode auto|local|deepseek|think|gemini` — 切换当前会话的大脑路由模式",
  "- `/local <内容>` — 本次强制走本地 `qwen3:8b`（0 成本）",
  "- `/ds <内容>` — 本次强制走云端主力 `deepseek-flash`",
  "- `/think <内容>` — 本次强制走深度思考 `deepseek-v4-pro:high`",
  "- `/gemini <内容>` — 本次强制走 `Gemini`",
  "- `/intel bind` — 绑定当前聊天为定时任务默认推送目标",
  "- `/intel now` — 立即运行 `daily-intel` Skill 生成今日降噪早报",
  "- `/intel sources` — 查看当前已订阅的情报信源",
  "- `/paper now` — 立即运行 `rl-paper-watch` Skill 追踪 RL/信用分配论文（含顶会与机构）",
  "- `/video <提示词>` — 调用 `video-studio` Skill 生成短视频并回传 MP4（默认 `Wan2.2-TI2V-5B`，加 `--h3` 切换 `HyperFlow H3 Flash` 音画同步立体声，加 `--hd` 切 720p，先发图再发 `/video` 进入 I2V！）",
  "- `/video status` — 查看本地 ComfyUI 视频工作台与 VRAM 锁状态",
  "- `/stop` — 立即中止当前正在执行的长任务",
  "- `/compact [重点说明]` — 压缩当前会话历史（保留近期原文与结构化摘要，省 Token 不失忆）",
  "- `/reset` — 清空当前会话上下文",
  "- `/help` — 显示本帮助",
  "",
  "🧭 任务执行中直接发消息可**中途引导**调整方向；超过 5 秒的长任务会自动原地刷新进度卡片。",
  "📎 Agent 生成的视频/图片/文档会自动回传到飞书（无需 `/video` 命令）。",
  "🖼️ 支持**直接看图**：发图片后再提问（10 分钟内有效）、图文混排 `post` 消息、引用历史图片提问，或任务中发图作为引导；也可发图后用 `/video <描述>` 生成 I2V 视频！",
  "🎙️ 直接发送**飞书语音消息**，会自动调用 Ubuntu 2080 Ti 本地 `Faster-Whisper` 转写并处理！",
  "🔗 直接发送**网页链接**，可让我帮你阅读总结并归档到第二大脑！",
].join("\n");

async function readableToBuffer(stream: AsyncIterable<Uint8Array | Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export class FeishuGateway {
  private readonly client: lark.Client;
  private readonly wsClient: lark.WSClient;
  private readonly seenMessageIds = new Set<string>();
  private readonly lastImageByChat = new Map<string, string>();
  private readonly pendingImages = new Map<
    string,
    { items: Array<{ content: ImageContent; path: string }>; at: number }
  >();

  constructor(
    private readonly config: AppConfig,
    private readonly pool: PiSessionPool,
    private readonly telemetry?: TelemetryDB,
    private readonly git?: GitManager,
    private readonly cronRunner?: CronRunner,
  ) {
    if (!config.feishuAppId || !config.feishuAppSecret) {
      throw new Error("缺少 FEISHU_APP_ID 或 FEISHU_APP_SECRET，请先复制 .env.example 为 .env 并填入飞书应用凭证。");
    }

    const baseConfig = {
      appId: config.feishuAppId,
      appSecret: config.feishuAppSecret,
      domain: lark.Domain.Feishu,
    };

    this.client = new lark.Client(baseConfig);
    this.wsClient = new lark.WSClient({
      ...baseConfig,
      loggerLevel: lark.LoggerLevel.info,
    });
  }

  private rememberMessage(messageId: string): boolean {
    if (this.seenMessageIds.has(messageId)) return false;
    this.seenMessageIds.add(messageId);
    if (this.seenMessageIds.size > 1000) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest) this.seenMessageIds.delete(oldest);
    }
    return true;
  }

  public async pushText(chatId: string, text: string): Promise<void> {
    await this.client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text }),
      },
    });
    // 同步记入会话推送缓冲与交互轨迹，便于追问与后续复盘
    await this.pool.recordBotPush(chatId, text).catch(() => undefined);
    await this.pool.trace.log({ chatId, kind: "push", output: text, status: "ok" });
    this.telemetry?.recordTrace({
      chatId,
      kind: "push",
      outputPreview: text,
      status: "ok",
    });
  }

  private async downloadImage(
    chatId: string,
    messageId: string,
    imageKey: string,
  ): Promise<{ buf: Buffer; savedPath: string; content: ImageContent }> {
    const resource = (await this.client.im.messageResource.get({
      path: { message_id: messageId, file_key: imageKey },
      params: { type: "image" },
    })) as { getReadableStream?: () => AsyncIterable<Uint8Array | Buffer | string> };
    if (!resource?.getReadableStream) {
      throw new Error("无法从飞书下载图片流（请确认应用已开通 im:resource 权限）");
    }
    const buf = await readableToBuffer(resource.getReadableStream());
    const content = bufferToImageContent(buf);
    const mime = detectImageMime(buf)!;
    const ext = imageExtForMime(mime);
    const imgDir = path.join(this.config.dataDir, "inbox", "images");
    await fsp.mkdir(imgDir, { recursive: true });
    const rand4 = Math.random().toString(16).slice(2, 6).padEnd(4, "0");
    const savedPath = path.join(imgDir, `img_${Date.now()}_${rand4}.${ext}`);
    await fsp.writeFile(savedPath, buf);
    this.lastImageByChat.set(chatId, savedPath);
    return { buf, savedPath, content };
  }

  private getPendingImages(chatId: string): Array<{ content: ImageContent; path: string }> {
    const entry = this.pendingImages.get(chatId);
    if (!entry) return [];
    if (Date.now() - entry.at > PENDING_IMAGE_TTL_MS) {
      this.pendingImages.delete(chatId);
      return [];
    }
    return entry.items;
  }

  private consumePendingImages(chatId: string): Array<{ content: ImageContent; path: string }> {
    const items = this.getPendingImages(chatId);
    this.pendingImages.delete(chatId);
    return items;
  }

  private async fetchQuotedMessage(
    chatId: string,
    parentId: string | undefined,
  ): Promise<{ text: string; images: Array<{ content: ImageContent; path: string }> }> {
    if (!parentId) return { text: "", images: [] };
    try {
      const resp = (await this.client.im.message.get({
        path: { message_id: parentId },
      })) as {
        data?: { items?: Array<{ msg_type?: string; body?: { content?: string } }> };
      };
      const item = resp?.data?.items?.[0];
      if (!item?.body?.content) return { text: "", images: [] };

      if (item.msg_type === "image") {
        const parsed = JSON.parse(item.body.content) as { image_key?: string };
        if (!parsed.image_key) return { text: "", images: [] };
        const img = await this.downloadImage(chatId, parentId, parsed.image_key);
        return { text: "", images: [{ content: img.content, path: img.savedPath }] };
      }

      if (item.msg_type === "post") {
        const post = parsePostContent(item.body.content);
        const images: Array<{ content: ImageContent; path: string }> = [];
        for (const key of post.imageKeys.slice(0, MAX_IMAGES_PER_TURN)) {
          try {
            const img = await this.downloadImage(chatId, parentId, key);
            images.push({ content: img.content, path: img.savedPath });
          } catch (err) {
            console.warn("[feishu] quoted post image download failed:", err);
          }
        }
        return { text: post.text.slice(0, 2000), images };
      }

      const text = this.parseTextContent(item.body.content);
      return { text: text ? text.slice(0, 2000) : "", images: [] };
    } catch {
      return { text: "", images: [] };
    }
  }

  private async handleUserTurn(
    chatId: string,
    messageId: string,
    text: string,
    parentId: string | undefined,
    inlineImages: Array<{ content: ImageContent; path: string }>,
  ): Promise<void> {
    let tracker: FeishuProgressTracker | undefined;
    try {
      if (inlineImages.length === 0) {
        const handled = await this.handleCommand(chatId, messageId, text);
        if (handled) return;
      }

      const pending = this.consumePendingImages(chatId);
      const quoted = await this.fetchQuotedMessage(chatId, parentId);
      const allImages = [...inlineImages, ...pending, ...quoted.images].slice(0, MAX_IMAGES_PER_TURN);
      const imageContents = allImages.map((it) => it.content);

      const baseText = quoted.text
        ? `[用户引用回复了以下历史消息]\n${quoted.text}\n\n[用户当前回复]\n${text}`
        : text;
      const savedHints = allImages
        .map((it) => {
          const rel = path.relative(this.config.projectRoot, it.path);
          return rel && !rel.startsWith("..") ? rel : it.path;
        })
        .join("、");
      const promptText =
        allImages.length > 0
          ? `${baseText}\n\n[本条附带 ${allImages.length} 张图片，已保存：${savedHints}]`
          : baseText;

      if (this.pool.isBusy(chatId)) {
        const steered = await this.pool.steer(
          chatId,
          promptText,
          imageContents.length > 0 ? imageContents : undefined,
        );
        if (steered) {
          await this.replyText(messageId, "🧭 已中途注入引导，Agent 将在下一步调整方向。");
          return;
        }
      }

      tracker = new FeishuProgressTracker({
        sendCard: (cardJson) => this.replyCard(messageId, cardJson),
        patchCard: (cardMsgId, cardJson) => this.patchCard(cardMsgId, cardJson),
        sendUrgentAlert: (alertText) => this.replyText(messageId, alertText),
      });
      tracker.start();

      const { reply, routeNote, aborted } = await this.pool.ask(chatId, promptText, {
        onProgress: (info) => tracker?.update(info),
        images: imageContents.length > 0 ? imageContents : undefined,
      });
      await tracker.finish(aborted ? "aborted" : "ok");
      await this.replyText(messageId, `${reply}\n\n---\n⚡ ${routeNote}`);
    } catch (err) {
      await tracker?.finish("error");
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`[feishu] error handling message ${messageId}:`, err);
      this.telemetry?.recordTrace({
        chatId,
        kind: "error",
        inputPreview: text,
        status: "error",
        errorMsg: errMsg,
      });
      await this.replyText(messageId, `❌ 处理失败：${errMsg}`).catch(() => undefined);
    }
  }

  private async uploadAndSendFile(
    chatId: string,
    filePath: string,
    fileName: string,
    fileType: FeishuFileType,
    msgType: "media" | "file",
  ): Promise<void> {
    const uploaded = (await this.client.im.file.create({
      data: {
        file_type: fileType,
        file_name: fileName,
        file: fs.createReadStream(filePath),
      },
    })) as { file_key?: string; data?: { file_key?: string } };

    const fileKey = uploaded?.file_key ?? uploaded?.data?.file_key;
    if (!fileKey) {
      throw new Error(`上传文件到飞书失败（${fileName}）：未返回 file_key`);
    }

    await this.client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: msgType,
        content: JSON.stringify({ file_key: fileKey }),
      },
    });
  }

  public async sendFile(chatId: string, filePath: string, fileName: string): Promise<void> {
    const isMp4 = fileName.toLowerCase().endsWith(".mp4");
    await this.uploadAndSendFile(
      chatId,
      filePath,
      fileName,
      isMp4 ? "mp4" : "stream",
      isMp4 ? "media" : "file",
    );
  }

  public async sendLocalFile(
    chatId: string,
    rawPath: string,
    caption?: string,
  ): Promise<{ kind: OutboundKind; fileName: string; absPath: string }> {
    const roots = [
      this.config.projectRoot,
      this.config.dataDir,
      this.config.workspaceDir,
      os.tmpdir(),
      "/tmp",
    ];
    const validated = await validateOutboundPath(rawPath, roots);
    const fileName = path.basename(validated.absPath);

    if (validated.kind === "image") {
      const uploaded = (await this.client.im.image.create({
        data: {
          image_type: "message",
          image: fs.createReadStream(validated.absPath),
        },
      })) as { image_key?: string; data?: { image_key?: string } };
      const imageKey = uploaded?.image_key ?? uploaded?.data?.image_key;
      if (!imageKey) {
        throw new Error(`上传图片到飞书失败（${fileName}）：未返回 image_key`);
      }
      await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "image",
          content: JSON.stringify({ image_key: imageKey }),
        },
      });
    } else {
      await this.uploadAndSendFile(
        chatId,
        validated.absPath,
        fileName,
        validated.feishuFileType,
        validated.kind === "video" ? "media" : "file",
      );
    }

    const trimmedCaption = caption?.trim();
    if (trimmedCaption) {
      await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "text",
          content: JSON.stringify({ text: trimmedCaption }),
        },
      });
    }

    await this.pool.trace.log({ chatId, kind: "push", output: validated.absPath, status: "ok" });
    this.telemetry?.recordTrace({
      chatId,
      kind: "push",
      outputPreview: `[file] ${validated.absPath}`,
      status: "ok",
    });

    return { kind: validated.kind, fileName, absPath: validated.absPath };
  }

  private async replyText(messageId: string, text: string): Promise<void> {
    await this.client.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: "text",
        content: JSON.stringify({ text }),
      },
    });
  }

  private async replyCard(messageId: string, cardJson: string): Promise<string | undefined> {
    const resp = (await this.client.im.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: "interactive",
        content: cardJson,
      },
    })) as { data?: { message_id?: string } };
    return resp?.data?.message_id;
  }

  private async patchCard(messageId: string, cardJson: string): Promise<void> {
    await this.client.im.message.patch({
      path: { message_id: messageId },
      data: {
        content: cardJson,
      },
    });
  }

  private parseTextContent(rawContent: string): string {
    try {
      const parsed = JSON.parse(rawContent) as { text?: string };
      return (parsed.text ?? "").replace(/@_user_\d+\s*/g, "").trim();
    } catch {
      return rawContent.trim();
    }
  }

  private async transcribeFeishuAudio(
    messageId: string,
    rawContent: string,
  ): Promise<{ text: string; duration: number; elapsedSec: number }> {
    const parsed = JSON.parse(rawContent) as { file_key?: string };
    const fileKey = parsed.file_key;
    if (!fileKey) {
      throw new Error("语音消息缺少 file_key");
    }

    const resource = (await this.client.im.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type: "file" },
    })) as { getReadableStream?: () => AsyncIterable<Uint8Array | Buffer | string> };

    if (!resource?.getReadableStream) {
      throw new Error("无法从飞书下载语音流（请确认应用已开通 im:resource 权限）");
    }

    const audioBuf = await readableToBuffer(resource.getReadableStream());
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audioBuf)], { type: "audio/ogg" }), "voice.opus");

    const resp = await fetch(`${this.config.whisperBaseUrl}/transcribe`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(60000),
    });

    if (!resp.ok) {
      throw new Error(`本地 Whisper 服务报错 (${resp.status}): ${await resp.text()}`);
    }

    const data = (await resp.json()) as { text?: string; duration?: number; elapsed_sec?: number };
    return {
      text: (data.text ?? "").trim(),
      duration: data.duration ?? 0,
      elapsedSec: data.elapsed_sec ?? 0,
    };
  }

  private async handleCommand(chatId: string, messageId: string, text: string): Promise<boolean> {
    const trimmed = text.trim();

    if (trimmed === "/help") {
      await this.replyText(messageId, HELP_TEXT);
      return true;
    }

    if (trimmed === "/stop") {
      const ok = await this.pool.abort(chatId);
      await this.replyText(
        messageId,
        ok ? "⏹️ 已发送中止信号，正在停止当前任务..." : "ℹ️ 当前没有正在执行的任务。",
      );
      return true;
    }

    if (trimmed === "/status") {
      const status = await collectServerStatus();
      const mode = this.pool.getMode(chatId);
      let whisperLine = "- **Whisper 语音服务**: 未启动";
      try {
        const wResp = await fetch(`${this.config.whisperBaseUrl}/health`, {
          signal: AbortSignal.timeout(2000),
        });
        if (wResp.ok) {
          const wData = (await wResp.json()) as { model?: string; loaded?: boolean };
          whisperLine = `- **Whisper 语音服务**: ✅ 在线 (\`${wData.model}\`, 显存${wData.loaded ? "已加载" : "按需懒加载"})`;
        }
      } catch {
        // ignore
      }
      await this.replyText(
        messageId,
        `${status}\n${whisperLine}\n- **当前会话路由模式**: \`${mode}\`\n- **情报早报定时**: \`${this.config.intelCron}\`\n- **监控看板**: ${this.config.dashboardPublicUrl}`,
      );
      return true;
    }

    if (trimmed === "/metrics") {
      if (!this.telemetry) {
        await this.replyText(messageId, "⚠️ 遥测数据库未启用。");
        return true;
      }
      const sinceIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const sum = this.telemetry.getSummary(sinceIso);
      const tools = this.telemetry
        .getToolStats(sinceIso)
        .sort((a, b) => (b.avgMs ?? -1) - (a.avgMs ?? -1) || b.calls - a.calls)
        .slice(0, 3);
      const commits = this.git ? await this.git.listEvolution(3) : [];
      const toolLines =
        tools.length > 0
          ? tools
              .map(
                (t) =>
                  `  - \`${t.toolName}\`: ${t.calls} 次 · 错误 ${t.errors}${t.avgMs != null ? ` · ${t.avgMs}ms` : ""}`,
              )
              .join("\n")
          : "  - 暂无";
      const commitLines =
        commits.length > 0
          ? commits.map((c) => `  - \`${c.hash}\` ${c.summary}`).join("\n")
          : "  - 暂无";
      await this.replyText(
        messageId,
        [
          "📊 **24h 运行体检卡**",
          `- **请求数**: ${sum.total}（错误 ${sum.errors} · 疑似误判 ${sum.misroutes}）`,
          `- **本地 2080 Ti 分流率**: ${(sum.localShare * 100).toFixed(1)}%`,
          `- **预估 API 成本**: $${sum.costUsd.toFixed(4)}`,
          `- **耗时 P50 / P95**: ${(sum.p50Ms / 1000).toFixed(1)}s / ${(sum.p95Ms / 1000).toFixed(1)}s`,
          "- **Top 3 工具**:",
          toolLines,
          "- **最近 3 次自进化**:",
          commitLines,
          `- **Web 看板**: ${this.config.dashboardPublicUrl}`,
        ].join("\n"),
      );
      return true;
    }

    if (trimmed === "/evolution") {
      if (!this.git) {
        await this.replyText(messageId, "⚠️ Git 进化管理器未启用。");
        return true;
      }
      const list = await this.git.listEvolution(5);
      if (list.length === 0) {
        await this.replyText(messageId, "🧬 目前还没有自进化提交记录。");
        return true;
      }
      const lines = list.map(
        (c) =>
          `- \`${c.hash}\` (${c.ts.slice(0, 16).replace("T", " ")}) ${c.summary}${c.reverted ? " (已回滚)" : ""}`,
      );
      await this.replyText(messageId, `🧬 **最近自进化记录**\n\n${lines.join("\n")}\n\n发送 \`/undo\` 可回滚最近一条。`);
      return true;
    }

    if (trimmed === "/undo") {
      if (!this.git) {
        await this.replyText(messageId, "⚠️ Git 进化管理器未启用。");
        return true;
      }
      try {
        const rev = await this.git.undoLast();
        await this.replyText(
          messageId,
          `↩️ 已回滚自进化提交 \`${rev.reverted}\` → 新提交 \`${rev.newHash}\`\n受影响文件：${rev.files.map((f) => `\`${f}\``).join("、") || "(无)"}`,
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (errMsg.includes("没有可回滚") || errMsg.includes("已回滚过")) {
          await this.replyText(messageId, `ℹ️ ${errMsg}`);
          return true;
        }
        throw err;
      }
      return true;
    }

    if (trimmed === "/reset") {
      await this.pool.reset(chatId);
      await this.replyText(messageId, "✅ 已清空当前会话上下文。");
      return true;
    }

    const compactMatch = trimmed.match(/^\/compact(?:\s+([\s\S]+))?$/i);
    if (compactMatch) {
      const instructions = compactMatch[1]?.trim() || undefined;
      await this.replyText(messageId, "🗜️ 正在压缩当前会话上下文...");
      try {
        const res = await this.pool.compact(chatId, instructions);
        const beforeText = res.tokensBefore > 0 ? `约 **${res.tokensBefore}** tokens → ` : "";
        const preview = res.summaryPreview
          ? `\n\n**结构化摘要预览**：\n${res.summaryPreview}`
          : "";
        await this.replyText(
          messageId,
          `✅ 会话压缩完成（${beforeText}已保留近期 ~15K 原文与增量摘要）${preview}`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/nothing to compact|too short|no messages/i.test(msg)) {
          await this.replyText(messageId, "ℹ️ 当前会话历史较短，无需压缩。");
          return true;
        }
        throw err;
      }
      return true;
    }

    if (trimmed === "/intel bind") {
      if (!this.cronRunner) {
        await this.replyText(messageId, "⚠️ 通用调度器未启用。");
        return true;
      }
      await this.cronRunner.bindDefaultChat(chatId);
      await this.replyText(
        messageId,
        `✅ 已绑定当前聊天为定时任务默认推送目标（配置见 \`schedules.json\`）。\n可发 \`/intel now\` 或 \`/paper now\` 立即试跑！`,
      );
      return true;
    }

    if (trimmed === "/intel sources") {
      const { stdout } = await execFileAsync(
        "node",
        [".agents/skills/daily-intel/scripts/run.mjs", "--list-sources"],
        {
          cwd: this.config.projectRoot,
          timeout: 15_000,
          env: { ...process.env, AGENT_PROJECT_ROOT: this.config.projectRoot, AGENT_DATA_DIR: this.config.dataDir },
        },
      );
      await this.replyText(messageId, stdout.trim() || "（暂无信源）");
      return true;
    }

    if (trimmed === "/intel now") {
      if (!this.cronRunner) {
        await this.replyText(messageId, "⚠️ 通用调度器未启用。");
        return true;
      }
      await this.replyText(messageId, "📡 正在运行 `daily-intel` Skill 抓取信源并由本地 2080 Ti 降噪精编早报...");
      const res = await this.cronRunner.runNow("daily-intel", { push: false });
      if (res.status === "error") {
        await this.replyText(messageId, `❌ 早报运行失败：${res.error}`);
        return true;
      }
      await this.replyText(messageId, res.output || "（未产出内容）");
      if (res.output) {
        await this.pool.recordBotPush(chatId, res.output).catch(() => undefined);
      }
      return true;
    }

    if (trimmed === "/paper now") {
      if (!this.cronRunner) {
        await this.replyText(messageId, "⚠️ 通用调度器未启用。");
        return true;
      }
      await this.replyText(messageId, "📄 正在运行 `rl-paper-watch` Skill 检索 arXiv + OpenAlex（顶会与作者机构）...");
      const res = await this.cronRunner.runNow("rl-paper-watch", { push: false });
      if (res.status === "error") {
        await this.replyText(messageId, `❌ 论文追踪失败：${res.error}`);
        return true;
      }
      await this.replyText(messageId, res.output || "（未产出内容）");
      if (res.output) {
        await this.pool.recordBotPush(chatId, res.output).catch(() => undefined);
      }
      return true;
    }

    if (trimmed === "/video status") {
      const { stdout } = await execFileAsync(
        "node",
        [".agents/skills/video-studio/scripts/run.mjs", "--status"],
        {
          cwd: this.config.projectRoot,
          timeout: 15_000,
          env: {
            ...process.env,
            AGENT_PROJECT_ROOT: this.config.projectRoot,
            AGENT_DATA_DIR: this.config.dataDir,
            COMFYUI_BASE_URL: this.config.comfyuiBaseUrl,
          },
        },
      );
      const refImg = this.lastImageByChat.get(chatId);
      await this.replyText(
        messageId,
        `${stdout.trim()}\n- **当前会话参考首帧 (I2V)**: ${refImg ? `已就绪 (\`${path.basename(refImg)}\`)` : "未设置（发一张图片即可作为首帧）"}`,
      );
      return true;
    }

    const videoMatch = trimmed.match(/^\/video\s+([\s\S]+)$/i);
    if (videoMatch) {
      const rawArgs = videoMatch[1].trim();
      if (!rawArgs) {
        await this.replyText(
          messageId,
          "用法：`/video [--h3] [--hd] [--sec 2|3|5] <画面、动作与音效描述>`",
        );
        return true;
      }
      const refImg = this.lastImageByChat.get(chatId);
      const isH3 = /\s--h3\b|^--h3\b/i.test(rawArgs);
      await this.replyText(
        messageId,
        `🎬 已调用 \`video-studio\` Skill 加入本地 RTX 2080 Ti 渲染队列\n- 引擎：\`${isH3 ? "HyperFlow H3 Flash 14B（音画同步立体声）" : "Wan2.2-TI2V-5B（极速）"}\` · 模式：${refImg ? "I2V 首帧图生视频" : "T2V 文生视频"}\n🔒 将自动锁定显存并暂时卸载 Ollama，期间聊天自动无缝走云端 DeepSeek，完成后直接回传 MP4...`,
      );
      const scriptArgs = [".agents/skills/video-studio/scripts/run.mjs", "--raw", rawArgs];
      if (refImg) scriptArgs.push("--image", refImg);
      scriptArgs.push("--json");
      const { stdout } = await execFileAsync("node", scriptArgs, {
        cwd: this.config.projectRoot,
        timeout: 32 * 60 * 1000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          AGENT_PROJECT_ROOT: this.config.projectRoot,
          AGENT_DATA_DIR: this.config.dataDir,
          COMFYUI_BASE_URL: this.config.comfyuiBaseUrl,
          OLLAMA_BASE_URL: this.config.ollamaBaseUrl,
          WHISPER_BASE_URL: this.config.whisperBaseUrl,
        },
      });
      const lastLine = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
      const res = JSON.parse(lastLine) as {
        engine: string;
        mp4Path: string;
        fileName: string;
        width: number;
        height: number;
        length: number;
        elapsedSec: number;
        mode: string;
        hasAudio: boolean;
      };
      await this.sendLocalFile(chatId, res.mp4Path);
      await this.replyText(
        messageId,
        `✅ 视频已生成并发送！（${res.engine.toUpperCase()} · ${res.mode} · ${res.width}×${res.height} · ${res.length} 帧${res.hasAudio ? " · 含同步立体声" : ""} · 耗时 ${res.elapsedSec}s，已自动归还 2080 Ti 显存）`,
      );
      await this.pool.trace.log({
        chatId,
        kind: "video",
        input: trimmed,
        output: res.mp4Path,
        model: res.engine,
        durationMs: res.elapsedSec * 1000,
        status: "ok",
      });
      this.telemetry?.recordTrace({
        chatId,
        kind: "video",
        inputPreview: trimmed,
        outputPreview: res.mp4Path,
        physicalModel: res.engine,
        durationMs: res.elapsedSec * 1000,
        status: "ok",
      });
      return true;
    }

    const modeMatch = trimmed.match(/^\/mode\s+(auto|local|deepseek|think|gemini)$/i);
    if (modeMatch) {
      const newMode = modeMatch[1].toLowerCase() as BrainMode;
      await this.pool.setMode(chatId, newMode);
      await this.replyText(messageId, `✅ 已将当前会话大脑模式切换为：\`${newMode}\``);
      return true;
    }

    return false;
  }

  public start(): void {
    const dispatcher = new lark.EventDispatcher({}).register({
      "im.message.receive_v1": async (data) => {
        const msg = data.message;
        const senderOpenId = data.sender?.sender_id?.open_id ?? "";
        const messageId = msg?.message_id;
        const chatId = msg?.chat_id;

        if (!messageId || !chatId) return;
        if (!this.rememberMessage(messageId)) return;

        if (
          this.config.feishuAllowedOpenIds.size > 0 &&
          !this.config.feishuAllowedOpenIds.has(senderOpenId)
        ) {
          console.warn(`[feishu] ignored unauthorized sender open_id=${senderOpenId}`);
          return;
        }

        if (!process.env.FEISHU_OWNER_OPEN_ID && senderOpenId) {
          process.env.FEISHU_OWNER_OPEN_ID = senderOpenId;
        }

        // 1. 飞书语音消息 → 本地 Faster-Whisper 转写 → Pi Agent 处理
        if (msg.message_type === "audio") {
          void (async () => {
            try {
              const tr = await this.transcribeFeishuAudio(messageId, msg.content ?? "{}");
              if (!tr.text) {
                await this.replyText(messageId, "🎙️ 未能从语音中识别出有效文字，请再试一次。");
                return;
              }
              const { reply, routeNote } = await this.pool.ask(chatId, tr.text);
              await this.replyText(
                messageId,
                `🎙️ **语音转写** (${tr.duration}s · 本地 Whisper 耗时 ${tr.elapsedSec}s)：\n> ${tr.text}\n\n${reply}\n\n---\n⚡ ${routeNote}`,
              );
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.error(`[feishu] audio error ${messageId}:`, err);
              await this.replyText(messageId, `❌ 语音处理失败：${errMsg}`).catch(() => undefined);
            }
          })();
          return;
        }

        // 2. 飞书文件消息（支持 PDF 论文/文档直接解析 + mp3/m4a/wav/ogg 音频文件本地 Whisper 转写）
        if (msg.message_type === "file") {
          void (async () => {
            try {
              const parsed = JSON.parse(msg.content ?? "{}") as { file_key?: string; file_name?: string };
              const fileKey = parsed.file_key;
              const fileName = parsed.file_name ?? "unknown";
              if (!fileKey) {
                await this.replyText(messageId, "❌ 文件消息缺少 file_key");
                return;
              }
              const lowerName = fileName.toLowerCase();
              const isPdf = lowerName.endsWith(".pdf");
              const isAudio = /\.(mp3|m4a|wav|ogg|opus|flac|aac)$/i.test(lowerName);
              if (!isPdf && !isAudio) {
                await this.replyText(
                  messageId,
                  `收到文件 \`${fileName}\`；当前自动解析支持 **PDF 文档** 与 **音频文件（mp3/m4a/wav/ogg/opus）**。`,
                );
                return;
              }

              const resource = (await this.client.im.messageResource.get({
                path: { message_id: messageId, file_key: fileKey },
                params: { type: "file" },
              })) as { getReadableStream?: () => AsyncIterable<Uint8Array | Buffer | string> };

              if (!resource?.getReadableStream) {
                throw new Error("无法从飞书下载文件流（请确认应用已开通 im:resource 权限）");
              }
              const buf = await readableToBuffer(resource.getReadableStream());
              const form = new FormData();
              form.append("file", new Blob([new Uint8Array(buf)]), fileName);

              if (isAudio) {
                await this.replyText(messageId, `🎙️ 正在用本地 2080 Ti (Faster-Whisper) 转写音频 \`${fileName}\`...`);
                const resp = await fetch(`${this.config.whisperBaseUrl}/transcribe`, {
                  method: "POST",
                  body: form,
                  signal: AbortSignal.timeout(180000),
                });
                if (!resp.ok) throw new Error(`Whisper 服务报错 (${resp.status}): ${await resp.text()}`);
                const tr = (await resp.json()) as { text?: string; duration?: number; elapsed_sec?: number };
                const transcript = (tr.text ?? "").trim();
                const prompt = `以下是用户上传音频文件《${fileName}》（时长 ${tr.duration ?? 0}s）的转写文本，请提炼核心要点和待办事项，并调用 brain_save 保存到第二大脑：\n\n${transcript.slice(0, 12000)}`;
                const { reply, routeNote } = await this.pool.ask(chatId, prompt);
                await this.replyText(
                  messageId,
                  `🎙️ **音频转写完成** (\`${fileName}\`, ${tr.duration ?? 0}s · 耗时 ${tr.elapsed_sec ?? 0}s)\n\n${reply}\n\n---\n⚡ ${routeNote}`,
                );
              } else {
                await this.replyText(messageId, `📄 正在解析 PDF 文档 \`${fileName}\` 并提炼要点...`);
                const resp = await fetch(`${this.config.whisperBaseUrl}/extract-pdf`, {
                  method: "POST",
                  body: form,
                  signal: AbortSignal.timeout(60000),
                });
                if (!resp.ok) throw new Error(`PDF 解析服务报错 (${resp.status}): ${await resp.text()}`);
                const pdf = (await resp.json()) as { total_pages?: number; extracted_pages?: number; text?: string };
                const content = (pdf.text ?? "").trim();
                if (!content) {
                  await this.replyText(messageId, `📄 \`${fileName}\` (${pdf.total_pages ?? 0} 页) 未检测到文字层，可能是纯扫描图片版 PDF。`);
                  return;
                }
                const prompt = `以下是用户上传的 PDF 文件《${fileName}》（共 ${pdf.total_pages ?? 0} 页，已提取前 ${pdf.extracted_pages ?? 0} 页）的正文内容，请总结核心观点与结构要点，并调用 brain_save 保存到第二大脑：\n\n${content.slice(0, 12000)}`;
                const { reply, routeNote } = await this.pool.ask(chatId, prompt);
                await this.replyText(
                  messageId,
                  `📄 **PDF 解析完成** (\`${fileName}\`, ${pdf.extracted_pages}/${pdf.total_pages} 页)\n\n${reply}\n\n---\n⚡ ${routeNote}`,
                );
              }
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.error(`[feishu] file error ${messageId}:`, err);
              await this.replyText(messageId, `❌ 文件处理失败：${errMsg}`).catch(() => undefined);
            }
          })();
          return;
        }

        // 3. 飞书图片消息 → 看图暂存 / 任务中引导 / 同时作为 /video I2V 首帧参考图
        if (msg.message_type === "image") {
          void (async () => {
            try {
              const parsed = JSON.parse(msg.content ?? "{}") as { image_key?: string };
              const imageKey = parsed.image_key;
              if (!imageKey) {
                await this.replyText(messageId, "❌ 图片消息缺少 image_key");
                return;
              }
              const item = await this.downloadImage(chatId, messageId, imageKey);
              if (this.pool.isBusy(chatId)) {
                const steered = await this.pool.steer(chatId, "[用户补充了一张图片]", [item.content]);
                if (steered) {
                  await this.replyText(messageId, "🧭 已把图片作为中途引导注入当前任务。");
                  return;
                }
              }
              const existing = this.getPendingImages(chatId);
              const nextItems = [...existing, { content: item.content, path: item.savedPath }].slice(
                -MAX_IMAGES_PER_TURN,
              );
              this.pendingImages.set(chatId, { items: nextItems, at: Date.now() });
              await this.replyText(
                messageId,
                `🖼️ 已收到图片（共 ${nextItems.length} 张待用）。直接发文字提问即可让我看图（10 分钟内有效）；或发 \`/video <动作描述>\` 让它动起来。`,
              );
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              await this.replyText(messageId, `❌ 图片处理失败：${errMsg}`).catch(() => undefined);
            }
          })();
          return;
        }

        // 4. 飞书富文本图文混排消息 (post)
        if (msg.message_type === "post") {
          const post = parsePostContent(msg.content ?? "");
          const parentId = (msg as { parent_id?: string }).parent_id;
          void (async () => {
            try {
              const inlineImages: Array<{ content: ImageContent; path: string }> = [];
              for (const key of post.imageKeys.slice(0, MAX_IMAGES_PER_TURN)) {
                const img = await this.downloadImage(chatId, messageId, key);
                inlineImages.push({ content: img.content, path: img.savedPath });
              }
              const effectiveText =
                post.text || (inlineImages.length > 0 ? "请查看这张图片并说明主要内容。" : "");
              if (!effectiveText && inlineImages.length === 0) return;
              await this.handleUserTurn(chatId, messageId, effectiveText, parentId, inlineImages);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.error(`[feishu] post error ${messageId}:`, err);
              await this.replyText(messageId, `❌ 图文消息处理失败：${errMsg}`).catch(() => undefined);
            }
          })();
          return;
        }

        if (msg.message_type !== "text") {
          await this.replyText(
            messageId,
            `暂收到 \`${msg.message_type}\` 类型消息；当前已支持**文本**、**图片**、**图文混排**、**语音**、**PDF 文档**与**音频文件**。`,
          );
          return;
        }

        const text = this.parseTextContent(msg.content ?? "");
        if (!text) return;
        const parentId = (msg as { parent_id?: string }).parent_id;

        void this.handleUserTurn(chatId, messageId, text, parentId, []);
      },
    });

    this.wsClient.start({ eventDispatcher: dispatcher });
    console.log("[feishu] WSClient started (长连接已启动，无需公网 IP)");
  }
}
