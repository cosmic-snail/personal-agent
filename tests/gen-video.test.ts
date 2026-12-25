import { describe, expect, it } from "vitest";
// @ts-expect-error ESM skill script module
import {
  buildHyperFlowH3Workflow,
  buildWan22Workflow,
  normalizeWanLength,
  parseVideoCommandArgs,
} from "../.agents/skills/video-studio/scripts/run.mjs";

describe("Dual-Engine Video Workflow Builder (Wan2.2 + HyperFlow H3 Flash)", () => {
  it("normalizes video duration to valid 4n+1 Wan2.2 frame counts", () => {
    expect((normalizeWanLength(2) - 1) % 4).toBe(0);
    expect((normalizeWanLength(3) - 1) % 4).toBe(0);
    expect((normalizeWanLength(5) - 1) % 4).toBe(0);
    expect(normalizeWanLength(2)).toBe(49);
  });

  it("parses /video flags for both wan22 and --h3 engines", () => {
    const fast = parseVideoCommandArgs("一只橘猫在窗台晒太阳");
    expect(fast).toEqual({
      engine: "wan22",
      prompt: "一只橘猫在窗台晒太阳",
      width: 768,
      height: 448,
      length: 49,
      steps: 20,
    });

    const h3 = parseVideoCommandArgs("--h3 街头吉他手弹唱，伴随轻柔吉他声 --hd --steps 6");
    expect(h3.engine).toBe("h3");
    expect(h3.width).toBe(1280);
    expect(h3.height).toBe(704);
    expect(h3.length).toBe(124);
    expect(h3.steps).toBe(6);
    expect(h3.prompt).toBe("街头吉他手弹唱，伴随轻柔吉他声");
  });

  it("builds valid Wan2.2 T2V and I2V ComfyUI graphs", () => {
    const t2v = buildWan22Workflow({ prompt: "sunset over ocean" }) as Record<string, any>;
    expect(t2v["1"].inputs.weight_dtype).toBe("fp8_e4m3fn");
    expect(t2v["3"].inputs.device).toBe("cpu");
    expect(t2v["7"].inputs.start_image).toBeUndefined();

    const i2v = buildWan22Workflow({
      prompt: "hair blowing in the wind",
      startImageName: "kf_123.png",
    }) as Record<string, any>;
    expect(i2v["12"].inputs.image).toBe("kf_123.png");
    expect(i2v["7"].inputs.start_image).toEqual(["12", 0]);
  });

  it("builds low-VRAM optimized HyperFlow H3 Flash joint video+audio graphs", () => {
    const h3 = buildHyperFlowH3Workflow({
      prompt: "Rain falling on neon street with gentle thunder",
      startImageName: "ref.png",
    }) as Record<string, any>;
    expect(h3["1"].class_type).toBe("HyperFlowLoader");
    expect(h3["1"].inputs.unet_name).toContain("Q3_K_M.gguf");
    expect(h3["2"].inputs.device).toBe("cpu");
    expect(h3["11"].class_type).toBe("VAEDecodeTiled");
    expect(h3["12"].class_type).toBe("VAEDecodeAudio");
    expect(h3["13"].inputs.audio).toEqual(["12", 0]);
    expect(h3["5"].inputs.first_frame).toEqual(["20", 0]);
  });
});
