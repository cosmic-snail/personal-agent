import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_NEGATIVE_PROMPT =
  "色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走";

export function normalizeWanLength(seconds) {
  const clamped = Math.min(Math.max(seconds, 2), 5);
  const raw = Math.round(clamped * 24) + 1;
  return Math.max(25, Math.round((raw - 1) / 4) * 4 + 1);
}

export function normalizeH3Steps(steps) {
  if (steps >= 7) return 8;
  if (steps >= 5) return 6;
  return 4;
}

export function parseVideoCommandArgs(rawArgs) {
  let text = String(rawArgs ?? "").trim();
  let engine = "wan22";
  let width = 768;
  let height = 448;
  let seconds = 2;
  let steps = 20;
  let customSteps = false;

  if (/\s--h3\b|^--h3\b/i.test(text)) {
    engine = "h3";
    text = text.replace(/--h3\b/gi, "").trim();
  }

  if (/\s--hd\b|^--hd\b/i.test(text)) {
    width = 1280;
    height = 704;
    text = text.replace(/--hd\b/gi, "").trim();
  }

  const secMatch = text.match(/--sec\s+(\d+(?:\.\d+)?)/i);
  if (secMatch) {
    seconds = Number(secMatch[1]) || 2;
    text = text.replace(secMatch[0], "").trim();
  }

  const stepsMatch = text.match(/--steps\s+(\d+)/i);
  if (stepsMatch) {
    customSteps = true;
    steps = Number(stepsMatch[1]) || (engine === "h3" ? 4 : 20);
    text = text.replace(stepsMatch[0], "").trim();
  }

  if (engine === "h3") {
    return {
      engine: "h3",
      prompt: text,
      width,
      height,
      length: 124,
      steps: normalizeH3Steps(customSteps ? steps : 4),
    };
  }

  return {
    engine: "wan22",
    prompt: text,
    width,
    height,
    length: normalizeWanLength(seconds),
    steps: Math.min(Math.max(steps, 8), 35),
  };
}

export function buildWan22Workflow(opts) {
  const width = opts.width ?? 768;
  const height = opts.height ?? 448;
  const length = opts.length ?? 49;
  const steps = opts.steps ?? 20;
  const cfg = opts.cfg ?? 5.0;
  const seed = opts.seed ?? Math.floor(Math.random() * 1_000_000_000);

  const latentInputs = {
    vae: ["4", 0],
    width,
    height,
    length,
    batch_size: 1,
  };

  const graph = {
    "1": {
      class_type: "UNETLoader",
      inputs: {
        unet_name: "wan2.2_ti2v_5B_fp16.safetensors",
        weight_dtype: "fp8_e4m3fn",
      },
    },
    "2": {
      class_type: "ModelSamplingSD3",
      inputs: { model: ["1", 0], shift: 8.0 },
    },
    "3": {
      class_type: "CLIPLoader",
      inputs: {
        clip_name: "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
        type: "wan",
        device: "cpu",
      },
    },
    "4": {
      class_type: "VAELoader",
      inputs: { vae_name: "wan2.2_vae.safetensors" },
    },
    "5": {
      class_type: "CLIPTextEncode",
      inputs: { text: opts.prompt, clip: ["3", 0] },
    },
    "6": {
      class_type: "CLIPTextEncode",
      inputs: { text: opts.negativePrompt ?? DEFAULT_NEGATIVE_PROMPT, clip: ["3", 0] },
    },
    "7": {
      class_type: "Wan22ImageToVideoLatent",
      inputs: latentInputs,
    },
    "8": {
      class_type: "KSampler",
      inputs: {
        model: ["2", 0],
        positive: ["5", 0],
        negative: ["6", 0],
        latent_image: ["7", 0],
        seed,
        steps,
        cfg,
        sampler_name: "uni_pc",
        scheduler: "simple",
        denoise: 1.0,
      },
    },
    "9": {
      class_type: "VAEDecode",
      inputs: { samples: ["8", 0], vae: ["4", 0] },
    },
    "10": {
      class_type: "CreateVideo",
      inputs: { images: ["9", 0], fps: 24.0 },
    },
    "11": {
      class_type: "SaveVideo",
      inputs: {
        video: ["10", 0],
        filename_prefix: "personal_agent/wan22",
        format: "mp4",
        codec: "h264",
      },
    },
  };

  if (opts.startImageName) {
    graph["12"] = {
      class_type: "LoadImage",
      inputs: { image: opts.startImageName },
    };
    latentInputs.start_image = ["12", 0];
  }

  return graph;
}

