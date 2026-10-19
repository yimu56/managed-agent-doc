# Managed Agent SDK

腾讯云 WorkBuddy 企业版 Managed Agent 的 SDK，提供 Node.js 与 Python 两种语言实现。

控制面支持两种后端：腾讯云 API（TC3 签名）与 WorkBuddy OpenAPI（REST，API key 鉴权），数据面走 ACP 协议，两段凭证由 SDK 内部缝合。

| 语言 | 包名 | 安装 | 文档 |
|---|---|---|---|
| Node.js | `@tencent-ai/managed-agent-sdk` | `npm i @tencent-ai/managed-agent-sdk` | [Node.js SDK](./node/README.md) |
| Python | `managed-agent-sdk` | `pip install managed-agent-sdk` | [Python SDK](./python/README.md) |

两个包功能对齐，版本号各自独立演进。

想直接看能跑的代码：[**入门示例**](./example/README.md) —— 一条完整链路
（探索资源 → 建 Agent → 管版本 → 对话 → 清理），两种语言同构，约 30 个 API 调用点。

## 运行环境

| 语言 | 版本 |
|---|---|
| Node.js | 20.19+ |
| Python | 3.10 ~ 3.14 |

Node 侧控制面依赖 `tencentcloud-sdk-nodejs-common`，产物是 Node-only，不支持浏览器。

## 凭证

控制面两种后端各自的凭证，两种语言都从环境变量读取，也可以在构造客户端时显式传入。

**云 API（默认）**：

```bash
export TENCENTCLOUD_SECRET_ID=你的SecretId
export TENCENTCLOUD_SECRET_KEY=你的SecretKey
```

只支持长期密钥，不支持 STS 临时密钥 —— 调用方是服务端应用与 CI，且续期逻辑不由 SDK 承担。

**WorkBuddy OpenAPI**（在构造参数里传入 `openapi` 配置即选择该后端，无需云 API 密钥）：

```bash
export WORKBUDDY_ENTERPRISE_ID=你的企业ID
export WORKBUDDY_API_KEY=你的APIKey
```

API key 支持两种：`ck_` 前缀的开放平台 key（`X-Api-Key` 头）与 `pt_` 前缀的幻影令牌
（`Authorization: Bearer` 头），SDK 按前缀自动选择鉴权方式。

数据面（ACP）的凭证由 SDK 用控制面凭证自动换取并缓存，无需单独配置。

SDK 库本身不读 `.env` 文件，只读进程环境变量。库在 import 时静默改写环境是副作用，会与宿主应用的配置加载顺序冲突，需要的话在你自己的应用入口加载。

## 能力范围

SDK 覆盖 Agent 生命周期与对话：

| 域 | 覆盖 |
|---|---|
| Agent 增删改查 / 流量分发 | 是 |
| 版本管理（配置快照与切流） | 是 |
| 会话与 ACP 对话 | 是 |
| A2A Inbound（对外提供能力） | 是 |
| A2A Outbound（调用外部 Agent） | 是 |
| 连接器 / 技能 / 专家的**查询与配置** | 是 |

最后一项只覆盖「查列表 → 配到 Agent 上」这条链路，**不含创建与编辑**。三类资源的配置入口不统一，容易配错：

| 资源 | 查询 | 配置入口 | 最终落点 |
|---|---|---|---|
| 连接器（MCP） | `client.connectors.list()` | `connectorIds` / `connector_ids`（Action 入参） | 服务端物化成 manifest 的 `mcp_servers` |
| 技能 | `client.skills.list()` | `ManifestBuilder.skills()` | manifest 的 `skills` |
| 专家 | `client.experts.list()` | `ManifestBuilder.experts()` | manifest 的 `experts` |

连接器只把 ID 交给服务端，由它查网关地址后物化，**调用方自己往 manifest 里写 `mcp_servers` 会与之重复**。该入参是最终要绑的完整集合，服务端按它做全量覆盖 —— 解绑直接从列表里去掉即可，传空数组解绑全部。

以下域不在 SDK 范围内，请用控制台或直接调云 API：Skill / Expert / Connector 的**创建与编辑**、ScheduledTask 定时任务、ChannelBinding、Monitor 监控、Entitlement 权益。

这些 Action 需要自行用腾讯云官方 SDK 调用，本 SDK 不提供透传入口，底层的云 API 客户端不对外导出。

⚠️ 服务端**不校验** manifest 里 skill / expert ID 的存在性 —— 填了不存在的 ID 依然创建成功，但该能力在运行期静默缺失。ID 建议直接取自 `skills.list()` / `experts.list()` 的返回，不要手写。

## 三个必须先知道的约定

**出参与云 API 完全一致（PascalCase）。** 出参原样透传服务端字段，不做 camelCase 转换、不做枚举翻译、不做零值过滤，这样能拿云 API 文档和抓包直接对照排查。入参则是各语言的惯用风格（Node 用 camelCase，Python 用 snake_case）。

**不做控制面自动重试。** 请求失败直接抛异常。`Create*` 类接口非幂等且服务端不提供 `ClientToken`，重试 `CreateAgentSession` 会重复拉起沙箱并产生真实费用。异常上的 `retryable` 仅作信息提示，SDK 自身不据此行动。唯一例外是 ACP 断线重连（`Last-Event-ID` 断点续传，不重放 prompt），那是连接层状态恢复。

**会话即沙箱，且不会自动回收。** 创建会话每次都拉起一个真实沙箱，占用计算与磁盘资源。注意 `disconnect()` / `close()` **只断开 ACP 连接，不释放沙箱** —— 服务端既没有销毁会话的接口，也没有空闲超时回收（`IDLE` 只是「上一轮对话结束」的轮次状态，沙箱照常运行）。所以要复用会话，别在循环里反复新建；需要清理时目前只能走控制台。

## 变更记录

| 语言 | 变更记录 |
|---|---|
| Node.js | [CHANGELOG](./node/CHANGELOG.md) |
| Python | [CHANGELOG](./python/CHANGELOG.md) |
