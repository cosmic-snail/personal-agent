---
name: video-studio
description: 本地 RTX 2080 Ti (ComfyUI) 双引擎视频工作台：支持 Wan2.2-TI2V-5B 极速出片与 HyperFlow H3 Flash 14B 音画同步立体声（T2V/I2V），内置跨进程 VRAM 互斥锁。
---

# Video Studio（本地双引擎视频工作台）

通过本机 ComfyUI (`127.0.0.1:8188`) 调用 RTX 2080 Ti (11GB) 双引擎渲染短视频 MP4：

- **默认极速引擎 (`wan22`)**：`Wan2.2-TI2V-5B`（约 39s~60s，支持 T2V / I2V，无声）
- **音画同步引擎 (`--h3`)**：`HyperFlow H3 Flash 14B Q3_K_M`（约 7.8m，支持 T2V / I2V，带同步立体声，低显存分块解码 `VAEDecodeTiled`）

## 显存安全机制

渲染期间自动写入 `data/vram.lock.json` 并主动卸载 Ollama / Faster-Whisper 显存；宿主的混合大脑路由器会感知该锁并将聊天自动切至云端 DeepSeek。渲染结束（含异常）自动调用 ComfyUI `/free` 并清理锁文件。

## 使用方式

```bash
# 查看 ComfyUI 与显存锁状态
node .agents/skills/video-studio/scripts/run.mjs --status

# 极速文生视频（默认 Wan2.2-TI2V-5B）
node .agents/skills/video-studio/scripts/run.mjs --raw "一只橘猫在窗台晒太阳" --json

# 音画同步大片（HyperFlow H3 Flash）+ 图生视频参考首帧
node .agents/skills/video-studio/scripts/run.mjs --raw "--h3 雨夜霓虹街道，轻柔雨声" --image data/keyframes/kf_xxx.png --json
```