export function buildHyperFlowH3Workflow(opts) {
  const width = opts.width ?? 768;
  const height = opts.height ?? 448;
  const length = opts.length ?? 124;
  const steps = opts.steps ?? 4;
  const seed = opts.seed ?? Math.floor(Math.random() * 1_000_000_000);
  const unetName = opts.unetName ?? "minimax_h3_fl2va_hyperflow_flash_14b-Q3_K_M.gguf";

  const condInputs = {
    clip: ["2", 0],
    vae: ["3", 0],
    prompt: opts.prompt,
    width,
    height,
    length,
  };

  const graph = {
    "1": {
      class_type: "HyperFlowLoader",
      inputs: { unet_name: unetName },
    },
    "2": {
      class_type: "CLIPLoader",
      inputs: {
        clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
        type: "minimax",
        device: "cpu",
      },
    },
    "3": {
      class_type: "VAELoader",
      inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" },
    },
    "4": {
      class_type: "VAELoader",
      inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" },
    },
    "5": {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: condInputs,
    },
    "6": {
      class_type: "HyperFlowSigmas",
      inputs: { model: ["1", 0], steps },
    },
    "7": {
      class_type: "KSamplerSelect",
      inputs: { sampler_name: "euler" },
    },
    "8": {
      class_type: "RandomNoise",
      inputs: { noise_seed: seed },
    },
    "9": {
      class_type: "BasicGuider",
      inputs: { model: ["1", 0], conditioning: ["5", 0] },
    },
    "10": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["8", 0],
        guider: ["9", 0],
        sampler: ["7", 0],
        sigmas: ["6", 0],
        latent_image: ["5", 1],
      },
    },
    "11": {
      class_type: "VAEDecodeTiled",
      inputs: {
        samples: ["10", 0],
        vae: ["3", 0],
        tile_size: 512,
        overlap: 64,
        temporal_size: 32,
        temporal_overlap: 8,
      },
    },
    "12": {
      class_type: "VAEDecodeAudio",
      inputs: { samples: ["10", 0], vae: ["4", 0] },
    },
    "13": {
      class_type: "CreateVideo",
      inputs: { images: ["11", 0], audio: ["12", 0], fps: 24.0 },
    },
    "14": {
      class_type: "SaveVideo",
      inputs: {
        video: ["13", 0],
        filename_prefix: "personal_agent/hyperflow_h3",
        format: "mp4",
        codec: "h264",
      },
    },
  };

  if (opts.startImageName) {
    graph["20"] = {
      class_type: "LoadImage",
      inputs: { image: opts.startImageName },
    };
    condInputs.first_frame = ["20", 0];
  }

  return graph;
}

