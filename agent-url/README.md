# 已有 Agent 访问地址的接入

适用场景：平台已有一个 Agent 并开启了公网访问，拿到了形如
`https://<AgentId>.ma.workbuddy.cn` 的访问地址，要接入它的对话能力。不使用
managed-agent-sdk，控制面与数据面都直接请求。可运行的 demo 见
[`../example/agent-url/`](../example/agent-url/)，两个版本同构，只是控制面不同：

| 文件 | 控制面 | 数据面 |
|---|---|---|
| [`demo_capi.mjs`](../example/agent-url/demo_capi.mjs) | 腾讯云 API（TC3 签名由官方通用客户端完成） | 直连 ACP（[`acp.mjs`](../example/agent-url/acp.mjs)） |
| [`demo_openapi.mjs`](../example/agent-url/demo_openapi.mjs) | WorkBuddy OpenAPI（REST） | 直连 ACP（[`acp.mjs`](../example/agent-url/acp.mjs)） |

## 1. 地址的含义

| 项 | 值 |
|---|---|
| 访问地址 | `https://<AgentId>.ma.workbuddy.cn` |
| AgentId | 域名子域（ULID，创建 Agent 时生成） |
| ACP 数据面地址 | 访问地址 + `/v1/agents/acp` |

会话创建后服务端下发的 `EndpointSet` 会回显同一个地址（`PUBLIC` 接入点），
两者一致；以服务端下发的为准，不要手工改域名。

## 2. 接入总流程

对话能力分两段：控制面创建会话、换取数据面 token；数据面用 ACP 协议对话。

```mermaid
sequenceDiagram
    participant C as 客户端
    participant API as 控制面（云 API 或 OpenAPI）
    participant ACP as ACP 接入点（给定地址 + /v1/agents/acp）

    C->>API: CreateAgentSession(AgentId)
    API-->>C: SessionId, EndpointSet（回显访问地址）
    C->>API: DescribeUserAccessToken
    API-->>C: AccessToken（用户级）

    C->>ACP: GET（建立 SSE 流）
    ACP-->>C: 200 + Acp-Connection-Id
    C->>ACP: POST initialize / session/load
    ACP-->>C: 202（结果从 SSE 流返回）

    C->>ACP: POST session/prompt
    ACP-->>C: SSE 流推送 agent_message_chunk，整轮结束返回 stopReason

    C->>ACP: DELETE（关闭连接，会话保留）
```

## 3. 控制面

### 3.1 腾讯云 API

| 项目 | 值 |
|---|---|
| 接入点 | `workbuddyenterprise.ap-beijing.tencentcloudapi.com`（`ap-guangzhou` 实测同样可达） |
| Region | `ap-beijing` |
| Version | `2026-07-09` |
| 凭证 | 腾讯云子账号 SecretId / SecretKey，需绑定企业身份 |

两个操作：`CreateAgentSession`（入参 `AgentId`，出参 `SessionId` / `EndpointSet`）、
`DescribeUserAccessToken`（出参 `AccessToken` / `ExpiresIn`）。

### 3.2 WorkBuddy OpenAPI

| 项目 | 值 |
|---|---|
| 地址前缀 | SaaS：`https://www.workbuddy.cn/v2/enterprises/{企业 ID}/managedagent`；专享 / 私有化：`https://{租户服务域名}/v2/enterprises/{企业 ID}/managedagent`，须用该租户自己的域名，不能用主站 |
| 鉴权 | `ck_` 开头的开放平台 key 放 `X-Api-Key: <key>`；`pt_` 开头的幻影令牌放 `Authorization: Bearer <key>` |
| 响应 | `{"code":0,"data":{...},"msg":"","requestId":"..."}`；HTTP 2xx 且 `code` 为 `0` 时成功，`data` 的键名是 camelCase |

对应的 REST 接口：`POST /agents/{AgentId}/sessions`（同 `CreateAgentSession`）、
`POST /user-access-token`（同 `DescribeUserAccessToken`）、
`GET /sessions?AgentId=…&pageSize=100`（同 `DescribeAgentSessionList`）。

### 3.3 使用要点

- **`CreateAgentSession` 非幂等**，每次调用拉起一个真实沙箱并计费（沙箱计费仅云 API 链路）。先查会话列表，
  有会话就复用（demo 按 `createdTime` 取最新一个），没有再创建。
- 会话没有销毁接口、没有空闲回收；断开 ACP 连接后沙箱仍在。
- token 是用户级的，一个 token 可给该用户的多个会话共用，客户端缓存即可；
  到期前 5 分钟换新，收到 401 时作废缓存重取一次。

## 4. 数据面（直连 ACP）

同一个 ACP 地址，三种 HTTP 方法：

| 方法 | 用途 | 关键请求头 |
|---|---|---|
| `GET` | 建立 SSE 长连接，接收全部推送 | `Authorization`、`X-Agent-Session-Id`、`Accept: text/event-stream`；响应头 `Acp-Connection-Id` 是连接 ID |
| `POST` | 发 JSON-RPC 消息 | 上面的头之外再加 `Acp-Connection-Id`、`Content-Type: application/json` |
| `DELETE` | 关闭本条连接 | 同 POST（无响应体，`204`） |

