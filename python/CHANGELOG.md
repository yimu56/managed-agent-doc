# 更新日志

managed-agent-sdk（Python）的所有重要更新都会记录在这里。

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

- 删除 `OpenApiOpts` 的 `auth_scheme` 字段。鉴权方式只按 `api_key` 前缀判断：`pt_` 前缀走
  `Authorization: Bearer` 头，其余走 `X-Api-Key` 头
- 删除 `ClientOpts` 的 `language` 字段与 `Language` 类型，腾讯云 API 错误信息固定为中文
- 删除 `ClientOpts` 的 `proxy` 字段。腾讯云 API 请求需要代理时设置环境变量 `HTTPS_PROXY`
- 包根不再导出 `OneIdCredentialProvider` 与 `ChatCredentialProvider`，数据面凭证由 SDK
  内部管理
- `capi` 与 `openapi` 同时传入时构造抛出 `ValidationError`
- `client.region` 类型改为 `str | None`，OpenAPI 后端为 `None`
- 腾讯云 API 后端的配置收进 `ClientOpts.capi`（`CapiOpts`）：原顶层的 `credentials`、
  `region`、`endpoint`、`api_version` 四个字段移入其中；省略 `capi` 等价于传
  `CapiOpts()`，只用环境变量与默认值

### ✨ 新增

- `version.update()` 新增 `console_connectors` 入参（`list[ConsoleConnectorRef]`），
  按 `Name` 选中管理台登记的连接器，服务端物化进 manifest 的 `mcp_servers`。三态语义与
  `connector_ids` 一致，与 `connector_ids` 分立、各自独立判定。该字段仅在
  OpenAPI 后端可用，云 API 后端上使用时本地抛出 `ValidationError`
- `OpenApiOpts` 新增 `endpoint` 字段，可传入覆盖 OpenAPI 服务地址（含协议、不含
  路径的 http(s) 根地址）；省略时沿用 SDK 内置默认值，非法值在构造时抛出
  `ValidationError`
- `PromptOpts` 新增 `mcp_key` 字段：连接器的动态 API Key，随本轮请求放进
  `session/prompt` 的 `params._meta["X-MCP-Key"]` 发给服务端，只对本轮生效
- `ExpertItem` 新增 `ExpertType` 字段与 `ExpertType` 类型（`AGENT` / `TEAM`）。
  专家团（`TEAM`）暂不能绑定到 Agent，配置 `experts()` 前按该字段过滤
- 包根导出 `CapiOpts`、`ConsoleConnectorRef`、`AgentWriteResult`、`VersionWriteResult`、
  `SessionMigrateResult` 类型

### 🐛 修复

- 服务端未下发 usage 时，`session.prompt()` 返回值的 `usage` 为 `None`，与文档和 Node
  版一致
- 创建 Agent / 版本 / 会话、绑定外部 Agent 时，服务端返回的资源 ID 为空会就地抛出
  `ServerError`（带 `request_id`），不再用空 ID 构造对象、到下一次请求才报出无关错误

## [0.0.4] - 2026-10-19

### ✨ 新增

- 新增 `agent.info()`（请求 `DescribeAgent`）与 `version.info()`（请求 `DescribeAgentVersion`），
  返回最新数据
- 新增 WorkBuddy OpenAPI 控制面后端，通过 `ClientOpts(openapi=OpenApiOpts(...))` 选择。
  Agent、Version、Session 与目录方法保持一致，出参统一为 PascalCase
- `OpenApiOpts` 需要 `enterprise_id` 与 `api_key`，显式传入或读
  `WORKBUDDY_ENTERPRISE_ID` / `WORKBUDDY_API_KEY`；缺企业 ID 时构造抛出 `ValidationError`，
  缺 API key 时抛出 `AuthError`。服务地址固定在 SDK 内，不对外暴露配置