function resolveRuntimeConfig() {
  const projectRoot = process.env.AGENT_PROJECT_ROOT ?? process.cwd();
  const dataDir = process.env.AGENT_DATA_DIR ?? path.join(projectRoot, "data");
  const comfyuiBaseUrl = (process.env.COMFYUI_BASE_URL ?? "http://127.0.0.1:8188").replace(/\/+$/, "");
  const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
  const whisperBaseUrl = (process.env.WHISPER_BASE_URL ?? "http://127.0.0.1:8765").replace(/\/+$/, "");
  return {
    projectRoot,
    dataDir,
    comfyuiBaseUrl,
    ollamaBaseUrl,
    whisperBaseUrl,
    lockFile: path.join(dataDir, "vram.lock.json"),
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readVramLock(lockFile) {
  if (!fs.existsSync(lockFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    if (parsed.pid && !isPidAlive(parsed.pid)) {
      fs.unlinkSync(lockFile);
      return null;
    }
    return parsed.task ? parsed : null;
  } catch {
    return null;
  }
}

async function withExternalVramLock(lockFile, taskName, fn) {
  await fsp.mkdir(path.dirname(lockFile), { recursive: true });
  await fsp.writeFile(
    lockFile,
    JSON.stringify({ task: taskName, pid: process.pid, startedAt: new Date().toISOString() }),
    "utf8",
  );
  try {
    return await fn();
  } finally {
    try {
      const parsed = JSON.parse(await fsp.readFile(lockFile, "utf8"));
      if (!parsed.pid || parsed.pid === process.pid) {
        await fsp.unlink(lockFile).catch(() => undefined);
      }
    } catch {
      // ignore
    }
  }
}

export async function releaseOllamaVram(ollamaBaseUrl, whisperBaseUrl) {
  const unloaded = [];
  try {
    const psResp = await fetch(`${ollamaBaseUrl}/api/ps`);
    if (psResp.ok) {
      const psData = await psResp.json();
      for (const m of psData?.models ?? []) {
        await fetch(`${ollamaBaseUrl}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: m.name, prompt: "", keep_alive: 0 }),
        }).catch(() => undefined);
        unloaded.push(m.name);
      }
    }
  } catch {
    // ignore
  }
  if (whisperBaseUrl) {
    try {
      const resp = await fetch(`${whisperBaseUrl}/unload`, { method: "POST" });
      if (resp.ok) {
        const data = await resp.json();
        if (data?.unloaded) unloaded.push("faster-whisper");
      }
    } catch {
      // ignore
    }
  }
  return unloaded;
}

async function uploadImageToComfy(comfyuiBaseUrl, imagePath) {
  const buf = await fsp.readFile(imagePath);
  const fileName = path.basename(imagePath);
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(buf)]), fileName);
  form.append("overwrite", "true");
  const resp = await fetch(`${comfyuiBaseUrl}/upload/image`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) {
    throw new Error(`上传参考图至 ComfyUI 失败 (${resp.status}): ${await resp.text()}`);
  }
  const data = await resp.json();
  if (!data?.name) throw new Error("ComfyUI /upload/image 未返回文件名");
  return data.name;
}

async function runComfyVideoWorkflow(cfg, params) {
  return withExternalVramLock(cfg.lockFile, params.taskLabel, async () => {
    const t0 = Date.now();
    await releaseOllamaVram(cfg.ollamaBaseUrl, cfg.whisperBaseUrl);

    try {
      const queueResp = await fetch(`${cfg.comfyuiBaseUrl}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: params.workflow }),
        signal: AbortSignal.timeout(30000),
      });
      if (!queueResp.ok) {
        throw new Error(`ComfyUI 提交作业失败 (${queueResp.status}): ${await queueResp.text()}`);
      }
      const queued = await queueResp.json();
      const promptId = queued?.prompt_id;
      if (!promptId) throw new Error("ComfyUI 未返回 prompt_id");

      const deadline = Date.now() + (params.timeoutMinutes ?? 25) * 60 * 1000;
      let outputFile = null;

      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 3000));
        const histResp = await fetch(`${cfg.comfyuiBaseUrl}/history/${promptId}`, {
          signal: AbortSignal.timeout(10000),
        });
        if (!histResp.ok) continue;
        const hist = await histResp.json();
        const entry = hist?.[promptId];
        if (!entry) continue;

        if (entry.status?.status_str === "error") {
          throw new Error(
            `ComfyUI 渲染失败: ${JSON.stringify(entry.status.messages ?? []).slice(0, 600)}`,
          );
        }

        const saveOut = entry.outputs?.[params.saveNodeId];
        const fileItem = saveOut?.images?.[0] ?? saveOut?.videos?.[0];
        if (fileItem?.filename) {
          outputFile = fileItem;
          break;
        }
      }

      if (!outputFile) {
        throw new Error("ComfyUI 渲染超时或未产出视频文件");
      }

      const qs = new URLSearchParams({
        filename: outputFile.filename,
        subfolder: outputFile.subfolder ?? "",
        type: outputFile.type ?? "output",
      });
      const viewResp = await fetch(`${cfg.comfyuiBaseUrl}/view?${qs.toString()}`, {
        signal: AbortSignal.timeout(60000),
      });
      if (!viewResp.ok) {
        throw new Error(`下载 ComfyUI 视频输出失败 (${viewResp.status})`);
      }
      const mp4Buf = Buffer.from(await viewResp.arrayBuffer());
      const outDir = path.join(cfg.dataDir, "videos");
      await fsp.mkdir(outDir, { recursive: true });
      const fileName = `${params.engine}_${Date.now()}.mp4`;
      const mp4Path = path.join(outDir, fileName);
      await fsp.writeFile(mp4Path, mp4Buf);

      return {
        engine: params.engine,
        mp4Path,
        fileName,
        width: params.width,
        height: params.height,
        length: params.length,
        elapsedSec: Math.round((Date.now() - t0) / 1000),
        mode: params.mode,
        hasAudio: params.hasAudio,
      };
    } finally {
      await fetch(`${cfg.comfyuiBaseUrl}/free`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      }).catch(() => undefined);
    }
  });
}