建连后依次发 `initialize`（`protocolVersion: 1`，`fs` 两项声明 `false`）、
`session/load`（`cwd` 固定 `/workspace`，`mcpServers` 传空数组），然后每轮发
`session/prompt`。**回复文本在结果里没有**，从本轮 `session/update` 通知的
`agent_message_chunk` 按顺序拼接；同一会话同时只能有一个进行中的 `session/prompt`。

curl 的完整调用序列（建连、initialize、session/load、prompt、关闭）见
[`acp/README.md §8`](../acp/README.md#8-调用示例)。

## 5. 运行 demo（Node.js ≥ 20.19）

公共变量：

```bash
export AGENT_URL='https://<你的 AgentId>.ma.workbuddy.cn'
```

云 API 版（在 `example/agent-url/` 目录里执行）：

```bash
export TENCENTCLOUD_SECRET_ID=AKID...
export TENCENTCLOUD_SECRET_KEY=...
cd example/agent-url
npm install
node demo_capi.mjs        # CAPI_REGION 可选，默认 ap-beijing
```

OpenAPI 版：

```bash
export WORKBUDDY_ENTERPRISE_ID=...
export WORKBUDDY_API_KEY=ck_...
node demo_openapi.mjs     # WORKBUDDY_ENDPOINT 可选，默认 https://www.workbuddy.cn
```

> 专享 / 私有化环境必须显式传 `WORKBUDDY_ENDPOINT=https://{租户服务域名}`，默认主站只适用于 SaaS。
> `ck_` 只在其签发环境内有效，跨环境调用会被网关拒绝。

| 依赖 | 用途 |
|---|---|
| `tencentcloud-sdk-nodejs-common` | 云 API 版控制面：TC3 签名、拆 `Response` 外层、把 `Response.Error` 转成异常 |
| `eventsource-parser` | SSE 流解析 |
| Node 内置 `fetch` | 数据面与 OpenAPI 版控制面的 HTTP 请求 |

### 实现要点（两版共用）

- 会话复用：先查会话列表，按 `createdTime` 取最新一个，没有才 `CreateAgentSession`，
  避免每次运行都拉起新沙箱。
- `initialize` / `session/load` 的 POST 返回 `202`，结果从 GET 流返回；
  `session/prompt` 的结果可能在 POST 自己的 SSE 流，也可能在 GET 流 ——
  两条流同构分发，按 JSON-RPC `id` 把结果与请求对应。
- 回复文本来自本轮 `agent_message_chunk` 增量。`session/load` 阶段服务端会回放
  历史消息（同样以 `agent_message_chunk` 下发），demo 只统计 `session/prompt`
  发出之后的增量。
- 本轮用量来自 `usage_update` 通知（服务端扩展字段 `inputTokens` / `outputTokens` /
  `model`）；`session/prompt` 结果里没有 usage。
- `session/prompt` 不设普通请求超时，由客户端计时，上限 180 秒，超时发
  `session/cancel`。
- Agent 反向请求按无人值守处理：`session/request_permission` 回「取消」，
  `_codebuddy.ai/question` 回「跳过」，其余方法回 `-32601`。

### 实测输出（云 API 版，ap-beijing）

```text
复用已有会话: 2117195764021727232（状态 IDLE）
ACP 已连接，提问: 用一句话介绍你自己
回复: 我是 WorkBuddy——同一句话，第九遍：能查、能算、能写、能搭、能跑，最后把成品递给你。
  共 47 字
  ✓ 本轮正常结束
  本轮用量: {"input_tokens":175378,"output_tokens":461,"cached_read_tokens":139776,"model":"deepseek-v4.1-flash","used":175378,"size":200000}
已断开 ACP 连接（会话保留，可继续复用）
```

### 实测输出（OpenAPI 版）

```text
复用已有会话: 2115742061531934720（状态 IDLE）
ACP 已连接，提问: 用一句话介绍你自己
回复: 我是测试助手——一个被设定成"尽量少说话"的角色，所以这第三遍的答案还是一句话：简洁、直接、不铺垫。
  共 50 字
  ✓ 本轮正常结束
  本轮用量: {"input_tokens":144472,"output_tokens":2148,"cached_read_tokens":106752,"model":"deepseek-v4.1-flash-ioa","used":144472,"size":200000}
已断开 ACP 连接（会话保留，可继续复用）
```

## 6. 常见错误

| 现象 | 原因与处理 |
|---|---|
| `AuthFailure.SecretIdNotFound` | 密钥与接入点环境不匹配（测试环境与线上各自发密钥），换匹配的一对 |
| `ResourceNotFound.Agent` | `AgentId` 不在该环境，或当前账号的企业没有这个 Agent。核对子域与凭证归属 |
| OpenAPI `401` `invalid_format` / `invalid_token` | API key 格式不对或已过期 |
| OpenAPI `403` `api key is not authorized for this enterprise` | key 与企业 ID 不匹配 |
| 数据面 `401` | token 过期或无效：作废缓存，重新 `DescribeUserAccessToken` 后重试一次 |
| 数据面 `403` | 权限问题（如使用别人创建的会话），重试无意义；用当前账号新建会话 |
| `stopReason=refusal` | 本轮被拒绝（额度、模型未开通等）；结构化原因在结果 `_meta["codebuddy.ai/errorMessage"]`，报障带上里面的 `requestId` |
| `502` `failed to resolve backend endpoint` | `SessionId` 与该接入点的 Agent 不对应，核对 `AgentId` 与 `SessionId` 来自同一环境 |

其余错误对照见 [`acp/README.md §6`](../acp/README.md#6-错误对照)。
