# 更新日志

managed-agent-sdk（Python）的所有重要更新都会记录在这里。

遵循 [语义化版本](https://semver.org/spec/v2.0.0.html)。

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
