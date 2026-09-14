# Managed Agent SDK

腾讯云 WorkBuddy 企业版 Managed Agent 的 SDK，提供 Node.js 与 Python 两种语言实现。

控制面走腾讯云 API（TC3 签名），数据面走 ACP 协议，两段凭证由 SDK 内部缝合。

| 语言 | 包名 | 安装 | 文档 |
|---|---|---|---|
| Node.js | `@tencent-ai/managed-agent-sdk` | `npm i @tencent-ai/managed-agent-sdk` | [Node.js SDK](./node/README.md) |
| Python | `managed-agent-sdk` | `pip install managed-agent-sdk` | [Python SDK](./python/README.md) |

两个包功能对齐，版本号各自独立演进。

## 运行环境

| 语言 | 版本 |
|---|---|
| Node.js | 18+ |
| Python | 3.10 ~ 3.14 |

Node 侧控制面依赖 `tencentcloud-sdk-nodejs-common`，产物是 Node-only，不支持浏览器。

## 凭证

两种语言都从环境变量读取，也可以在构造客户端时显式传入：

```bash
export TENCENTCLOUD_SECRET_ID=你的SecretId
export TENCENTCLOUD_SECRET_KEY=你的SecretKey
```

只支持长期密钥，不支持 STS 临时密钥 —— 调用方是服务端应用与 CI，且续期逻辑不由 SDK 承担。

数据面（ACP）的凭证由 SDK 用这套密钥自动换取并缓存，无需单独配置。

SDK 库本身不读 `.env` 文件，只读进程环境变量。库在 import 时静默改写环境是副作用，会与宿主应用的配置加载顺序冲突，需要的话在你自己的应用入口加载。

## 能力范围

SDK 覆盖 Agent 生命周期与对话：

| 域 | 覆盖 |
|---|---|
| Agent 增删改查 / 流量分发 | 是 |
| 版本管理（default / test / prod） | 是 |
| 会话与 ACP 对话 | 是 |
| A2A Inbound（对外提供能力） | 是 |
| A2A Outbound（调用外部 Agent） | 是 |

Skill 管理、Expert 管理、ScheduledTask 定时任务、ChannelBinding、Monitor 监控、Entitlement 权益这几个域不在 SDK 范围内，请用控制台或直接调云 API。Manifest 里可以引用已有的 skill 与 expert（填 ID），但创建与管理它们需走控制台。

调用未封装的 Action 时用逃生舱 `client.capi.call(...)`，用法见各语言文档。

## 三个必须先知道的约定

**出参与云 API 完全一致（PascalCase）。** 出参原样透传服务端字段，不做 camelCase 转换、不做枚举翻译、不做零值过滤，这样能拿云 API 文档和抓包直接对照排查。入参则是各语言的惯用风格（Node 用 camelCase，Python 用 snake_case）。

**不做控制面自动重试。** 请求失败直接抛异常。`Create*` 类接口非幂等且服务端不提供 `ClientToken`，重试 `CreateAgentSession` 会重复拉起沙箱并产生真实费用。异常上的 `retryable` 仅作信息提示，SDK 自身不据此行动。唯一例外是 ACP 断线重连（`Last-Event-ID` 断点续传，不重放 prompt），那是连接层状态恢复。

**会话即沙箱，会计费。** 创建会话每次都拉起一个真实沙箱，按时长计费，用完记得断开连接。

## 预发布版本

每日构建的预发布版本在两个包管理器里默认都装不到，需要显式指定：

| 包 | 版本号形态 | 安装 |
|---|---|---|
| npm | `0.1.0-next.<hash7>.<YYYYMMDDHHMM>` | `npm i @tencent-ai/managed-agent-sdk@next` |
| PyPI | `0.1.0.dev<YYYYMMDDHHMM>` | `pip install --pre managed-agent-sdk` |

npm 侧版本号带 commit 前缀便于定位提交，PyPI 侧不带，因为 PEP 440 的 local version（`+hash`）禁止上传。

预发布版本不保证接口稳定，生产环境请使用正式版本。

## 变更记录

| 语言 | 变更记录 |
|---|---|
| Node.js | [CHANGELOG](./node/CHANGELOG.md) |
| Python | [CHANGELOG](./python/CHANGELOG.md) |
