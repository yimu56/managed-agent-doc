# ACP 接入文档

本文说明如何不经过 SDK、直接按 ACP（Agent Client Protocol）协议接入 Managed Agent 的对话能力。
协议本身的定义见 [ACP 官方规范](https://agentclientprotocol.com)；本文只写本平台的接入方式、
传输细节和服务端的扩展字段。

按本文实现的代码示例见 [§9 示例代码](#9-示例代码)：网页对话示例的直连服务
[`example/react-chat/server-direct/`](../example/react-chat/server-direct/)，不用 SDK，
支持云 API 与 OpenAPI 两种接入方式。

## 目录

- [1. 整体流程](#1-整体流程)
- [2. 准备会话与凭证](#2-准备会话与凭证)
- [3. 传输层](#3-传输层)
- [4. 协议方法](#4-协议方法)
- [5. 链路追踪](#5-链路追踪)
- [6. 错误对照](#6-错误对照)
- [7. 默认参数](#7-默认参数)
- [8. 调用示例](#8-调用示例)
- [9. 示例代码](#9-示例代码)

---

## 1. 整体流程

接入分两段：控制面创建会话、换取数据面 token；数据面用 ACP 协议对话。控制面有两种接入方式，
提供的能力相同，任选一种：

| 接入方式 | 凭证 | 说明 |
|------|------|------|
| 腾讯云 API | 腾讯云子账号的 SecretId / SecretKey | TC3 签名，见 [§2.1](#21-创建会话) |
| WorkBuddy OpenAPI | 企业 ID + API key | REST 接口，见 [§2.4](#24-使用-openapi) |

```mermaid
sequenceDiagram
    participant C as 客户端
    participant API as 控制面（云 API 或 OpenAPI）
    participant ACP as ACP 接入点

    C->>API: CreateAgentSession(AgentId)
    API-->>C: SessionId, EndpointSet
    C->>API: DescribeUserAccessToken
    API-->>C: AccessToken, ExpiresIn

    C->>ACP: GET（建立 SSE 流）
    ACP-->>C: 200 + Acp-Connection-Id
    C->>ACP: POST initialize
    ACP-->>C: 202（结果从 SSE 流返回）
    C->>ACP: POST session/load
    ACP-->>C: 202（结果从 SSE 流返回）

    loop 每一轮对话
        C->>ACP: POST session/prompt
        ACP-->>C: SSE 流推送 session/update 通知
        ACP-->>C: SSE 流返回 prompt 结果（stopReason）
    end

    C->>ACP: DELETE（关闭连接）
    ACP-->>C: 204
```

---

## 2. 准备会话与凭证

### 2.1 创建会话

调用云 API `CreateAgentSession`：

| 项目 | 值 |
|------|------|
| 接入点 | `workbuddyenterprise.ap-beijing.tencentcloudapi.com` |
| Version | `2026-07-09` |
| Region | `ap-beijing` |
| 入参 | `AgentId`（必填）、`VersionId`（可选，不传则按 Agent 的流量分配规则选版本） |
| 出参 | `SessionId`、`EndpointSet` 等 |

已有会话可用 `DescribeAgentSession(SessionId)` 重新取到 `EndpointSet`。

> ⚠️ `CreateAgentSession` **不是幂等的**，每次调用都会拉起一个真实沙箱并产生费用（沙箱计费仅云 API 链路）。服务端没有销毁会话的接口，
> 也没有空闲超时回收，关闭 ACP 连接不会释放沙箱。请复用会话，不要在循环里反复创建；网络超时后重试前，
> 先用 `DescribeAgentSessionList` 确认是否已经创建成功。

### 2.2 拼接 ACP 地址

`EndpointSet` 是接入点数组，每个元素含 `EndpointType`（`PUBLIC` / `PRIVATE`）和 `Url`。
优先取 `EndpointType` 为 `PUBLIC` 的 `Url`，在末尾加上固定路径 `/v1/agents/acp`：

```text
EndpointSet = [{"EndpointType":"PUBLIC","Url":"https://01M4TBXRFJXWFBET06Z82SAJM4.ma.workbuddy.cn"}]

ACP 地址 = https://01M4TBXRFJXWFBET06Z82SAJM4.ma.workbuddy.cn/v1/agents/acp
```

`AgentId` 编码在域名的子域里，地域与私有化部署也由服务端决定。**不要自己拼接域名**，一律使用服务端下发的 `Url`。

### 2.3 换取数据面 token

调用云 API `DescribeUserAccessToken`（无业务入参，身份取自 TC3 签名里的账号）：

| 出参 | 说明 |
|------|------|
| `AccessToken` | 数据面 token，放在 `Authorization: Bearer <AccessToken>` |
| `TokenType` | token 类型 |
| `ExpiresIn` | 有效期（秒） |
| `Scope` | 权限范围 |

使用要点：

- token 是**用户级**的，同一个 token 可以给该用户的多个会话共用，建议在客户端级别缓存。
- 到期前 5 分钟就换新 token，不要等到收到 401。`ExpiresIn` 缺失时按 3600 秒估算。
- 多个请求同时需要换 token 时，只发一次 `DescribeUserAccessToken`，其余请求等待同一个结果。
- 收到 401 时作废缓存并重新换取；收到 403 不要换 token 重试，权限不会因此改变。
- `AccessToken` 为空，通常是子账号没有绑定企业身份。

### 2.4 使用 OpenAPI

§2.1 ~ §2.3 用到的三个云 API 操作，在 WorkBuddy OpenAPI 上都有对应的 REST 接口，得到的
`SessionId`、`EndpointSet`、`AccessToken` 与云 API 相同，之后的 ACP 接入完全一样。

| 项目 | 值 |
|------|------|
| 地址前缀 | SaaS：`https://www.workbuddy.cn/v2/enterprises/{企业 ID}/managedagent`；专享 / 私有化：`https://{租户服务域名}/v2/enterprises/{企业 ID}/managedagent`，须用该租户自己的域名，不能用主站（`ck_` 只在其签发环境内有效，跨环境会返回 `401 {"message":"not_found"}`） |
| 鉴权 | `ck_` 开头的开放平台 key 放在 `X-Api-Key: <key>`；`pt_` 开头的幻影令牌放在 `Authorization: Bearer <key>` |
| 响应 | `{"code":0,"data":{...},"msg":"","requestId":"..."}`，HTTP 2xx 且 `code` 为 `0` 时成功，`data` 的键名是 camelCase（如 `sessionId`、`endpointSet`、`accessToken`）；`code` 不为 `0` 时 `code` 是与云 API 相同的错误码字符串，`msg` 是原因 |

| 云 API | OpenAPI | 说明 |
|------|------|------|
| `CreateAgentSession` | `POST /agents/{AgentId}/sessions`，请求体 `{"AgentId":"..."}` | 同样不是幂等的 |
| `DescribeAgentSession` | `GET /agents/{AgentId}/sessions/{SessionId}` | 路径里要有 `AgentId` |
| `DescribeUserAccessToken` | `POST /user-access-token`，请求体 `{}` | |

只知道 `SessionId` 时，先用 `GET /sessions?SessionId=<SessionId>&pageSize=1` 查会话列表，从
`data.sessionSet[0].agentId` 得到 `AgentId`。

API key 不对或企业 ID 不对时，网关直接拒绝，响应体不是上面的格式：

| 场景 | 响应 |
|------|------|
| `ck_` key 格式不对 | `401` `{"message":"invalid_format"}` |
| `pt_` 令牌无效或过期 | `401` `{"error_description":"invalid or expired token","error":"invalid_token"}` |
| key 不属于该企业 | `403` `{"error":{"message":"api key is not authorized for this enterprise",...}}` |

---

## 3. 传输层

传输方式是 Streamable HTTP：同一个 ACP 地址，用三种 HTTP 方法完成全部交互。

| 方法 | 用途 |
|------|------|
| `GET` | 建立 SSE 长连接，接收服务端推送的全部消息（RPC 结果、通知、Agent 反向请求） |
| `POST` | 发送一条 JSON-RPC 消息（请求、通知、或对 Agent 反向请求的响应） |
| `DELETE` | 关闭本条连接 |

### 3.1 请求头

| 请求头 | GET | POST | DELETE | 说明 |
|------|:---:|:---:|:---:|------|
| `Authorization` | ✅ | ✅ | ✅ | `Bearer <AccessToken>` |
| `X-Agent-Session-Id` | ✅ | ✅ | ✅ | 会话 ID。token 是用户级的，服务端靠这个头找到会话 |
| `Acp-Connection-Id` | 重连时 | ✅ | ✅ | GET 响应头返回的连接 ID |
| `Accept` | `text/event-stream` | `application/json, text/event-stream` | — | |
| `Content-Type` | — | `application/json` | — | |
| `Last-Event-ID` | 重连时 | — | — | 最后收到的 SSE 事件 `id`，用于从断点继续接收 |
| `traceparent` / `X-Trace-Id` | 可选 | 可选 | 可选 | 见 [§5 链路追踪](#5-链路追踪) |

### 3.2 建立 SSE 流（GET）

```http
GET /v1/agents/acp HTTP/1.1
Host: 01M4TBXRFJXWFBET06Z82SAJM4.ma.workbuddy.cn
Authorization: Bearer eyJhb...
X-Agent-Session-Id: 2109950138386931712
Accept: text/event-stream
```

成功时返回 `200`、`Content-Type: text/event-stream`，响应头 `Acp-Connection-Id` 带连接 ID（一段较长的不透明字符串，原样保存即可）。
响应头里没有 `Acp-Connection-Id` 时视为建连失败。

SSE 帧格式：

```text
:

event: message
data: {"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,...}}

id: 5
event: message
data: {"jsonrpc":"2.0","method":"session/update","params":{...}}
```

- 以 `:` 开头的行是注释。建连后服务端先发一行带大量空格的注释，之后约每 10 秒发一行 `: heartbeat <毫秒时间戳>`。注释不含数据，但要算作连接仍然活跃。
- `event` 为 `message` 或缺省时，`data` 是一条 JSON-RPC 消息；多行 `data` 按 SSE 规范拼接。
- 对话期间的事件带递增的 `id`，记下最后一个，重连时放进 `Last-Event-ID`。
- SSE 是标准格式，请使用成熟的 SSE 客户端库解析。

### 3.3 发送消息（POST）

```http
POST /v1/agents/acp HTTP/1.1
Authorization: Bearer eyJhb...
X-Agent-Session-Id: 2109950138386931712
Acp-Connection-Id: lc1.MTEu...
Content-Type: application/json
Accept: application/json, text/event-stream

{"jsonrpc":"2.0","id":0,"method":"initialize","params":{...}}
```

POST 的响应有三种形式，客户端都要处理：

| 响应 | 处理方式 |
|------|------|
| `202`，空响应体 | 结果稍后从 GET 的 SSE 流返回 |
| `200`，`Content-Type: text/event-stream` | 在后台读完这条 SSE 流，其中的 JSON-RPC 消息与 GET 流同样处理；不要阻塞等待它结束再发下一条 POST |
| `200`，`Content-Type: application/json` | 响应体就是一条 JSON-RPC 消息 |

各方法的响应：

| 方法 | HTTP 响应 | 结果从哪里返回 |
|------|------|------|
| `initialize` | `202` 空响应体 | GET 的 SSE 流 |
| `session/load` | `202` 空响应体 | GET 的 SSE 流 |
| `session/prompt` | `200` `text/event-stream`，整轮结束后才关闭 | 两种都可能：POST 返回的 SSE 流（同时带有 `_codebuddy.ai/teams` 通知），或 GET 的 SSE 流（POST 的流里只有注释行） |
| `session/cancel` | `202` 空响应体 | 通知没有结果 |

所以客户端要同时读取 GET 的流和 POST 返回的流，按 JSON-RPC 的 `id` 把结果和请求对应起来。

### 3.4 断线重连

- GET 的 SSE 流断开后重新发 GET，带上 `Last-Event-ID`；之后的 POST 使用最新一次 GET 响应里的 `Acp-Connection-Id`。
- 重连间隔按指数退避：从 1 秒开始逐次翻倍，最多 30 秒，每次加上 ±25% 的随机抖动。
- 60 秒内没有收到任何数据（包括注释行）时，判定连接失效，主动断开并重连。
- GET 返回 401 或 403 时不要重连，重试不会改变结果，直接把响应体里的原因报给上层。
- 重连只恢复连接，不要重新发送已经发出的 `session/prompt`。

### 3.5 关闭连接（DELETE）

```http
DELETE /v1/agents/acp HTTP/1.1
Authorization: Bearer eyJhb...
X-Agent-Session-Id: 2109950138386931712
Acp-Connection-Id: lc1.MTEu...
```

返回 `204`。DELETE 失败可以忽略，服务端会超时回收连接。DELETE 只关闭连接，会话和沙箱仍然存在，可以重新建连继续对话。

---

## 4. 协议方法

每条连接建好后，依次发 `initialize`、`session/load`，然后才能发 `session/prompt`。
会话由云 API 创建，数据面用 `session/load` 载入，不调用 `session/new`。

### 4.1 `initialize`

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 0,
  "method": "initialize",
  "params": {
    "protocolVersion": 1,
    "clientCapabilities": {
      "fs": { "readTextFile": false, "writeTextFile": false }
    }
  }
}
```

客户端没有本地文件系统和终端，`fs` 两项都声明为 `false`。

结果：

```json
{
  "jsonrpc": "2.0",
  "id": 0,
  "result": {
    "protocolVersion": 1,
    "agentCapabilities": {
      "loadSession": true,
      "elicitation": { "form": true, "url": true }
    },
    "agentInfo": { "name": "cloud-agent", "version": "1.0.0" }
  }
}
```

`agentCapabilities.loadSession` 不为 `true` 时无法继续，应报错。

### 4.2 `session/load`

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "session/load",
  "params": {
    "sessionId": "2109950138386931712",
    "cwd": "/workspace",
    "mcpServers": []
  }
}
```

- `sessionId` 是 `CreateAgentSession` 返回的 `SessionId`。
- `cwd` 固定为 `/workspace`（沙箱里的工作目录，由平台决定）。
- `mcpServers` 传空数组。连接器在 Agent 版本上配置，由服务端装配，客户端不要在这里传。

结果里带当前模型 `models.currentModelId` 和可用模式 `modes.availableModes` 等信息。

### 4.3 `session/prompt`

请求：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/prompt",
  "params": {
    "sessionId": "2109950138386931712",
    "prompt": [{ "type": "text", "text": "用一句话介绍你自己" }]
  }
}
```

`prompt` 是 `ContentBlock` 数组，可用的类型：

| `type` | 关键字段 | 限制 |
|------|------|------|
| `text` | `text` | |
| `image` | `data`（base64）、`mimeType`、`uri?` | `data` 不带 `data:` 前缀，必须是完整有效的图片，残缺图片会导致本轮 `stopReason` 为 `refusal` |
| `resource_link` | `uri`、`name`、`mimeType?`、`size?`、`title?` | `uri` 必须是公网可以 GET 的 http(s) 地址，`file://` 和内网地址都不行；单个文件最大 100 MiB |

连接器需要动态 API Key 时，放在 `params._meta["X-MCP-Key"]`，值是一个对象，键名和取值由连接器决定。只对本轮生效，后续每轮需要时都要再带：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/prompt",
  "params": {
    "sessionId": "2109950138386931712",
    "prompt": [{ "type": "text", "text": "查一下我本月的订单" }],
    "_meta": { "X-MCP-Key": { "key1": "123456", "tenant_id": "tenant-9" } }
  }
}
```

结果：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "stopReason": "end_turn",
    "usage": {
      "inputTokens": 19427,
      "outputTokens": 87,
      "cachedReadTokens": 18752,
      "cachedWriteTokens": 675,
      "requestId": "01a134bef4ea72d1a6f1c7d09dbf31e8"
    }
  }
}
```

- `stopReason`：本轮结束原因，常见 `end_turn`、`cancelled`、`refusal`。
- `usage`：本轮 token 消耗。`model`（实际使用的模型）和 `requestId` 是服务端扩展字段。
  `inputTokens` 包含系统提示词等注入内容，一句很短的输入对应近 2 万 input token 属于正常情况。
- **回复文本不在结果里**，要从本轮的 `session/update` 通知中拼接，或在本轮结束后调用云 API `DescribeMessageEventList` 查询。

使用约束：

- **同一会话同时只能有一个 `session/prompt`**，上一轮返回结果后再发下一轮。
- `session/prompt` 的结果要等整轮对话结束才返回，**不要给它设置普通的请求超时**。需要时间上限时，由客户端计时并发 `session/cancel`。
- 模型绑定在 Agent 版本上；要换模型请创建使用该模型的版本，或使用 [§4.7](#47-sessionset_model实验性) 的 `session/set_model`。

#### 拒绝原因

`stopReason` 为 `refusal` 时，结果的 `_meta["codebuddy.ai/errorMessage"]` 可能带有拒绝原因。它的值是一个 **JSON 字符串**，解析后形如：

```json
{
  "code": -32003,
  "message": "企业总额度已全部用尽…",
  "data": {
    "category": "rate_limit",
    "details": "429 企业总额度已全部用尽，请联系企业管理员购买加量包。",
    "requestId": "01a0…",
    "statusCode": 429,
    "source": "lamp_agent_pool"
  }
}
```

| 字段 | 说明 |
|------|------|
| `data.category` | 分类，已知取值有 `rate_limit` / `internal`，服务端可能新增取值，不要只按已知取值判断 |
| `data.details` | 给人看的完整描述，可以直接展示 |
| `data.requestId` | 服务端请求 ID，报障时提供 |
| `data.statusCode` | 底层 HTTP 状态码 |
| `data.source` | 产生拒绝的服务端组件 |

服务端不保证一定提供 `_meta`，每个字段都可能缺失，解析失败时把原始字符串当作描述展示即可。

### 4.4 `session/update` 通知

对话期间服务端经 GET 的 SSE 流推送通知（没有 `id`，不需要响应）：

```json
{
  "jsonrpc": "2.0",
  "method": "session/update",
  "params": {
    "sessionId": "2109950430113337344",
    "update": {
      "sessionUpdate": "agent_message_chunk",
      "content": { "type": "text", "text": "我是 WorkBuddy" }
    }
  }
}
```

按 `params.update.sessionUpdate` 区分类型：

| 取值 | 含义 |
|------|------|
| `agent_message_chunk` | 回复文本的增量 |
| `agent_thought_chunk` | 思考过程的增量 |
| `user_message_chunk` | 用户消息回显 |
| `tool_call` / `tool_call_update` | 工具调用开始 / 状态更新 |
| `plan` / `plan_update` / `plan_removed` | 执行计划 |
| `available_commands_update` | 可用命令变化 |
| `current_mode_update` | 当前模式变化 |
| `config_option_update` | 配置项变化 |
| `session_info_update` | 会话状态变化，状态在 `update._meta["codebuddy.ai"].status`，取值有 `planning`、`working`、`completed` |
| `usage_update` | 上下文占用情况 |
| `session_end` | 本轮结束（服务端扩展，在 `usage_update` 之后出现） |

一轮简单问答的通知顺序：若干 `session_info_update` → 若干 `agent_thought_chunk` → 若干 `agent_message_chunk` → `usage_update` → `session_end` → `session_info_update`。

`usage_update` 的字段：

| 字段 | 含义 |
|------|------|
| `used` | 当前上下文已占用的 token 数，是累计值，不是本轮消耗 |
| `size` | 上下文窗口总大小 |
| `cost` | 会话累计成本（`amount` + `currency`），可能没有 |
| `inputTokens` / `outputTokens` | 本轮输入 / 输出 token（服务端扩展） |
| `cachedReadTokens` / `cachedWriteTokens` | 缓存读取 / 写入的 token（服务端扩展） |
| `model` | 实际使用的模型（服务端扩展） |

`used / size` 适合做上下文占用提示；统计本轮消耗请用 `session/prompt` 结果里的 `usage`。

### 4.5 扩展通知

服务端还会推送方法名以 `_` 开头的扩展通知，例如 `_codebuddy.ai/teams`（消息排队、开始处理等状态）。
还会推送 `session/endTurn` 通知，方法名不带 `_`，也不在 ACP 规范里。
这些通知不需要时直接忽略，不要对它们回复错误。

#### 4.5.1 `_codebuddy.ai/artifact`

Agent 在沙箱里输出文件（如 `PresentFiles` 工具展示的文件）并完成登记后，服务端经 SSE 流
下发这条产物通知（没有 `id`，不需要应答）：

```json
{
  "jsonrpc": "2.0",
  "method": "_codebuddy.ai/artifact",
  "params": {
    "sessionId": "2109950430113337344",
    "event": "created",
    "artifact": {
      "type": "media",
      "uri": "agent:///workspace/outputs/报告.md",
      "name": "报告.md",
      "artifactId": "0192f3a4-7b8c-7d9e-8f01-000000000001",
      "size": 2048,
      "persistStatus": "READY",
      "sourceTool": "PresentFiles"
    }
  }
}
```

| 字段 | 说明 |
|------|------|
| `artifact.artifactId` | 登记后的物料 ID（UUIDv7）。下载时调控制面 `DescribeSessionArtifactDownloadUrl`（云 API；OpenAPI 为 `POST /artifacts/{ArtifactId}/download-url`）换短期有效的预签名地址 |
| `artifact.name` / `artifact.size` | 文件名与大小（字节），`size` 可能缺失 |
| `artifact.persistStatus` | 处理状态。文件可能还在处理中，这时换下载地址会返回业务错误码 `ArtifactNotReady`（处理后失败是 `ArtifactUnavailable`） |

处理要点：

- 历史回放帧带 `_meta["codebuddy.ai"].mode = "history"`，属于历史轮次，不要挂到当前轮次。
- 字段残缺（缺 `artifact`、`name` 与 `artifactId` 都为空）的帧直接忽略，不影响对话。
- 没有 `artifactId` 的帧无法下载，展示意义不大，可以忽略。
- 历史轮次的产物不要从事件日志读：`DescribeMessageEventList` 目前不下发 `ARTIFACT`
  事件，按该类型过滤会被拒绝（`InvalidParameter.TracingRequest`）。产物登记的权威来源是
  `DescribeSessionArtifactList`（按 SessionId 查，带 `CreatedTime` 登记时间），按登记时间
  挂回所在轮次。

### 4.6 `session/cancel`

取消进行中的一轮对话。这是一条通知，没有 `id`：

```json
{ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "2109950138386931712" } }
```

行为：

| 观察项 | 结果 |
|------|------|
| POST 响应 | `202`，约 200ms |
| 进行中的 `session/prompt` | 返回结果，`stopReason` 为 `cancelled` |

发送 `session/cancel` 期间不要关闭连接，否则这条 POST 会被中止，服务端收不到取消。

### 4.7 `session/set_model`（实验性）

切换本会话使用的模型。这是协议扩展方法，方法名就是 `session/set_model`，前面**不加** `_`：

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "session/set_model",
  "params": { "sessionId": "2109950138386931712", "modelId": "hy4-preview-ioa" }
}
```

该方法尚未稳定，参数与行为可能变化。

### 4.8 Agent 反向发起的请求

沙箱里的 Agent 可能经 SSE 流向客户端发 JSON-RPC 请求（带 `id`），客户端必须用 POST 回复一条同 `id` 的响应，否则 Agent 会一直等待：

| 方法 | 回复方式 |
|------|------|
| `session/request_permission` | 没有人工确认能力时回复取消：`{"jsonrpc":"2.0","id":<同一个 id>,"result":{"outcome":{"outcome":"cancelled"}}}`，Agent 会按「用户取消」结束对应的工具调用，本轮对话继续 |
| `_codebuddy.ai/question` | Agent 的 `AskUserQuestion` 工具向用户提问，回复用户的回答，见 §4.8.1 |
| `fs/*`、终端相关方法 | `initialize` 时没有声明这些能力，按 JSON-RPC 回复 `-32601`（Method not found） |

#### 4.8.1 `_codebuddy.ai/question`

模型调用 `AskUserQuestion` 工具时，Agent 经 SSE 流发来这条请求，并等待回复后才继续本轮：

```json
{
  "jsonrpc": "2.0",
  "id": "1",
  "method": "_codebuddy.ai/question",
  "params": {
    "sessionId": "2109950138386931712",
    "toolCallId": "call_00_xxx",
    "inputType": "question",
    "schema": {
      "questions": [
        {
          "id": "q_0",
          "question": "你更喜欢哪种编程语言？",
          "header": "编程语言",
          "options": [
            { "label": "TypeScript", "description": "前端常用" },
            { "label": "Python", "description": "数据处理常用" }
          ],
          "multiSelect": false
        }
      ]
    }
  }
}
```

`toolCallId` 与同一轮 `session/update` 里 `AskUserQuestion` 工具调用的 `toolCallId` 相同。`questions` 是模型的原始输出，服务端原样转发，展示前需要整理：

| 字段 | 整理方式 |
|------|------|
| 题面 | 依次取 `question`、`header`，都没有时用 `Q1`、`Q2` 这样的序号 |
| 选项 | 依次取 `options`、`answers`；每个选项可能是字符串，也可能是对象，对象依次取 `label`、`value`、`description` 作为选项文本，都没有时丢弃该选项 |
| 多选 | `multiSelect` 为 `true` 时允许多选 |

回复的 `result.outcome` 是嵌套对象，三种动作：

| 动作 | `result` | Agent 的处理 |
|------|------|------|
| 提交 | `{"outcome":{"outcome":"submitted","data":{"answers":{"q_0":"TypeScript"}}}}` | 把回答交给模型，本轮继续 |
| 跳过 | `{"outcome":{"outcome":"submitted","data":{"answers":{"_action":"skip_question"}}}}` | 告诉模型用户不回答、用已有信息继续，本轮继续 |
| 停止 | `{"outcome":{"outcome":"cancelled","reason":"user cancelled"}}` | 用户停止了本轮，只在本轮被停止时使用 |

`answers` 的写法：

- 键为 `q_<序号>`，序号按题目在 `questions` 里的顺序从 0 开始。
- 值是字符串。多选的多个选项用 `, `（逗号加空格）连接；用户也可以不选选项、直接输入文字。
- 每道题都要给值，没有作答的题填 `未回答`。

请求丢失的处理：

- 按会话所属版本的运行后端，提问请求由 sandbox-proxy 或 lamp 下发。lamp 下发的请求会随断线重连重新下发，回答后不再重发。
- sandbox-proxy 只推送一次，不随断线重连重新下发：请求下发时 SSE 流正好断开，客户端就收不到这条请求。
- 同一个工具调用还会以 `session/update` 的 `tool_call` 下发：`_meta["codebuddy.ai"].toolName`（sandbox-proxy）或 `update._meta["codebuddy.ai/toolName"]`（lamp）为 `AskUserQuestion`，`rawInput.questions` 是同样的题目。
- 客户端收到这条 `tool_call` 后约 1.5 秒仍没收到提问请求、工具调用也还没结束（没有收到 `completed` / `failed` 等结束状态），就用 `rawInput.questions` 向用户提问，回复时以 `toolCallId` 作为 JSON-RPC `id`。sandbox-proxy 收到 `id` 对不上的回复时，如果只有一个提问在等待回答，就把回复交给这个提问。
- 提问请求随后到达时用同一个回答回复它的 `id`，不要再问一次用户。

---

## 5. 链路追踪

每一轮对话生成一个 W3C trace 上下文，放在本轮发出的所有请求上（包括本轮内发生的建连、重连和 `session/cancel`）：

| 请求头 | 格式 | 示例 |
|------|------|------|
| `traceparent` | `00-<traceId>-<spanId>-01` | `00-9ec99c893db94ddaad88c384cdbdc761-1a2b3c4d5e6f7a8b-01` |
| `X-Trace-Id` | `<traceId>` | `9ec99c893db94ddaad88c384cdbdc761` |

- `traceId` 是 32 位小写十六进制，不能全为 0；`spanId` 是 16 位小写十六进制，不能全为 0。格式不合法时服务端会忽略。
- 服务端在响应头 `x-trace-id` 里回写 traceId。排查问题时提供这个值，可以检索服务端的完整链路。
- 下一轮对话换新的 trace 上下文。

---

## 6. 错误对照

| 场景 | 响应 | 处理方式 |
|------|------|------|
| 缺少 `Authorization` 或 token 无效 | `401`，响应体是网关的 HTML 页面 | 作废 token 缓存，重新调用 `DescribeUserAccessToken` 后重试一次 |
| 已认证但没有权限 | `403` | 不要重试，检查账号权限 |
| 当前账号对该会话没有对话权限（如别人创建的会话） | GET 返回 `403` `{"error":"backend GET /acp returned 403: {\"code\":403,\"msg\":\"agentos Lamp API returned status 403: actor has no runtime role\"}"}` | 不要重试，用当前账号新建一个会话 |
| 缺少 `X-Agent-Session-Id` | `400` `{"error":"X-Agent-Session-Id header is required"}` | 补上请求头 |
| 会话不属于该接入点的 Agent，或会话不存在 | `502` `{"error":"failed to resolve backend endpoint: ... session ... not found for agent ..."}` | 检查 `SessionId` 与 `EndpointSet` 是否来自同一个会话 |
| GET 响应头没有 `Acp-Connection-Id` | — | 视为建连失败 |
| 本轮被拒绝 | `session/prompt` 结果 `stopReason` 为 `refusal` | 读取 `_meta["codebuddy.ai/errorMessage"]`，见 [§4.3 拒绝原因](#拒绝原因) |

非 2xx 响应请保留响应体和响应头 `x-request-id`，服务端的具体原因只在响应体里。

---

## 7. 默认参数

下表是 SDK 使用的数值，直接接入时可作参考：

| 参数 | 值 |
|------|------|
| ACP 协议版本 | `1` |
| 沙箱工作目录（`cwd`） | `/workspace` |
| GET 建连超时 | 30 秒 |
| `initialize` 超时 | 30 秒 |
| POST 请求超时（不含等待 `session/prompt` 结果） | 30 秒 |
| 心跳超时（无任何数据） | 60 秒 |
| 重连初始间隔 / 最大间隔 | 1 秒 / 30 秒，±25% 随机抖动 |
| token 提前刷新时间 | 到期前 5 分钟 |
| `ExpiresIn` 缺失时的估算有效期 | 3600 秒 |
| DELETE 超时 | 5 秒 |

---

## 8. 调用示例

用 curl 完成一轮对话。以下命令假设已经按 §2 拿到这三个值，bash 和 zsh 都可以执行：

```bash
export ACP_URL='https://<接入点>/v1/agents/acp'   # §2.2
export SESSION_ID='<SessionId>'                   # §2.1
export TOKEN='<AccessToken>'                      # §2.3
```

### 第 1 步：建立 SSE 流（§3.2）

GET 在后台持续运行，响应头写入 `acp-headers.txt`，SSE 流写入 `acp-stream.log`。可以在另一个终端用 `tail -f acp-stream.log` 实时查看。

```bash
curl -sS -N "$ACP_URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Agent-Session-Id: $SESSION_ID" \
  -H 'Accept: text/event-stream' \
  -D acp-headers.txt -o acp-stream.log &
GET_PID=$!

sleep 2 && cat acp-headers.txt
```

从响应头里复制 `acp-connection-id` 的值：

```bash
export CONN_ID='<acp-connection-id 的值>'
```

### 第 2 步：`initialize` 与 `session/load`（§4.1、§4.2）

POST 的公共请求头都一样，先定义一个函数：

```bash
acp_post() {
  curl -sS -N -X POST "$ACP_URL" \
    -H "Authorization: Bearer $TOKEN" \
    -H "X-Agent-Session-Id: $SESSION_ID" \
    -H "Acp-Connection-Id: $CONN_ID" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -w '\nHTTP %{http_code}\n' \
    "$@"
}

acp_post -d '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false}}}}'

acp_post -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session/load\",\"params\":{\"sessionId\":\"$SESSION_ID\",\"cwd\":\"/workspace\",\"mcpServers\":[]}}"
```

两条都返回 `HTTP 202`，结果在 `acp-stream.log` 里：

```text
data: {"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"elicitation":{"form":true,"url":true}},"agentInfo":{"name":"cloud-agent","version":"1.0.0"}}}
data: {"jsonrpc":"2.0","id":1,"result":{"_meta":{"codebuddy.ai":{"historyEndOffset":-1}},"models":{...,"currentModelId":"auto"},"modes":{...}}}
```

### 第 3 步：`session/prompt`（§4.3、§5）

这条命令要等整轮对话结束才返回。

```bash
TRACE_ID=$(openssl rand -hex 16)
acp_post \
  -H "traceparent: 00-$TRACE_ID-$(openssl rand -hex 8)-01" \
  -H "X-Trace-Id: $TRACE_ID" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"session/prompt\",\"params\":{\"sessionId\":\"$SESSION_ID\",\"prompt\":[{\"type\":\"text\",\"text\":\"用一句话介绍你自己\"}]}}"
```

输出如下（省略了注释行里的大量空格），本轮结果在 POST 的响应体里：

```text
:

event: message
data: {"jsonrpc":"2.0","method":"_codebuddy.ai/teams","params":{"messageId":"a79b79d4-...","position":0,"queueVersion":1,"senderUserId":"100053009053","type":"queued"}}

: heartbeat 1791948460259

event: message
data: {"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn","usage":{"inputTokens":19414,"outputTokens":421,"cachedReadTokens":1024,"cachedWriteTokens":18390,"requestId":"01a138736d787fa2b8b795f4a096661e"}}}

HTTP 200
```

回复文本以 `agent_message_chunk` 通知的形式出现在 `acp-stream.log` 里：

```text
data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"2110210830792859648","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"我是"}}}}
data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"2110210830792859648","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":" Work"}}}}
data: {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"2110210830792859648","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Bud"}}}}
```

把同一轮所有 `agent_message_chunk` 的 `text` 按顺序拼接起来，就是完整回复。

### 第 4 步：取消进行中的一轮（§4.6）

```bash
acp_post -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"session/prompt\",\"params\":{\"sessionId\":\"$SESSION_ID\",\"prompt\":[{\"type\":\"text\",\"text\":\"写一篇 800 字的散文，主题是秋天\"}]}}" &
PROMPT_PID=$!
sleep 5

acp_post -d "{\"jsonrpc\":\"2.0\",\"method\":\"session/cancel\",\"params\":{\"sessionId\":\"$SESSION_ID\"}}"
wait $PROMPT_PID
```

`session/cancel` 返回 `HTTP 202`，随后 `id` 为 3 的结果是：

```text
data: {"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}
```

### 第 5 步：关闭连接（§3.5）

```bash
curl -sS -X DELETE "$ACP_URL" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Agent-Session-Id: $SESSION_ID" \
  -H "Acp-Connection-Id: $CONN_ID" \
  -w 'HTTP %{http_code}\n'

kill $GET_PID
```

返回 `HTTP 204`。会话和沙箱仍然存在，下次从第 1 步开始即可继续对话。

---

## 9. 示例代码

[`example/react-chat/server-direct/`](../example/react-chat/server-direct/) 是按本文实现的服务端代码示例（Node.js / TypeScript），
不用 SDK，由服务端直接向控制面和 ACP 接入点发 HTTP 请求。它是网页对话示例
[`react-chat`](../example/react-chat/README.md) 的一种后端，页面上可以选择云 API 或 OpenAPI 接入方式。

在 `example/react-chat` 目录里启动（需要 Node ≥ 20.19）：

```bash
./start.sh direct
```

打开 <http://127.0.0.1:5173>，在顶部选择接入方式、填写凭证后点「连接」。启动时加上 `DIRECT_DEBUG=1`
可以看到建连、重连、忽略的通知等调试日志（不含对话内容）：

```bash
DIRECT_DEBUG=1 npm run dev:direct
```

本文各节对应的代码：

| 本文章节 | 文件 | 内容 |
|------|------|------|
| §2.1 ~ §2.3 | [`capi.ts`](../example/react-chat/server-direct/capi.ts) | 云 API 调用，TC3 签名由腾讯云官方通用客户端 `tencentcloud-sdk-nodejs-common` 完成 |
| §2.4 | [`openapi.ts`](../example/react-chat/server-direct/openapi.ts) | OpenAPI 调用：路由、鉴权头、响应解析、键名转换 |
| §2 | [`control-plane.ts`](../example/react-chat/server-direct/control-plane.ts) | 两种接入方式共用的控制面操作 |
| §2.3 | [`token.ts`](../example/react-chat/server-direct/token.ts) | token 缓存、提前刷新、并发合并、401 时作废 |
| §2.2、§3 | [`acp.ts`](../example/react-chat/server-direct/acp.ts) | 选择接入点、GET / POST / DELETE、SSE 解析（`eventsource-parser`）、按 `id` 分发消息、心跳与断线重连 |
| §4、§5 | [`session.ts`](../example/react-chat/server-direct/session.ts) | `initialize`、`session/load`、`session/prompt`、`session/cancel`、拒绝原因、链路追踪、Agent 反向请求 |
| §4.8.1 | [`question.ts`](../example/react-chat/server-direct/question.ts) | `_codebuddy.ai/question` 的整理与回复，以及提问请求丢失时按 `tool_call` 作答 |
| §4.5.1 | [`artifact.ts`](../example/react-chat/server-direct/artifact.ts) | `_codebuddy.ai/artifact` 产物通知的解析 |
| — | [`api.ts`](../example/react-chat/server-direct/api.ts) | 页面调用的 `/api` 接口，把 `session/update` 转成页面事件 |