async function getFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function main() {
  const args = process.argv.slice(2);
  const cfg = resolveRuntimeConfig();

  if (args.includes("--status")) {
    let comfy = "未启动或不可达";
    try {
      const r = await fetch(`${cfg.comfyuiBaseUrl}/system_stats`, {
        signal: AbortSignal.timeout(2500),
      });
      comfy = r.ok ? `✅ 在线 (${cfg.comfyuiBaseUrl})` : `异常 HTTP ${r.status}`;
    } catch {
      // ignore
    }
    const lock = readVramLock(cfg.lockFile);
    console.log(
      [
        "🎬 **本地双引擎视频工作台状态 (RTX 2080 Ti)**",
        `- **ComfyUI**: ${comfy}`,
        `- **VRAM 互斥锁**: ${lock ? `🔒 占用中 (${lock.task})` : "🔓 空闲"}`,
        "- **引擎 1 (默认极速)**: `Wan2.2-TI2V-5B`（约 39s~60s，支持 T2V/I2V）",
        "- **引擎 2 (`--h3` 音画同步)**: `HyperFlow H3 Flash 14B Q3_K_M`（立体声同步音效，支持 T2V/I2V）",
      ].join("\n"),
    );
    return;
  }

  const rawArg = await getFlagValue(args, "--raw");
  const promptArg = await getFlagValue(args, "--prompt");
  const imagePath = await getFlagValue(args, "--image");
  const wantJson = args.includes("--json");

  let spec;
  if (rawArg !== undefined) {
    spec = parseVideoCommandArgs(rawArg);
  } else if (promptArg !== undefined) {
    const flags = [];
    if (args.includes("--h3")) flags.push("--h3");
    if (args.includes("--hd")) flags.push("--hd");
    const sec = await getFlagValue(args, "--sec");
    if (sec) flags.push("--sec", sec);
    const steps = await getFlagValue(args, "--steps");
    if (steps) flags.push("--steps", steps);
    spec = parseVideoCommandArgs(`${flags.join(" ")} ${promptArg}`.trim());
  } else {
    console.error("用法: run.mjs --status | --raw \"<args>\" [--image <path>] [--json] | --prompt \"<text>\" [--h3] [--hd] [--sec N] [--steps N] [--image <path>] [--json]");
    process.exit(1);
  }

  if (!spec.prompt) {
    console.error("缺少视频提示词");
    process.exit(1);
  }

  let startImageName;
  if (imagePath) {
    startImageName = await uploadImageToComfy(cfg.comfyuiBaseUrl, imagePath);
  }

  const res =
    spec.engine === "h3"
      ? await runComfyVideoWorkflow(cfg, {
          engine: "h3",
          taskLabel: "HyperFlow-H3-Flash (14B)",
          workflow: buildHyperFlowH3Workflow({
            prompt: spec.prompt,
            width: spec.width,
            height: spec.height,
            length: spec.length,
            steps: spec.steps,
            startImageName,
          }),
          saveNodeId: "14",
          width: spec.width,
          height: spec.height,
          length: spec.length,
          mode: startImageName ? "I2V" : "T2V",
          hasAudio: true,
          timeoutMinutes: 30,
        })
      : await runComfyVideoWorkflow(cfg, {
          engine: "wan22",
          taskLabel: "Wan2.2-TI2V-5B",
          workflow: buildWan22Workflow({
            prompt: spec.prompt,
            width: spec.width,
            height: spec.height,
            length: spec.length,
            steps: spec.steps,
            startImageName,
          }),
          saveNodeId: "11",
          width: spec.width,
          height: spec.height,
          length: spec.length,
          mode: startImageName ? "I2V" : "T2V",
          hasAudio: false,
          timeoutMinutes: 15,
        });

  if (wantJson) {
    console.log(JSON.stringify(res));
  } else {
    console.log(
      `✅ 视频已生成（${res.engine.toUpperCase()} · ${res.mode} · ${res.width}×${res.height} · ${res.length} 帧${res.hasAudio ? " · 含同步立体声" : ""} · 耗时 ${res.elapsedSec}s）\n文件：${res.mp4Path}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[video-studio] error:", err);
    process.exit(1);
  });
}
