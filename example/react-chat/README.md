# React 对话示例

一个可以直接对话的网页：顶部填凭证、选 Agent，左侧切换会话，右侧流式对话。

| 文件 | 内容 |
|------|------|
| `server/api.ts` | 全部 SDK 调用（挂在 Vite 开发服务器的 `/api` 下） |
| `server/display.ts` | 工具调用简述、输入输出格式化、历史消息合并（两套 Node 服务共用） |
| `server-direct/` | 同一套接口的直连实现：不用 SDK，直接调用控制面（云 API 或 OpenAPI）与 ACP 接口 |
| `server-python/main.py` | 同一套接口的 Python（FastAPI）实现 |
| `src/App.tsx` | 页面 |
| `src/api.ts` | 页面调用 `/api` 的封装 |
| `src/types.ts` | 页面与服务共用的消息结构 |
| `vite.config.ts` | Vite 配置 |

## 跑起来

需要 Node ≥ 20.19。在示例目录里一条命令选择后端：

```bash
./start.sh node      # /api 由 Node 服务端处理（默认）
./start.sh python    # /api 由 Python 服务端处理，需要 Python ≥ 3.10 与 uv
./start.sh direct    # /api 由直连服务处理（不用 SDK）
```

打开 <http://127.0.0.1:5173>，在顶部选择接入方式并填凭证，点「连接」，选择一个
Agent。示例只列出已有 Agent，不负责创建，可以先跑 [`../node`](../node) 示例或在
控制台建一个。Ctrl+C 退出时 Python 模式下的 FastAPI 服务会一并结束。

<details>
<summary>不用脚本时</summary>

Node 后端：

```bash
npm install
npm run dev
```

Python 后端（两个终端）：

```bash
cd server-python
uv run main.py
```

```bash
npm run dev:py
```
</details>

两种接入方式：

| 接入方式 | 凭证 | 说明 |
|---|---|---|
| 云 API | 腾讯云子账号的 SecretId / SecretKey | 走 TC3 签名 |
| OpenAPI | WorkBuddy 企业 ID + API key | `ck_` 前缀走 `X-Api-Key` 头，`pt_` 前缀的幻影令牌走 `Authorization: Bearer` 头，SDK 按前缀自动处理 |

回复按 Markdown 渲染（含表格）。思考过程和工具调用默认折叠：工具调用折叠时
显示状态、工具名、简述（命令、文件路径等）和耗时，展开可看输入参数与输出，
单个字段超过 4000 字会截断。本轮停止或出错时还没做完的工具调用显示为已中断（■）。
历史消息里没有思考过程。

Agent 调用 `AskUserQuestion` 工具提问时，对应的工具调用下方会出现提问表单：每道题
可以勾选选项，也可以自己填写，然后「提交」或「跳过」。点「停止」会结束本轮并收起
表单。历史消息里这个工具调用的简述是各题题面，展开后在输出里看到当时的回答。

Agent 在沙箱里输出文件（如 `PresentFiles` 展示的文件）并登记完成后，本轮回复里会出现
产物卡片（文件名 + 大小），点击即下载：页面先向本地服务换一个短期有效的预签名地址，
再经隐藏的 `<a download>` 触发浏览器保存；文件还在处理中或处理失败时，点击会提示
对应原因。三种后端都在本轮进行中实时拿到产物：直连后端自己解析数据面推送的
`_codebuddy.ai/artifact` 产物通知（见 [ACP 接入文档](../../acp/README.md)）；两套 SDK
后端经 `prompt` 的 `onArtifact` / `on_artifact` 回调接收同一条通知（SDK 0.0.7 起）。
历史消息里的产物来自登记表（`DescribeSessionArtifactList`），按登记时间挂到所在轮次
的助手消息上——事件日志（`DescribeMessageEventList`）目前不下发 `ARTIFACT` 事件，
按它过滤还会被服务端拒绝（`InvalidParameter.TracingRequest`）。

## 为什么要经过本地服务

