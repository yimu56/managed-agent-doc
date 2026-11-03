# 更新日志

@tencent-ai/managed-agent-sdk（Node）的所有重要更新都会记录在这里。

遵循 [语义化版本](https://semver.org/spec/v2.0.0.html)。

## [0.0.6] - 2026-11-03

### ✨ 新增

- 遥测错误上报携带原始错误信息：`cloud_task_turn_complete`、`cloud_task_acp_post`、
  `cloud_task_acp_sse_connect` 事件在失败 / 超时时新增 `error_message` 字段
  （异常原文或服务端拒绝原因，与控制台事件表口径一致；按安全约定只进伽利略事件，
  不进任何 OTLP span 属性）
- `cloud_task_turn_complete` 新增 `error_source` 字段：产生错误的服务端组件
  （如 `lamp_agent_pool`），随拒绝原因下发
- `RefusalReason` 新增 `code` 字段：服务端业务错误码（取自拒绝原因的 `data.code`，
  如 `500106`、`14016`）。报障定位用 `code`，分支处理仍用 `category`

### 🐛 修复

- 遥测 `error_code` 上报失败时捕获到的原始错误（SDK 错误类名或服务端业务错误码），
  不再做白名单归一。服务端失败可结合 `error_code`（优先业务码，如 `500106`，
  缺省回退分类如 `rate_limit`）、`error_message` 与 `http_status_code` 区分
  客户端与服务端问题

## [0.0.5] - 2026-10-24

### ⚠️ 不兼容变更

- 删除 `OpenApiOpts` 的 `authScheme` 字段。鉴权方式只按 `apiKey` 前缀判断：`pt_` 前缀走
  `Authorization: Bearer` 头，其余走 `X-Api-Key` 头
- 删除 `ClientOpts` 的 `language` 字段，腾讯云 API 错误信息固定为中文
- 删除 `ClientOpts` 的 `proxy` 字段。腾讯云 API 请求需要代理时设置环境变量 `http_proxy`
- 不再导出 `OneIdCredentialProvider` 与 `ChatCredentialProvider`，数据面凭证由 SDK 内部管理
- `capi` 与 `openapi` 同时传入时构造抛出 `ValidationError`
- `client.region` 类型改为 `string | undefined`，OpenAPI 后端为 `undefined`
- 腾讯云 API 后端的配置收进 `ClientOpts.capi`（`CapiOpts`）：原顶层的 `credentials`、
  `region`、`endpoint`、`apiVersion` 四个字段移入其中；省略 `capi` 等价于传 `{}`，
  只用环境变量与默认值

### ✨ 新增

- `version.update()` 新增 `consoleConnectors` 入参（`ConsoleConnectorRef[]`），
  按 `Name` 选中管理台登记的连接器，服务端物化进 manifest 的 `mcp_servers`。三态语义与
  `connectorIds` 一致，与 `connectorIds` 分立、各自独立判定。该字段仅在
  OpenAPI 后端可用，云 API 后端上使用时本地抛出 `ValidationError`
- `OpenApiOpts` 新增 `endpoint` 字段，可传入覆盖 OpenAPI 服务地址（含协议、不含
  路径的 http(s) 根地址）；省略时沿用 SDK 内置默认值，非法值在构造时抛出
  `ValidationError`
- `session.prompt()` 新增 `mcpKey` 入参：连接器的动态 API Key，随本轮请求放进
  `session/prompt` 的 `params._meta["X-MCP-Key"]` 发给服务端，只对本轮生效
- `ExpertItem` 新增 `ExpertType` 字段与 `ExpertType` 类型（`AGENT` / `TEAM`）。
  专家团（`TEAM`）暂不能绑定到 Agent，配置 `experts()` 前按该字段过滤
- 导出 `CapiOpts`、`ConsoleConnectorRef`、`AgentWriteResult`、`VersionWriteResult`、
  `SessionMigrateResult` 类型

### 🐛 修复

- `agents.create()` 的 `agentName` 为空时本地抛出 `ValidationError`，不再发出必然失败的请求
- 创建 Agent / 版本 / 会话、绑定外部 Agent 时，服务端返回的资源 ID 为空会就地抛出
  `ServerError`（带 `requestId`），不再用空 ID 构造对象、到下一次请求才报出无关错误

## [0.0.4] - 2026-10-19

### ✨ 新增

- 新增 `agent.info()`（请求 `DescribeAgent`）与 `version.info()`（请求 `DescribeAgentVersion`），
  返回最新数据
- 新增 WorkBuddy OpenAPI 控制面后端，通过 `new ManagedAgentClient({ openapi: ... })` 选择。
  Agent、Version、Session 与目录方法保持一致，出参统一为 PascalCase
- `OpenApiOpts` 需要 `enterpriseId` 与 `apiKey`，显式传入或读
  `WORKBUDDY_ENTERPRISE_ID` / `WORKBUDDY_API_KEY`；缺企业 ID 时构造抛出 `ValidationError`，
  缺 API key 时抛出 `AuthError`。服务地址固定在 SDK 内，不对外暴露配置
- OpenAPI 鉴权支持两种凭证，按 `apiKey` 前缀自动选择：`ck_` 前缀的开放平台 key 走
  `X-Api-Key` 头；`pt_` 前缀的幻影令牌走 `Authorization: Bearer` 头。可用
  `OpenApiOpts` 的 `authScheme` 显式指定，覆盖前缀推断

### 🐛 修复

- `session.connect()` 每次建连都请求 `DescribeAgentSession` 获取当前接入点，服务端更换接入点后
  重新建连不再使用旧地址

## [0.0.3] - 2026-10-09

### ⚠️ 不兼容变更

- 日志配置合并为一个对象 `logger: { enable, level, sink, file }`，删除
  `ClientOpts` 上原有的 `logLevel` 字段，`logger` 的类型由 `Logger` 改为配置对象。原写法
  `{ logger: console, logLevel: 'debug' }` 改为
  `{ logger: { level: 'debug' } }`
- 控制台日志**默认开启**（`warn` 级别），原先默认静默。用
  `logger: { enable: false }` 关闭

### ✨ 新增

- `prompt()` 返回值新增 `refusal`，携带服务端给出的结构化拒绝原因；
  同时导出 `RefusalReason` 类型
- `prompt()` 返回值新增 `traceId`（本轮 W3C trace id）与 `usage`（本轮
  token 消耗）；入参新增 `traceId`，不传时自动生成，每轮通过 `traceparent`
  请求头传给服务端。导出 `UsageInfo` 类型与 `readUsageUpdate()`
- 文件日志：配置 `logger.file` 后写入 `.wma-log/sdk-debug.log`，与控制台
  分别设置级别；凭据自动脱敏，按大小轮转、按天清理
- 接入伽利略上报：记录对话轮次的开始、结束、失败等事件，默认开启，可用
  `telemetry: { enabled: false }` 关闭。`client.close()` 会等待上报发送完成

### 🐛 修复

- 收到 401 时作废 token 缓存，不再反复用同一张已失效的票重试
- `AuthError` 的 `err.name` 改为 `'AuthError'`，与类名一致（原为
  `'AuthenticationError'`）。按类别分支请用 `err.type`，其值未变

### ✨ 优化

- 补齐运行期日志：ACP 数据面（建连、重连、心跳、SSE）与 OneID 换票层
  此前均无日志
- `logLevel` 对数据面生效；传了 `logger` 未指定级别时按 `warn` 兜底
- 控制面日志带上 TraceId，贯穿请求 / 响应 / 错误三条日志，并写入
  `X-TC-TraceId` 请求头
- 日志降噪：连接 ID 截断显示，不再逐次记录 token 缓存命中

### 📖 文档

- 快速开始简化为 3 步，去掉多余的 `versions.create()`
- 新增「回复文本怎么拿」「版本要不要自己建」两节

## [0.0.2] - 2026-09-22

### ✨ 优化

- 优化部分功能

## [0.0.1] - 2026-09-22

### 🎉 新功能

- 首个版本：Managed Agent 控制面（Agent / Version / Session / ExternalAgent）与 ACP 数据面
- 目录资源查询与配置：连接器（`client.connectors`）、技能（`client.skills`）、专家（`client.experts`）；
  连接器绑定用 `connectorIds` 声明最终集合，服务端按它全量覆盖
- `SDK_VERSION`：运行时读取 SDK 版本号，与 Python 侧 `__version__` 对应
- ACP 建连遇到 401 / 403 立即失败并抛 `AcpAuthError`，不进重连循环；异常带服务端
  响应原文与 `requestId`，可直接交给服务端排查
