# MEMORY.md — 活跃项目与系统状态（示例模板）

> 本文件记录当前活跃项目与宿主机状态，任务完成后应及时清理过时条目。

## 活跃项目
- **Personal Agent**：已部署本地 GPU + 云端混合大脑、飞书长连接机器人、MCP/Skills 与 `:3100` 可观测性看板。

## 系统状态
- **常驻服务**：`ollama`、`whisper-svc`、`comfyui`、`personal-agent`。
- **混合路由**：Pi `VirtualModel` 四槽位（`local` / `workhorse` / `think` / `long_multimodal`），支持 `memory/router_learned_anchors.json` 热加载。