SDK 需要在 Node 里运行（云 API 要用 SecretKey 签名），不能放进浏览器。所以页面把
凭证放在请求头里发给本机的 Vite 开发服务器，由 `server/api.ts` 调用 SDK：

- 服务只监听 `127.0.0.1`，凭证不出本机，也不会写进日志
- 页面把凭证存在 `sessionStorage`，关掉标签页即清除

这只适合本地体验。正式产品应把凭证放在自己的后端，不要让用户在页面上填写。

发送区上方有一个「连接器动态 API Key」输入框：Agent 的连接器调用外部服务需要
API Key 时，填入 JSON 对象（键名与取值由连接器决定，如 `{"key1": "xxx"}`），随
本轮 `session.prompt` 的 `mcpKey` 透传给服务端，只对发送的这轮生效；留空不传。

## ⚠️ 会产生费用

点「+ 新对话」会拉起一个**真实沙箱**并开始计费（沙箱计费仅云 API 链路），发送消息会消耗 token。服务端
**没有单独删除会话的接口**，会话只能随 Agent 一起删除，所以尽量复用已有会话。

## 用到的 SDK 接口

| 页面操作 | SDK 调用 |
|---|---|
| 连接 / Agent 下拉框 | `client.agents.list()` |
| 左侧会话列表 | `client.agents.get()` → `agent.sessions.list()` |
| 新对话 | `client.agents.get()` → `agent.sessions.create()` |
| 切换会话加载历史 | `client.sessions.get()` → `session.messages()`，含 `TOOL` 事件 |
| 发送消息 | `session.prompt(text, { onChunk, signal })`，回复文本在 `onChunk` 里；填了动态 API Key 时再传 `mcpKey` || 回复、思考过程、工具调用 | `onChunk` 中的 `agent_message_chunk` / `agent_thought_chunk` / `tool_call` 与 `tool_call_update` |
| 提问表单、提交与跳过 | `session.prompt()` 的 `onQuestion` 回调：提问经 SSE 推给页面，页面作答后由 `POST /api/sessions/:id/questions/:requestId` 交回回调；回调的 `signal` 中止时收起表单 |
| 停止 | `session.cancel()` |
| 助手消息里的产物卡片（实时通知） | `session.prompt()` 的 `onArtifact` / `on_artifact` 回调（SDK 0.0.7 起） |
| 助手气泡底部的用量（对话中实时刷新） | `onChunk` 中的 `usage_update`，经 `readUsageUpdate()` 读取服务端扩展字段；本轮结束再合并 `prompt()` 返回值的 `usage` 与 `traceId` |
| 历史回复的用量 | `session.messages()` 中一轮收尾的 `ASSISTANT` 事件带的 `Message.TokenUsage` |

产物接口（`DescribeSessionArtifactList` 列表、`DescribeSessionArtifactDownloadUrl` 下载
地址）SDK 还没有封装，`server/api.ts` 与 `server-python/main.py` 直接调控制面（云 API
或 OpenAPI，与 `server-direct/` 共用同一套实现）：列表用于历史恢复，下载地址在点击
卡片时实时换取。

## 直连服务（不用 SDK）

`server-direct/` 用 HTTP 直接调用控制面与 ACP 数据面，路由、请求头、SSE 事件格式与
`server/api.ts` 相同，页面不用改，两种接入方式都支持。云 API 的 TC3 签名由腾讯云官方
通用客户端 `tencentcloud-sdk-nodejs-common` 完成，SSE 由 `eventsource-parser` 解析。
两种接入方式只在控制面的传输（`ControlPlaneTransport`）上不同，数据面与其余代码共用。
协议细节（请求头、报文、错误对照）见 [ACP 接入文档](../../acp/README.md)。

