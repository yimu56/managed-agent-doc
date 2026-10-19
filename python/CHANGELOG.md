# 更新日志

managed-agent-sdk（Python）的所有重要更新都会记录在这里。

遵循 [语义化版本](https://semver.org/spec/v2.0.0.html)。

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