- OpenAPI 鉴权支持两种凭证，按 `api_key` 前缀自动选择：`ck_` 前缀的开放平台 key 走
  `X-Api-Key` 头；`pt_` 前缀的幻影令牌走 `Authorization: Bearer` 头。可用
  `OpenApiOpts(auth_scheme=...)` 显式指定，覆盖前缀推断
- `ClientOpts.transport` 同时适用于 OpenAPI 与 ACP；OpenAPI 的 HTTP 连接池通过
  `aclose()` 释放，新建 Agent 默认不下发到 WorkBuddy 客户端

### 🐛 修复

- `session.connect()` 每次建连都请求 `DescribeAgentSession` 获取当前接入点，服务端更换接入点后
  重新建连不再使用旧地址

## [0.0.3] - 2026-10-09

### 🔒 安全

- 不再泄漏 SecretId 与请求签名 —— 官方 SDK 会在 `DEBUG` 级别把完整
  `Authorization` 头打进日志，现已将其 logger（`tencentcloud_sdk_common`）
  钉在 `WARNING`。确需查看原始请求时，显式对该 logger 设 `DEBUG` 即可

### ⚠️ 不兼容变更

- 日志配置合并为 `LoggerOpts(enable, level, sink, file)`，删除
  `ClientOpts` 上原有的 `log_level` 字段，`logger` 的类型由 `Logger` 改为 `LoggerOpts`。原写法
  `ClientOpts(logger=..., log_level="debug")` 改为
  `ClientOpts(logger=LoggerOpts(level="debug"))`
- 控制台日志**默认开启**（`warn` 级别），原先默认静默。用
  `LoggerOpts(enable=False)` 关闭；关闭后即使宿主配置了 root logger 也不输出

### ✨ 新增

- `prompt()` 返回值新增 `refusal`，携带服务端给出的结构化拒绝原因；
  同时导出 `RefusalReason` 类型
- `prompt()` 返回值新增 `trace_id`（本轮 W3C trace id）与 `usage`（本轮
  token 消耗）；入参新增 `trace_id`，不传时自动生成，每轮通过
  `traceparent` 请求头传给服务端。导出 `UsageInfo` 类型
- 文件日志：配置 `LoggerOpts(file=LogFileOpts())` 后写入
  `.wma-log/sdk-debug.log`，与控制台分别设置级别；凭据自动脱敏，按大小
  轮转、按天清理
- 接入伽利略上报：记录对话轮次的开始、结束、失败等事件，默认开启，可用
  `TelemetryOpts(enabled=False)` 关闭。`aclose()` 会等待上报发送完成

### 🐛 修复

- 收到 401 时作废 token 缓存，不再反复用同一张已失效的票重试
- `invalidate()` 补上世代守卫：换票在途时作废，其结果不再写回缓存

### ✨ 优化

- 补齐运行期日志：ACP 数据面（建连、重连、心跳、SSE）与 OneID 换票层
  此前均无日志
- 数据面日志改走 `ClientOpts.logger`，`log_level` 对其生效；传了 `logger`
  未指定级别时按 `"warn"` 兜底
- 控制面日志带上 TraceId，贯穿请求 / 响应 / 错误三条日志，并写入
  `X-TC-TraceId` 请求头
- 日志降噪：连接 ID 截断显示，不再逐次记录 token 缓存命中
- 更正 `aclose()` 的文档说明 —— 它当前是空实现，不调用不会漏资源

## [0.0.2] - 2026-09-22

### ✨ 优化

- 优化部分功能

## [0.0.1] - 2026-09-22

### 🎉 新功能

- 首个版本：Managed Agent 控制面（Agent / Version / Session / ExternalAgent）与 ACP 数据面
- 目录资源查询与配置：连接器（`client.connectors`）、技能（`client.skills`）、专家（`client.experts`）；
  连接器绑定用 `connector_ids` 声明最终集合，服务端按它全量覆盖
- ACP 建连遇到 401 / 403 立即失败并抛 `AcpAuthError`，不进重连循环；异常带服务端
  响应原文与 `request_id`，可直接交给服务端排查