| 文件 | 内容 |
|---|---|
| `server-direct/api.ts` | 路由与接口 |
| `server-direct/control-plane.ts` | 页面用到的 7 个控制面操作（与接入方式无关） |
| `server-direct/capi.ts` | 云 API 传输 |
| `server-direct/openapi.ts` | OpenAPI 传输：Action 映射成 REST 请求，出参键名转回 PascalCase |
| `server-direct/token.ts` | 数据面 token 的缓存与提前刷新 |
| `server-direct/acp.ts` | ACP 连接：GET 长连接、POST、DELETE、断线重连 |
| `server-direct/session.ts` | 连接复用、按顺序执行每一轮、取消、提问作答 |
| `server-direct/question.ts` | `_codebuddy.ai/question` 的解析与应答 |
| `server-direct/artifact.ts` | `_codebuddy.ai/artifact` 产物通知的解析 |

| 页面操作 | 云 API Action | OpenAPI 请求 |
|---|---|---|
| Agent 下拉框 | `DescribeAgentList` | `GET /agents?pageSize=100` |
| 左侧会话列表 | `DescribeAgentSessionList`（`AgentId` 过滤） | `GET /sessions?AgentId=…&pageSize=100` |
| 新对话 | `CreateAgentSession`，再 `DescribeAgentSession` 取创建时间 | `POST /agents/{AgentId}/sessions`，再 `GET /agents/{AgentId}/sessions/{SessionId}` |
| 切换会话加载历史 | `DescribeMessageEventList`，`Offset=0, Limit=100`（Offset 从最新一条往前数，这一页就是最近的消息） | `GET /message-events?agentId=…&sessionId=…&pageSize=100` |
| 产物下载 | `DescribeSessionArtifactDownloadUrl` | `POST /artifacts/{ArtifactId}/download-url` |
| 会话产物列表（历史恢复与轮末补挂） | `DescribeSessionArtifactList` | `GET /sessions/{SessionId}/artifacts` |
| 发送消息前建立连接 | `DescribeAgentSession` 取 `EndpointSet`，`DescribeUserAccessToken` 换取 token | `GET /agents/{AgentId}/sessions/{SessionId}`，`POST /user-access-token` |

OpenAPI 的路径前缀是 `{服务地址}/v2/enterprises/{企业 ID}/managedagent`。SaaS 的服务地址是
`https://www.workbuddy.cn`；专享 / 私有化环境必须换成该租户自己的服务域名，`ck_` 只在其签发环境
内有效，跨环境调用会被网关直接拒绝。
会话详情的路径需要 AgentId，直连服务还不知道某个会话属于哪个 Agent 时，先用
`GET /sessions?SessionId=…&pageSize=1` 查出来。

ACP 一轮对话的顺序：GET `{EndpointSet[].Url}/v1/agents/acp` 建立 SSE 长连接（请求头
`Authorization: Bearer <token>`、`X-Agent-Session-Id`），POST `initialize`、
`session/load`、`session/prompt`；`session/update` 通知转成页面事件，
`_codebuddy.ai/question` 请求推给页面作答，`_codebuddy.ai/artifact` 产物通知挂成本轮
消息的产物卡片；「停止」发 `session/cancel` 通知。连接在多轮之间复用，浏览器中途断开
时关闭连接，下一轮重新建立。

设置 `DIRECT_DEBUG=1` 可以看到建立连接、重连、忽略的通知等调试日志（不含对话内容）：

```bash
DIRECT_DEBUG=1 npm run dev:direct
```

## 排障

| 现象 | 原因 |
|---|---|
| 连接时报签名验证失败 | SecretId / SecretKey 不对 |
| 连接时报 invalid_format（401） | OpenAPI 方式的 API key 格式不对（应为 `ck_` 或 `pt_` 前缀） |
| 回复下方出现红字 | 本轮被拒（如额度用尽、企业未激活），红字是服务端给的原因，报障时带上 `requestId` |
| 打开别人创建或其他渠道产生的会话，发送后报 403 / 建连超时 | 当前账号对该会话没有对话权限，新建一个会话即可 |

想看 SDK 内部日志，在 `server/api.ts` 创建客户端时加上
`logger: { level: 'debug' }`。
