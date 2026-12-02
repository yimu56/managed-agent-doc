# Managed Agent SDK

腾讯云 WorkBuddy 企业版 Managed Agent 的 SDK 文档，提供 Node.js 与 Python 两种语言实现。

> **关于本仓库**
>
> 本仓库的文档与原有示例整理自腾讯云 WorkBuddy 企业版 Managed Agent 的官方文档，
> 版权归原项目及其作者所有，具体授权范围见 [LICENSE](./LICENSE)。
>
> [`example/quickstart/`](./example/quickstart/) 与 [`example/quickstart-go/`](./example/quickstart-go/)
> 为独立编写的示例，采用 MIT 许可。
>
> 整理这份副本的起因：接入过程中遇到的几个坑在原文档里没有说明，把实测结论和两个
> 最小示例一并补上，方便后来者少走弯路。实测记录见
> [`example/quickstart/TEST-REPORT.md`](./example/quickstart/TEST-REPORT.md)。

| 目录 | 内容 |
|---|---|
| [`node/`](./node/README.md) | Node.js SDK（`@tencent-ai/managed-agent-sdk`）的接入文档与 [变更记录](./node/CHANGELOG.md) |
| [`python/`](./python/README.md) | Python SDK（`managed-agent-sdk`）的接入文档与 [变更记录](./python/CHANGELOG.md) |
| [`agent-url/`](./agent-url/README.md) | 平台已有一个 Agent 并开启了公网访问（`https://<AgentId>.ma.workbuddy.cn`）时的接入文档，不使用 SDK；demo 在 [`example/agent-url/`](./example/agent-url/) |
| [`example/`](./example/README.md) | 可直接运行的示例：接入自有业务的最小示例 `quickstart/`（Node SDK）与 `quickstart-go/`（Go 零依赖），Node.js 与 Python 的完整流程脚本，以及网页对话示例 `react-chat/` |
| [`acp/`](./acp/README.md) | 不经过 SDK、直接按 ACP 协议接入对话能力的说明；代码示例见 [`example/react-chat/server-direct/`](./example/react-chat/server-direct/) 与 [`example/quickstart-go/`](./example/quickstart-go/) |

## 从哪开始

| 场景 | 建议入口 |
|---|---|
| 只是想连上一个已有 Agent 做一轮对话 | [`example/quickstart/`](./example/quickstart/)（Node SDK，约 500 行）或 [`example/quickstart-go/`](./example/quickstart-go/)（Go，零第三方依赖） |
| 要嵌进自有服务，不想引 SDK | [`acp/README.md`](./acp/README.md)，代码参考 [`example/quickstart-go/main.go`](./example/quickstart-go/main.go) |
| 只要一个网页能聊 | [`example/react-chat/`](./example/react-chat/README.md) |
| 平台侧已有 Agent 并开了公网访问 | [`agent-url/README.md`](./agent-url/README.md) |

## 接入前必看

- **`enterpriseId` 取 OpenAPI 路径里的那段**（如 `your-enterprise-id`），不是 19 位数字企业 ID。填错会返回 `403 token is not authorized for this enterprise`。
- **会话不是幂等的**：每次创建都拉起一个真实沙箱，服务端没有销毁接口，也没有空闲回收。务必复用会话。
- **输入 token 按「轮次 × 上下文累积」增长**，一句短输入对应近 2 万 input token 属正常；同一会话聊到第三轮可能接近 10 万。做成本预估不要按字数算。
- **首包延迟可能是十几秒的纯思考**（全是 `agent_thought_chunk`，正文还没开始）。超时阈值按这个量级设，别设 5 秒。

`example/quickstart/TEST-REPORT.md` 记录了 SDK 0.0.7 的实测结果，含 3 处与文档不符、2 处文档未覆盖的地方。
