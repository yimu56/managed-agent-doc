# 更新日志

@tencent-ai/managed-agent-sdk（Node）的所有重要更新都会记录在这里。

遵循 [语义化版本](https://semver.org/spec/v2.0.0.html)。

## [未发布]

### 🎉 新功能

- 首个版本：Managed Agent 控制面（Agent / Version / Session / ExternalAgent）与 ACP 数据面
- 目录资源查询与配置：连接器（`client.connectors`）、技能（`client.skills`）、专家（`client.experts`），
  含 `stripGatewayMcpServers()` / `boundConnectorSlugs()` 两个 manifest 辅助函数
