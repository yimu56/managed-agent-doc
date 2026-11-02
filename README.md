# Managed Agent SDK

腾讯云 WorkBuddy 企业版 Managed Agent 的 SDK 文档，提供 Node.js 与 Python 两种语言实现。

| 目录 | 内容 |
|---|---|
| [`node/`](./node/README.md) | Node.js SDK（`@tencent-ai/managed-agent-sdk`）的接入文档与 [变更记录](./node/CHANGELOG.md) |
| [`python/`](./python/README.md) | Python SDK（`managed-agent-sdk`）的接入文档与 [变更记录](./python/CHANGELOG.md) |
| [`agent-url/`](./agent-url/README.md) | 平台已有一个 Agent 并开启了公网访问（`https://<AgentId>.ma.workbuddy.cn`）时的接入文档，不使用 SDK；demo 在 [`example/agent-url/`](./example/agent-url/) |
| [`example/`](./example/README.md) | 可直接运行的示例：Node.js 与 Python 的完整流程脚本，以及网页对话示例 `react-chat/` |
| [`acp/`](./acp/README.md) | 不经过 SDK、直接按 ACP 协议接入对话能力的说明；代码示例见 [`example/react-chat/server-direct/`](./example/react-chat/server-direct/) |
