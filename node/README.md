# @tencent-ai/managed-agent-sdk

腾讯云 **WorkBuddy 企业版 Managed Agent** 的 Node.js SDK。

控制面支持腾讯云 API（TC3 签名）与 WorkBuddy OpenAPI（API key 鉴权）两种后端，数据面走 ACP 协议，数据面凭证由 SDK 自动获取。

```bash
npm i @tencent-ai/managed-agent-sdk
```

> **Node.js 20.19+**。控制面依赖 `tencentcloud-sdk-nodejs-common`（Node-only），不支持浏览器。
> 数据面依赖 ESM-only 的 `@agentclientprotocol/sdk`，它是普通依赖，随本包自动安装。

想先看能跑的完整代码：[**入门示例**](../example/README.md)（`example/node/main.mjs`）。

---

## 目录

- [1. 快速开始](#1-快速开始)
- [2. 通用约定](#2-通用约定)
- [3. ManagedAgentClient](#3-managedagentclient)
- [4. Agent 管理](#4-agent-管理)
- [5. 版本管理](#5-版本管理)
- [6. 会话管理](#6-会话管理)
- [7. 对话（数据面）](#7-对话数据面)
- [8. A2A Inbound](#8-a2a-inbound)
- [9. A2A Outbound](#9-a2a-outbound)
- [10. 目录资源查询（连接器 / 技能 / 专家）](#10-目录资源查询连接器--技能--专家)
- [11. ManifestBuilder](#11-manifestbuilder)
- [12. 错误处理](#12-错误处理)
- [13. 类型索引](#13-类型索引)

---

## 1. 快速开始

### 凭证

#### 腾讯云 API（默认）

SecretId / SecretKey 在 [腾讯云访问管理控制台的 API 密钥管理](https://console.cloud.tencent.com/cam/capi) 获取。

从环境变量读取，或在构造时显式传入：

```bash
export TENCENTCLOUD_SECRET_ID=你的SecretId
export TENCENTCLOUD_SECRET_KEY=你的SecretKey
```

```ts
// 显式传入优先于环境变量
const client = new ManagedAgentClient({
    capi: { credentials: { secretId: '...', secretKey: '...' } },
});
```

只支持长期密钥，**不支持 STS 临时密钥** —— 调用方是服务端应用与 CI，且续期逻辑不由 SDK 承担。

#### WorkBuddy OpenAPI

API key 有两种，按需选择其一：

- 开放平台 API key：在 [WorkBuddy 管理后台的开放平台应用列表](https://workbuddy.cn/admin/integration/oauth/list) 获取
- 企业个人 API key：在 [WorkBuddy 个人中心的 API key 页面](https://www.workbuddy.cn/profile/keys) 获取

设置企业 ID 与 API key：

```bash
export WORKBUDDY_ENTERPRISE_ID=你的企业ID
export WORKBUDDY_API_KEY=你的APIKey
```

传入 `openapi` 配置即选择 OpenAPI 后端，省略的字段从上述环境变量读取：

```ts
// 从环境变量读取企业 ID 与 API key
const client = new ManagedAgentClient({ openapi: {} });
```

```ts
// 显式传入优先于环境变量
const client = new ManagedAgentClient({
    openapi: { enterpriseId: '...', apiKey: 'ck_...' },
});
```

服务地址、鉴权方式等字段见 [§3 `OpenApiOpts`](#openapiopts)。

数据面（ACP）的凭证由 SDK 用控制面凭证自动换取并缓存，无需单独配置，见 [§7 数据面凭证](#数据面凭证)。

### 第一个 Agent

```ts
import { ManagedAgentClient, ManifestBuilder } from '@tencent-ai/managed-agent-sdk';

// 腾讯云 API：读 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY
const client = new ManagedAgentClient();
// WorkBuddy OpenAPI：读 WORKBUDDY_ENTERPRISE_ID / WORKBUDDY_API_KEY
// const client = new ManagedAgentClient({ openapi: {} });

// 1. 选一个可用模型。控制面不校验 model，填错要到对话时才报错，见 §4.0
const { items: models } = await client.models.list();
const model = models.find((m) => m.Status === 'ENABLED')?.ModelId;
if (!model) {
    throw new Error('没有可用模型');
}

// 2. 创建 Agent。服务端自动生成 default 版本，model 与 manifest 写在这个版本上
const agent = await client.agents.create({
    agentName: '日志分析助手',
    model,
    manifest: new ManifestBuilder().systemPrompt('你是日志分析专家，回答简洁。').build(),
});

// 3. 创建会话。不传 versionId 时按 Agent 的 routing 分流，新 Agent 只有 default 版本；
//    每个会话拉起一个真实沙箱
const session = await agent.sessions.create();

// 4. 对话。回复文本从 onChunk 读取，返回值只带 stopReason 等结束信息
const res = await session.prompt('分析这段日志：ERROR connection refused', {
    onChunk: (n) => {
        const u = n.update;
        if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
            process.stdout.write(u.content.text);
        }
    },
});
console.log('\nstopReason:', res.stopReason); // 不是 end_turn 时查看 res.refusal

// 5. 断开连接；删除 Agent 时版本与会话一并删除
await session.disconnect();
await agent.delete();
await client.close();
```

要用另一个模型或另一份配置时，新建版本并显式传入 `model`（新版本不继承 `default` 版本的模型），
再用这个版本建会话：

```ts
const version = await agent.versions.create({ model, manifest });
const session = await agent.sessions.create({ versionId: version.versionId });
```

---

## 2. 通用约定

### 入参 camelCase，出参分两类

入参用 camelCase（`agentName` / `versionId`）。**控制面**出参沿用云 API 的字段名，是 PascalCase：

```ts
const info = await agent.info();
info.AgentId;   // ✅
info.agentId;   // ❌ 不存在
```

**数据面（ACP）**出参是 camelCase —— `PromptResponse.stopReason`、`SessionNotification` 的
`{ sessionId, update }`，这是 ACP 协议的字段名。

控制面出参与云 API 文档的字段一致，可以直接对照排查。

### 时间格式

所有时间字段都是 RFC3339 字符串。**无值时字段缺省**，判空用 `if (!t)` 即可。

### 分页

列表方法统一用 `offset` / `limit`，返回 `Page<T>`：

```ts
interface Page<T> {
    totalCount: number;   // 满足条件的总数
    items: T[];           // 当页数据
}
```

`limit` 默认 20，**全部列表方法统一上限 100**（导出常量 `MAX_PAGE_LIMIT`）。
超限抛 `ValidationError`，不发请求。

⚠️ **`offset` 必须是 `limit` 的整数倍**，否则抛
`ValidationError`：

```ts
await client.agents.list({ offset: 30, limit: 20 }); // 抛 ValidationError
await client.agents.list({ offset: 40, limit: 20 }); // 正常
```

省略 `limit` 时按默认的 20 校验。按固定的 `limit` 逐页翻页即可满足该要求。

### 逐请求选项

**控制面**方法的入参类型（`CreateAgentOpts` / `UpdateAgentOpts` / `PageOpts` 等）都继承 `RequestOpts`，
最后一个位置参数也可直接传一个 `RequestOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `timeout` | `number` | 覆盖本次超时（毫秒） |
| `signal` | `AbortSignal` | 外部取消 |
| `headers` | `Record<string, string>` | 追加请求头（如 `traceparent`），不覆盖签名头 |

> 例外：**数据面**的 `connect(ConnectOpts)` 与 `prompt(..., PromptOpts)` **不继承** `RequestOpts` ——
> ACP 是长连接，有各自的入参（见 §7）。

### 不做自动重试

请求失败**直接抛异常**。创建类接口重复调用会重复创建资源，例如重试 `agent.sessions.create()` 会重复拉起沙箱并**产生实际费用**（沙箱计费仅在云 API 链路，即腾讯云 API 后端）。

异常上的 `retryable` 仅作信息提示。

例外是 **ACP 断线自动重连**（从断开处继续接收，**不重新发送 prompt**）。

### 会话即沙箱，且不会自动回收

`sessions.create()` 每次调用都拉起一个**真实沙箱**，占用计算与磁盘资源。

⚠️ **`disconnect()` 只断 ACP 连接，不释放沙箱** —— 会话仍在服务端存活。而且：

- **没有**销毁或归档会话的接口，会话只能创建、查询、迁移
- **没有**空闲超时自动回收 —— `IDLE` 只表示「上一轮对话结束」，沙箱照常运行
- `ARCHIVED` 状态**无法主动进入**，只在会话异常时由服务端设置

所以循环建会话会持续堆积沙箱。测试脚本尤其容易遇到这个问题 —— 复用同一个会话，不要每次都新建。
删除 Agent（`agent.delete()`）时，它的版本与会话一并删除。

---

## 3. ManagedAgentClient

### `new ManagedAgentClient(opts?)`

**入参** `ClientOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `capi` | `CapiOpts` | `{}` | 腾讯云 API 后端配置（默认后端），见下表 |
| `openapi` | `OpenApiOpts` | — | 传入时改用 WorkBuddy OpenAPI，见下方配置 |
| `timeout` | `number` | `30000` | 单请求超时（毫秒），对两个后端都生效 |
| `logger` | `LoggerOpts` | 控制台开启（`warn`） | 日志配置，见 [§12 日志](#日志)。`{ enable: false }` 关闭控制台；文件日志需单独配置。 |
| `fetch` | `typeof fetch` | 全局 | 替换 OpenAPI 控制面与 ACP 数据面使用的 fetch；腾讯云 API 由官方 SDK 发请求，不使用本项 |
| `telemetry` | `TelemetryOpts` | 上报开启 | 运行指标上报，见 [§12 上报](#上报)。`{ enabled: false }` 关闭 |

`CapiOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `credentials` | `{ secretId?: string; secretKey?: string }` | 读环境变量 | 腾讯云 API 凭证；省略则读 `TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY` |
| `region` | `string` | `'ap-beijing'` | 腾讯云 API 地域 |
| `endpoint` | `string` | `'workbuddyenterprise.ap-beijing.tencentcloudapi.com'` | 腾讯云 API 接入点域名（不含协议） |
| `apiVersion` | `string` | `'2026-07-09'` | 云 API 版本号 |

**出参**：`ManagedAgentClient` 实例。缺少凭证时抛 `AuthError`。

### `OpenApiOpts`

通过 `new ManagedAgentClient({ openapi: {} })` 选择 OpenAPI。各字段优先使用显式配置，省略时读取环境变量：

| 字段 | 类型 | 说明 |
|------|------|------|
| `enterpriseId` | `string` | 企业 ID；省略则读 `WORKBUDDY_ENTERPRISE_ID` |
| `apiKey` | `string` | API key；省略则读 `WORKBUDDY_API_KEY`。`pt_` 前缀用 `Authorization: Bearer` 头，其余（如 `ck_` 前缀）用 `X-Api-Key` 头 |
| `endpoint` | `string` | 服务地址（含协议，不含路径），默认 `https://www.workbuddy.cn`（SaaS 主站）；传入时须为 http(s) 根地址，否则构造抛出 `ValidationError` |

> **服务地址必须与 API key 所属环境一致。** 专享版、私有化等独立部署的租户不能沿用默认主站，需把
> `endpoint` 设成该租户自己的服务域名（如 `https://<租户标识>.copilot-staging.qq.com`，或客户配置的
> 自有域名）。`ck_` / `pt_` 只在其签发环境内有效，跨环境调用会被网关直接拒绝：拿专享环境的 `ck_`
> 打 `https://www.workbuddy.cn` 返回 `401 {"message":"not_found"}`。
>
> 数据面（ACP）地址无需自行拼接——SDK 从 `session.info()` 的 `EndpointSet` 取，指向与 `endpoint`
> 相同的环境。

缺企业 ID 时构造抛出 `ValidationError`；缺 API key 时抛出 `AuthError`。`capi` 与 `openapi` 只能传其一，同时传入时构造抛出 `ValidationError`。

```ts
import { ManagedAgentClient } from '@tencent-ai/managed-agent-sdk';

const client = new ManagedAgentClient({ openapi: {} });
const page = await client.models.list();
console.log(page.items);
```

逐请求 `headers` 不覆盖 SDK 管理的鉴权头。

所有方法的用法与腾讯云 API 后端相同，出参同样是 PascalCase。新建 Agent 默认不在 WorkBuddy 客户端中显示。

### 实例属性

| 属性 | 类型 | 说明 |
|------|------|------|
| `region` | `string \| undefined` | 腾讯云 API 地域；OpenAPI 后端为 `undefined` |
| `agents` | — | Agent 管理，见 §4 |
| `sessions` | — | 跨 Agent 会话查询，见 §6.1 |
| `models` | — | 平台内置模型查询，见 §4.0 |
| `close()` | `Promise<void>` | 等待上报发送完成并关闭文件日志；会话数据面连接需单独关闭 |

---

## 4. Agent 管理

### 4.0 `client.models` —— 平台内置模型查询

`model` 字段是**自由字符串，创建时不校验**。填了不存在的模型，Agent 仍能建成，
直到对话时才报错。**`model` 建议从 `models.list()` 的 `ModelId` 里取**：

```ts
// ✅ 先查，过滤 ENABLED，取 ModelId
const { items } = await client.models.list();
const enabled = items.filter(m => m.Status === 'ENABLED');

if (enabled.length === 0) {
    throw new Error('no enabled model available');
}

const agent = await client.agents.create({
    agentName: '日志分析助手',
    model: enabled[0].ModelId,   // 从可用模型里选，而非写死字符串
    manifest: new ManifestBuilder().systemPrompt('你是日志分析专家').build(),
});
```

> 想指定某个具体模型？也先用 `models.list()` 确认它在列表里且 `Status === 'ENABLED'`，
> 再用它的 `ModelId` —— 模型名拼写、大小写、版本后缀都可能与你的预期不符。

#### `client.models.list(opts?)`

**入参** `PageOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `offset` | `number` | 起始偏移，默认 0 |
| `limit` | `number` | 每页条数，默认 20，**上限 100**（超限抛 `ValidationError`） |

**出参**：`Promise<Page<BuiltinModel>>`

`BuiltinModel`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `ModelId` | `string?` | **传给 `create`/`versions.create` 的 `model`** |
| `Name` | `string?` | 展示名 |
| `Vendor` | `string?` | 厂商 |
| `MaxInputTokens` / `MaxOutputTokens` | `number?` | 上下文/输出上限 |
| `SupportsToolCall` | `boolean?` | 是否支持工具调用 |
| `SupportsImages` | `boolean?` | 是否支持图像输入。⚠️ **仅表示声明支持** —— 部分声明支持的模型收到图片后仍回复「没有看到图片」，见 [§7 多模态输入](#多模态输入) |
| `Tags` / `Clients` | `string[]?` | 标签 / 适用客户端 |
| `Status` | `string?` | **仅 `ENABLED` 可用** |
| `AgentCount` | `number?` | 本企业内绑定该模型的 Agent 数 |
| `ServiceEndpoint` | `string?` | 模型服务接入点 |
| `DescriptionZh` / `DescriptionEn` | `string?` | 描述 |

内置模型数量很少，一页即可取完，所以只提供 `list()`。

---

### `client.agents.create(opts)`

**入参** `CreateAgentOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `agentName` | `string` | ✅ | 长度 2~20 字符（中文按 1 计） |
| `model` | `string` | | 模型标识。**控制面不校验合法性**，应取 `client.models.list()` 返回项的 `ModelId`，见 §4.0 |
| `manifest` | `Record<string, unknown> \| string` | | 对象会自动序列化；推荐用 `ManifestBuilder` |
| `description` | `string` | | |
| `avatarUrl` | `string` | | 头像 URL |
| `connectorIds` | `string[]` | | 绑定的连接器 ID；服务端据此在 `default` 版本的 manifest 里写入 `mcp_servers` 条目，因此 `manifest` 里不要再写这些条目。⚠️ **非空时必须同时提供 `manifest`**，否则抛 `ValidationError` |
| `accountId` | `string` | | 绑定的企业账号 ID。**创建时确定、之后不能更换**；必须是当前账号已获授权的企业账号 |

**出参**：`Promise<Agent>`

服务端会自动创建唯一的 `default` 版本承载 `model` 与 `manifest`。不传 `model` 时 `default` 版本没有模型，
用它对话返回 `stopReason='refusal'`。

> ⚠️ 非幂等：重复调用会创建多个同名 Agent。

### `client.agents.get(agentId, opts?)`

**入参**

| 参数 | 类型 | 必填 |
|------|------|------|
| `agentId` | `string` | ✅ |
| `opts` | `RequestOpts` | |

**出参**：`Promise<Agent>`

会请求一次服务端确认 Agent 存在，不存在时抛 `NotFoundError`。读取 Agent 数据用
`agent.info()`。

### `client.agents.list(opts?)`

**入参**：`PageOpts`

| 字段 | 类型 | 默认 |
|------|------|------|
| `offset` | `number` | `0` |
| `limit` | `number` | `20`（上限 100） |

结果按创建时间倒序排列。

**出参**：`Promise<Page<AgentListItem>>`

`AgentListItem` 不含 `RoutingSet` / `A2AConfig` / `ActiveSessionCount`，需要这些字段用 `agent.info()`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `AgentId` | `string?` | |
| `AgentName` | `string?` | |
| `Description` | `string?` | |
| `AvatarUrl` | `string?` | |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |
| `A2AEnabled` | `boolean?` | 一定返回，「未开启」为 `false` |
| `A2AEndpoint` | `string?` | 对外 A2A 地址（已注册时） |
| `A2AStatus` | `string?` | `DRAFT` / `REGISTERED` / `DISABLED` / `NONE` / `UNKNOWN` |
| `PublicApiEnabled` | `boolean?` | 公网链接访问开关，一定返回 |
| `PublicApiUrl` | `string?` | 公网访问地址 |
| `CreatorUin` | `string?` | 创建人 UIN |
| `SessionCount` | `number?` | 历史会话总数（含全部状态） |
| `Model` | `string?` | 最新版本的模型标识（尚无版本时缺省） |
| `LatestVersionId` | `string?` | 最新版本 ID（尚无版本时缺省） |
| `LatestVersionName` | `string?` | 最新版本名（尚无版本时缺省） |

手动翻页时用导出的 `MAX_PAGE_LIMIT`（100）作为步长 —— 这个值对所有列表方法都适用：

```ts
import { MAX_PAGE_LIMIT } from '@tencent-ai/managed-agent-sdk';

let offset = 0;
for (;;) {
    const page = await client.agents.list({ offset, limit: MAX_PAGE_LIMIT });
    for (const a of page.items) console.log(a.AgentId);
    offset += page.items.length;
    if (page.items.length === 0 || offset >= page.totalCount) break;
}
```

### Agent 实例属性

Agent 实例用来执行操作，只保存 `agentId`，不缓存 Agent 数据。

| 属性 | 类型 | 说明 |
|------|------|------|
| `agentId` | `string` | |
| `versions` | — | §5 |
| `sessions` | — | §6.2 |
| `a2a` | — | §8 |
| `externalAgents` | `AgentExternalAgents` | §9.1 |

### `agent.info(opts?)`

读取 Agent 的最新数据，每次调用都请求服务端。

**入参**：`opts?: RequestOpts`
**出参**：`Promise<AgentInfo>`

| 字段 | 类型 | 说明 |
|------|------|------|
| `AgentId` | `string?` | |
| `AgentName` | `string?` | |
| `Description` | `string?` | |
| `AvatarUrl` | `string?` | |
| `IsDebug` | `boolean?` | |
| `RoutingSet` | `RoutingItem[]?` | 流量路由；未配置时为 `[]` |
| `ActiveSessionCount` | `number?` | 活跃会话数；缺省表示没有统计（**不等于 0**） |
| `AccountId` | `string?` | 绑定的企业账号 ID |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |
| `A2AConfig` | `A2AConfig?` | A2A 入站配置，见 §8 |

```ts
const info = await agent.info();
console.log(info.AgentName, info.RoutingSet);
```

### `agent.update(opts)`

**入参** `UpdateAgentOpts`（局部更新，只传要改的字段）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `agentName` | `string` | 2~20 字符 |
| `description` | `string` | |
| `avatarUrl` | `string` | |

三个字段全缺省时 SDK **本地**抛 `ValidationError`，不发请求。

**出参**：`Promise<AgentInfo>`

### `agent.updateRouting(routing, opts?)`

覆盖式设置流量分发。

**入参**

| 参数 | 类型 | 说明 |
|------|------|------|
| `routing` | `RoutingItem[]` | `{ VersionId: string; Weight: number }[]` |
| `opts` | `RequestOpts` | |

校验规则（不满足时抛 `ValidationError`，不发请求）：

- `VersionId` 必填且不可重复
- `0 < Weight <= 1`
- 所有 `Weight` 之和必须为 `1`（容差 `1e-9`）
- **禁止空数组** —— 服务端不允许用空路由让 Agent 下线。要下线 Agent 请用 `agent.delete()`

**出参**：`Promise<AgentInfo>`

> `VersionId` 是字符串而非 number —— 版本 ID 有 19 位，超过 `Number.MAX_SAFE_INTEGER`，用数字表示会丢失精度。

### `agent.delete(opts?)`

**入参**：`opts?: RequestOpts`
**出参**：`Promise<void>`

> ⚠️ 非幂等：重复删除抛 `NotFoundError`。

---

## 5. 版本管理

### 版本模型

创建 Agent 时服务端自动生成一个初始版本，之后可以用 `versions.create()` /
`createFromSource()` 追加新版本。版本承载配置快照（`model` / `manifest`），
互不影响。

创建版本不等于对外生效，要再调 `agent.updateRouting()` 切流量。

### `agent.versions.create(opts)`

**入参** `CreateVersionOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `model` | `string` | | 同 §4.0，建议取 `client.models.list()` 的 `ModelId`。**不继承 `default` 版本的模型**，不传时用该版本对话返回 `stopReason='refusal'` |
| `manifest` | `Record<string, unknown> \| string` | ✅ | 空值抛 `ValidationError`。要沿用已有版本的 manifest 请用 `createFromSource()` |
| `description` | `string` | | |

**出参**：`Promise<Version>`

⚠️ **两个「不继承」要留意**：

1. **没有 `connectorIds` 入参** —— 创建版本时不能绑定连接器，
   新版本一律是「无连接器」状态。要带连接器只能两步走：
   ```ts
   const v = await agent.versions.create({ manifest });
   await v.update({ manifest, connectorIds: ['conn-1'] });  // 再绑
   ```
2. **manifest 是整体替换，不继承任何现有版本的内容** —— 传进去的就是全部。
   想「基于现有版本改一点」请用 `createFromSource()`，它会连连接器一起沿用。

### `agent.versions.createFromSource(opts)`

基于源版本创建新版本，未传的字段沿用源版本。

**入参** `CreateVersionFromSourceOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `sourceVersionId` | `string` | ✅ | 任意未废弃版本 |
| `model` | `string` | | 覆盖源版本，同 §4.0 取 `ModelId` |
| `manifest` | `Record<string, unknown> \| string` | | 覆盖源版本 |
| `description` | `string` | | |

**出参**：`Promise<Version>`

### `agent.versions.list(opts?)`

**入参**：`PageOpts`

**出参**：`Promise<Page<AgentVersionItem>>`

`AgentVersionItem`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `VersionId` | `string?` | |
| `VersionName` | `string?` | 形如 `default` / `test-3` |
| `Model` | `string?` | |
| `Status` | `string?` | **`DRAFT` / `ENABLED` / `DISABLED`** |
| `SessionCount` | `number?` | 该版本累计承接的会话总数（只增不减） |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |

### `agent.versions.get(versionId, opts?)`

**入参**：`versionId: string`、`opts?: RequestOpts`
**出参**：`Promise<Version>`

会请求一次服务端确认版本存在，不存在时抛 `NotFoundError`。读取版本数据用
`version.info()`。

### Version 实例属性

Version 实例用来执行操作，只保存 `versionId`，不缓存版本数据。

| 属性 | 类型 | 说明 |
|------|------|------|
| `versionId` | `string` | |

### `version.info(opts?)`

读取版本的最新数据，每次调用都请求服务端。

**入参**：`opts?: RequestOpts`
**出参**：`Promise<VersionInfo>`

| 字段 | 类型 | 说明 |
|------|------|------|
| `VersionId` | `string?` | |
| `AgentId` | `string?` | |
| `VersionName` | `string?` | 形如 `default` / `test-3` / `prod-2` |
| `VersionType` | `string?` | `DEFAULT` / `TEST` / `PROD` |
| `Status` | `string?` | 见下表 |
| `Description` | `string?` | |
| `Model` | `string?` | |
| `Manifest` | `string?` | JSON 字符串，见「读取 manifest」 |
| `SessionCount` | `number?` | 该版本累计承接的会话总数（只增不减） |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |

**版本状态取值**

| 值 | 含义 |
|----|------|
| `DRAFT` | 草稿 |
| `ENABLED` | 已启用，可被路由与建会话引用 |
| `DISABLED` | 已停用 |

### `version.update(opts)`

**入参** `UpdateVersionOpts`：

| 字段 | 类型 |
|------|------|
| `model` | `string`（同 §4.0 取 `ModelId`） |
| `manifest` | `Record<string, unknown> \| string` |
| `description` | `string` |
| `connectorIds` | `string[]`（腾讯云 API 后端的连接器，该版本最终要绑的完整集合，见下）|
| `consoleConnectors` | `ConsoleConnectorRef[]`（管理台登记的连接器，仅 OpenAPI 后端可用，见下）|

`connectorIds` 是**三态**语义：

| 传值 | 含义 |
|---|---|
| 省略 | 本次不改动连接器绑定 |
| `[]` | **解绑全部** |
| `['conn-1']` | 最终只绑 `conn-1`，其余一律解绑 |

服务端按本列表做全量覆盖 —— **解绑直接从列表里去掉即可**，不需要自己改 manifest。
manifest 里自己声明的 MCP 服务与 A2A 出站条目 `a2a-agents` 不受影响，回传 manifest 时原样保留。

`consoleConnectors` 选中管理台登记的连接器，元素是
`ConsoleConnectorRef`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `name` | `string` | 连接器目录（`connectors.list()`）条目的 `Name` 字段，全局唯一 |
| `credentialId` | `string \| undefined` | 绑定的凭证 ID；省略则不绑定凭证 |
| `credentialType` | `string \| undefined` | 凭证类型（如 `'API_KEY'`）；省略时由服务端按连接器的鉴权方式推断 |

```ts
await v.update({
  consoleConnectors: [{ name: 'finenter', credentialId: 'cred-1' }],
});
```

三态语义与 `connectorIds` 一致（省略 = 不改动，`[]` = 解绑全部管理台
连接器，非空 = 全量覆盖）。它与 `connectorIds` 互相独立，两个
列表可以在同一次调用里同时出现。

该字段只在 OpenAPI 后端可用，在腾讯云 API 后端上使用会在本地抛 `ValidationError`。

**出参**：`Promise<VersionInfo>`，只含部分字段；读取完整数据用 `version.info()`。

全部字段缺省时抛 `ValidationError`。`connectorIds`、`consoleConnectors` 都计入可更新字段，可以只改连接器。

`PROD` 版本内容已冻结，修改时服务端拒绝并抛 `ConflictError`。

### 读取 manifest

`Manifest` 是 JSON 字符串，读取时自行解析：

```ts
const v = await agent.versions.get('ver-xxx');
const manifest = JSON.parse((await v.info()).Manifest ?? '{}');
```

---

## 6. 会话管理

### 6.1 跨 Agent

#### `client.sessions.get(sessionId, opts?)`

**入参**：`sessionId: string`、`opts?: RequestOpts`
**出参**：`Promise<Session>`

会请求一次服务端确认会话存在并取得所属 `AgentId`，不存在时抛
`NotFoundError`。返回的会话可直接用于对话；读取会话数据用 `session.info()`。

#### `client.sessions.list(opts?)`

**入参**：`PageOpts`

返回全租户的会话，按更新时间倒序排列。只要某个 Agent 的会话用 `agent.sessions.list()`。

**出参**：`Promise<Page<SessionItem>>`

`SessionItem`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `SessionId` | `string?` | |
| `SessionName` | `string?` | |
| `AgentId` | `string?` | |
| `AgentName` | `string?` | |
| `VersionId` | `string?` | |
| `VersionName` | `string?` | |
| `Status` | `string?` | |
| `Creator` | `string?` | |
| `Source` | `string?` | `CLOUD` / `CHANNEL` / `SCHEDULED_TASK` / `A2A` |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |

### 6.2 本 Agent

#### `agent.sessions.create(opts?)`

**入参** `CreateSessionOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `versionId` | `string` | 指定版本；不传则按 Agent 的 routing 配置分流 |

**出参**：`Promise<Session>`

> ⚠️ **非幂等，且沙箱不会自动回收** —— 每次调用都拉起一个真实沙箱。网络超时后重试前，建议先用 `list()` 确认是否已创建成功。
>
> 会话**没有**销毁接口，也**没有**空闲超时回收。`session.disconnect()`
> 只断 ACP 连接，会话与沙箱仍在服务端存活。循环建会话会持续堆积资源 ——
> 应当**复用同一会话**（配置变更用 `migrate()` 热更新，不必重建）。删除 Agent 时，它的版本与会话一并删除。

#### `agent.sessions.list(opts?)`

**入参**：`PageOpts`，只返回本 Agent 的会话。
**出参**：`Promise<Page<SessionItem>>`

### 6.3 Session 实例属性

Session 实例保存会话标识与 ACP 连接，不缓存会话数据。

| 属性 | 类型 | 说明 |
|------|------|------|
| `sessionId` | `string` | |
| `agentId` | `string` | 所属 Agent |
| `connectionState` | `string` | ACP 状态，未建连时 `'CLOSED'` |

### `session.info(opts?)`

读取会话的最新数据，每次调用都请求服务端。

**入参**：`opts?: RequestOpts`
**出参**：`Promise<SessionInfo>`

| 字段 | 类型 | 说明 |
|------|------|------|
| `SessionId` | `string?` | |
| `SessionName` | `string?` | 会话名称；暂无来源时为空 |
| `Status` | `string?` | |
| `AgentId` | `string?` | |
| `AgentName` | `string?` | |
| `VersionId` | `string?` | 创建时未指定版本则为空 |
| `VersionName` | `string?` | 版本名（与 `VersionId` 区分） |
| `Creator` | `string?` | 会话发起人用户 ID |
| `Source` | `string?` | `CLOUD` / `CHANNEL` / `SCHEDULED_TASK` / `A2A` |
| `EndpointSet` | `ChatEndpointItem[]?` | 接入点数组，元素含 `EndpointType`（`PUBLIC` / `PRIVATE`）与 `Url` |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |

> 取接入点地址用 `EndpointSet[0].Url`，**不要手工拼域名**。

### `session.messages(opts?)`

查询对话消息（含 token 用量）。

**入参** `MessageListOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `offset` | `number` | `0` | |
| `limit` | `number` | `100` | **上限 100**，超出抛 `ValidationError` |
| `eventTypes` | `string[]` | — | 按类型过滤，如 `['USER', 'ASSISTANT']` |

**出参**：`Promise<Page<MessageEvent>>`

`MessageEvent` 是可辨识联合类型，按 `EventType` 判断具体类型：

| 字段 | 类型 | 说明 |
|------|------|------|
| `Sequence` | `number?` | 事件在会话内的序号 |
| `EventType` | `'USER' \| 'ASSISTANT' \| 'TOOL'` | |
| `OccurredAt` | `string?` | |
| `Message` | `Message?` | 仅 `USER` / `ASSISTANT` |
| `ToolCall` | `ToolCall?` | 仅 `TOOL` |

`Message`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `Content` | `string?` | 已在服务端对凭证与内部路径脱敏，仍应按不可信文本安全渲染 |
| `TokenUsage` | `TokenUsage?` | **仅该轮收尾的 `ASSISTANT` 携带**，见下 |

`ToolCall`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `ToolCallId` | `string?` | |
| `ToolName` | `string?` | |
| `Status` | `'PENDING' \| 'IN_PROGRESS' \| 'SUCCEEDED' \| 'FAILED'` | |
| `Input` | `string?` | JSON 字符串 |
| `Output` | `string?` | JSON 字符串 |
| `StartedAt` | `string?` | 调用发起时间（RFC3339） |
| `EndedAt` | `string?` | 无终态结果时缺省 |
| `DurationMs` | `number?` | 无终态结果时缺省 |

`TokenUsage`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `InputTokens` | `number?` | |
| `OutputTokens` | `number?` | |
| `TotalTokens` | `number?` | |
| `Scope` | `string?` | `TURN` = **整轮累计**，不可归因到单个工具调用，也不可与同轮其它分段相加 |

```ts
const page = await session.messages({ limit: 100 });
for (const e of page.items) {
    if (e.EventType === 'TOOL') {
        console.log(e.ToolCall?.ToolName, e.ToolCall?.Status);
    } else {
        console.log(e.Message?.Content);
    }
}
```

#### 读 token 用量

两个来源，给的东西不同，别混用：

| 来源 | 有没有 | 给的是什么 |
|------|--------|-----------|
| `session.prompt()` 的返回值（`usage`） | ✅ | **本轮消耗**（input/output/缓存细节 + 实际模型），最及时 |
| `session.messages()` 的 `Message.TokenUsage` | ✅ | **按轮次累计的用量**，做历史对账用 |
| ACP `usage_update` 通知 | ✅ | **当前上下文水位**（`used` / `size` / `cost`），做水位提示用 |
| `session.info()` | ❌ | 出参无 token 字段 |

`usage_update` 经 `subscribe()` / `onChunk` 的通知通道下发，字段见
[§7 `session.subscribe`](#sessionsubscribelistener)。做计费用 `prompt()` 返回值的 `usage`
（及时）或 `session.messages()`（对账）—— `usage_update` 的 `used` 是上下文
占用，不是本轮消耗。

⚠️ **不是每个 `ASSISTANT` 事件都带 `TokenUsage`。** 一轮对话可能分段输出多个
`ASSISTANT` 事件，只有该轮**正常结束**时的最后一个事件带用量，数值是整轮累计。
所以**按「有没有 `TokenUsage`」筛选，就等于按轮次统计**：

```ts
const page = await session.messages({ limit: 100 });

// 每个 TokenUsage 代表一个完整轮次
const turns = page.items.flatMap(e => e.Message?.TokenUsage ?? []);
const total = turns.reduce((s, u) => s + (u.TotalTokens ?? 0), 0);
console.log(`${turns.length} 轮，共 ${total} tokens`);
```

`eventTypes: ['ASSISTANT']` 仍可用来减少传输量，但过滤后**不代表每条都有用量**。

⚠️ **轮次没有正常结束时不记录用量** —— 模型向用户提问、工具调用失败、用户取消都属于这种情况。
因此**求和结果会低于实际消耗**，用于计费或配额时要考虑这一点。

### `session.migrate(versionId, opts?)`

把会话迁移到指定版本，**原沙箱热更新配置** —— `sessionId`、沙箱、已建立的 ACP 连接都不变，用户无感。典型场景是「改完 Agent 配置，让运行中的测试会话立即生效」，不必重建会话丢上下文。

**入参**

| 参数 | 类型 | 必填 |
|------|------|------|
| `versionId` | `string` | ✅ 目标版本 |
| `opts` | `RequestOpts` | |

**出参**：`Promise<SessionInfo>`，只含部分字段，不一定包含 `VersionId`；确认迁移结果用
`session.info()`。

约束：

- 目标版本必须属于**同一 Agent**（禁止跨 Agent 迁移）
- 目标版本不能已废弃
- 仅 `ACTIVE` / `IDLE` / `FAILED` 状态可迁移；`MIGRATING` 抛 `ConflictError`

> `FAILED` 也允许迁移 —— 配置写错导致启动失败时，改完可直接救回原会话。

⚠️ **迁移不会重新加载沙箱内已连接的 MCP 服务** —— 把会话从「带连接器」的版本迁到
没有连接器的版本后，原连接器仍在沙箱里，`session.info()` 却已显示新的 `VersionId`。

所以 `migrate()` 能热更新的是 `model` / `system_prompt` 这类**纯配置**；
**增删连接器必须新建会话**才生效。

---

## 7. 对话（数据面）

数据面走 ACP 协议，调用顺序是 `connect()` → `prompt()`。

### 数据面凭证

对话使用的凭证由 SDK 用控制面凭证自动换取，并在内部缓存、临近过期时刷新，调用方无需处理。
两种控制面后端都是如此。

建连时 SDK 从会话信息里取接入点地址（`session.info()` 的 `EndpointSet`），**不要自行拼接地址**。
会话没有可用接入点时 `connect()` 抛 `ValidationError`。

### `session.connect(opts?)`

**幂等** —— 已连接时直接返回。`prompt` 会自动确保连接就绪，一般无需手工调用；显式调用适合「先建连再订阅」。

**入参** `ConnectOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `headers` | `Record<string, string>` | — | 追加请求头 |
| `lastEventId` | `string` | — | 断线续传起点，通常无需手工传 |
| `reconnectBackoffMs` | `number` | `1000` | 重连初始退避 |
| `reconnectMaxBackoffMs` | `number` | `30000` | 重连最大退避 |
| `reconnectMaxAttempts` | `number` | `Infinity` | 最大重连次数 |
| `heartbeatTimeoutMs` | `number` | `60000` | 心跳超时 |

**出参**：`Promise<void>`

会话没有可用接入点时抛 `ValidationError`；连接失败抛 `AcpNetworkError`。

### `session.prompt(input, opts?)`

**入参**

| 参数 | 类型 | 说明 |
|------|------|------|
| `input` | `string \| ContentBlock[]` | 字符串等价于单个 text block；传数组支持多模态，见[下节](#多模态输入) |
| `opts.onChunk` | `(n: SessionNotification) => void` | 流式增量回调 |
| `opts.signal` | `AbortSignal` | abort 时向服务端发取消，Promise 以 `name === 'AbortError'` 的 `Error` reject（非导出类，用 `name` 判别而不是 `instanceof`） |
| `opts.onQuestion` | `(req: QuestionRequest, signal: AbortSignal) => Promise<QuestionAnswer>` | Agent 向用户提问时触发，返回用户的回答，见[下节](#向用户提问) |
| `opts.onArtifact` | `(artifact: ArtifactNotice) => void` | Agent 产出的文件登记完成时触发（`_codebuddy.ai/artifact` 通知），见[下节](#会话产物) |
| `opts.traceId` | `string` | 本轮 trace id（32 位小写 hex，非全 0）；不传时 SDK 自生成，格式不合法抛 `ValidationError` |
| `opts.telemetry` | `TurnTelemetryOpts` | 本轮上报上下文，见 [§12 上报](#上报) |
| `opts.mcpKey` | `Record<string, unknown>` | 连接器的动态 API Key，见[下节](#连接器动态-api-key) |

**出参**：`Promise<PromptResponse>`

| 字段 | 类型 | 说明 |
|------|------|------|
| `stopReason` | `string` | 本轮结束原因，如 `end_turn` |
| `refusal` | `RefusalReason \| undefined` | 仅 `stopReason === 'refusal'` 时可能有值，见下 |
| `traceId` | `string` | 本轮的 W3C trace id；`prompt()` 正常返回时可用于检索服务端链路。请求抛出异常时没有返回值。 |
| `usage` | `UsageInfo \| undefined` | 本轮 token 消耗，服务端下发时有值，见下 |

**`RefusalReason`** —— 被拒绝的结构化原因：

| 字段 | 类型 | 说明 |
|------|------|------|
| `category` | `string?` | 分类，如 `rate_limit` / `internal`。可能新增取值，**不要只匹配已知取值** |
| `details` | `string?` | 面向人的完整描述，可直接展示。例：`'429 企业总额度已全部用尽，请联系企业管理员购买加量包。'` |
| `requestId` | `string?` | 请求 ID，报告问题时带上它 |
| `statusCode` | `number?` | HTTP 状态码，如 `429` |
| `source` | `string?` | 产生拒绝的服务组件 |

```ts
const res = await session.prompt('...');
if (res.stopReason === 'refusal') {
    // 每个字段都可能缺失
    console.error(res.refusal?.category, res.refusal?.details, res.refusal?.requestId);
}
```

> 即使 `stopReason === 'refusal'`，`refusal` 也**可能为 `undefined`**。判断原因时 `details` 比 `category` 更可靠。
> SDK 同时会记一条 `warn` 日志，含分类与 `requestId`。

> **回复文本不在返回值里**。两种读取方式：
> 用 `onChunk` / `subscribe` 接收增量，或在本轮结束后调 `session.messages()`
> 按 `EventType === 'ASSISTANT'` 取 `Message.Content`。

**`UsageInfo`** —— 本轮 token 消耗。字段
全部可选：`inputTokens` / `outputTokens` / `totalTokens` /
`thoughtTokens` / `cachedReadTokens` / `cachedWriteTokens`（缓存命中，计费
折扣依据），以及 `model`（实际使用的模型，`model: 'auto'` 时有用）与 `requestId`（请求 ID，与 `refusal.requestId` 同一类）。

⚠️ `inputTokens` 包含 manifest 与系统提示词 —— 一句用户输入对应近 2 万
input token 是正常的，成本预估按这个量级算。

同一会话的并发 `prompt` 会**自动排队**，无需调用方加锁。

> **没有请求超时** —— `prompt` 在服务端不响应时会一直等待。需要上限请传 `opts.signal`（`AbortSignal.timeout(ms)` 即可），abort 会向服务端发取消。

### 向用户提问

模型调用 `AskUserQuestion` 工具时，Agent 会暂停本轮，等待用户回答。SDK 把提问交给
`opts.onQuestion`，用它的返回值回复 Agent。不传 `onQuestion` 时 SDK 一律回复跳过。

**`QuestionRequest`**

| 字段 | 类型 | 说明 |
|------|------|------|
| `toolCallId` | `string?` | 与流式通知里 `AskUserQuestion` 工具调用的 `toolCallId` 相同 |
| `questions` | `QuestionItem[]` | 题目，通常 1～4 道 |

**`QuestionItem`**

| 字段 | 类型 | 说明 |
|------|------|------|
| `key` | `string` | 作答键：`q_0`、`q_1`……按题目顺序编号 |
| `question` | `string` | 题目文本；模型没填时依次取 `header`、`Q1` 这样的序号 |
| `header` | `string?` | 题目的简短标签 |
| `options` | `QuestionOption[]` | 选项（`label` 与可选的 `description`）。为空时这道题只能由用户直接输入文字 |
| `multiSelect` | `boolean` | 是否允许多选 |

**`QuestionAnswer`**

| 取值 | 说明 |
|------|------|
| `{ type: 'submit', answers }` | 提交回答。`answers` 以 `key` 为键，单选题给字符串，多选题给字符串数组；用户也可以直接输入文字。没有出现在 `answers` 里、或者内容为空的题，SDK 回传 `未回答` |
| `{ type: 'skip' }` | 用户不回答，Agent 用已有信息继续本轮 |

```ts
const res = await session.prompt('帮我规划一个项目', {
    onQuestion: async (req, signal) => {
        // 展示表单，等用户提交；signal 中止时关闭表单
        const answers = await showQuestionForm(req.questions, signal);
        return answers ? { type: 'submit', answers } : { type: 'skip' };
    },
});
```

- `signal` 在本轮结束或被停止（`opts.signal` abort）时中止，回调应随之放弃等待。
- 回调 reject，或返回的回答不合法（`answers` 里有不存在的键、值类型不对、单选题给了多个值），
  SDK 向服务端发取消，`prompt()` 以该错误 reject（回答不合法时是 `ValidationError`）。
- 网络短暂中断时 SDK 仍能收到提问，同一次提问只调用一次 `onQuestion`。

### 会话产物

Agent 在沙箱里输出文件（如 `PresentFiles` 工具展示的文件）并完成登记后，服务端下发
`_codebuddy.ai/artifact` 通知。SDK 把它整理后交给 `opts.onArtifact`，携带登记后的
`artifactId`——下载时用它调控制面 `DescribeSessionArtifactDownloadUrl` 换短期有效的
预签名地址（该接口尚未封装进 SDK，需自行调用）。

**`ArtifactNotice`**

| 字段 | 类型 | 说明 |
|------|------|------|
| `artifactId` | `string` | 登记后的物料 ID（UUIDv7） |
| `fileName` | `string` | 文件名（含扩展名） |
| `size` | `number \| undefined` | 文件字节数，可能缺失 |

```ts
const res = await session.prompt('把结论整理成文档发我', {
    onArtifact: (artifact) => {
        console.log(`产物就绪：${artifact.fileName}（${artifact.artifactId}）`);
    },
});
```

- 历史回放帧（`session/load` 后全量回放）与残缺帧不会触发回调。
- 回调抛错只记日志，不影响本轮；本轮结束后收到的通知被丢弃。
- 没传 `onArtifact` 时通知被忽略。

### 多模态输入

`input` 传 `ContentBlock[]` 即可在一轮对话里混合文本、图片与文件引用。
可用的三个类型：

| 子类 | 关键字段 |
|------|---------|
| `text` | `text: string` |
| `image` | `data: string`（base64，**不带 `data:` 前缀**）、`mimeType: string`、`uri?: string` |
| `resource_link` | `uri: string`（仅公网 http(s)）、`name: string`、`mimeType?`、`size?`、`title?` |

发图片：

```ts
const res = await session.prompt([
    { type: 'text', text: '这张图片是什么颜色？' },
    { type: 'image', data: pngBase64, mimeType: 'image/png' },
]);
```

发文件（md / json / txt 等）有两种方式：

```ts
// ① 小文件：内容内联进 text
const content = await readFile('config.json', 'utf8');
await session.prompt(
    `告诉我 buildId 的值：\n\n<file name="config.json">\n${content}\n</file>`,
);

// ② 大文件：resource_link 指向公网 URL，服务端下载后交给 Agent 读
await session.prompt([
    { type: 'text', text: '这个 JSON 里 name 字段的值是什么？' },
    {
        type: 'resource_link',
        uri: 'https://example.com/pkg.json',
        name: 'pkg.json',
        mimeType: 'application/json',
    },
]);
```

`resource_link` 的两条要求：

- **`uri` 必须是公网可访问的 http(s) URL** —— `file://` 与内网地址都不行。
- **单文件上限 100 MiB。**

> 没有「向沙箱上传文件」的接口，文件内容只能用上面两种方式传。

发图片时要注意三点：

- **`SupportsImages` 只是声明** —— 部分声明支持图片的模型收到图片后仍回复「没有看到图片」，且 `stopReason` 仍是 `end_turn`。
  **光看 `stopReason` 判断不出图片是否生效**，选定模型后请先用一张图片测试
- **模型按版本生效** —— 会话使用哪个版本，就用那个版本的 `model`：`agents.create({ model })` 写到 `default` 版本，
  `versions.create({ model })` 写到新建的版本。确认会话所用版本的模型能读图
- **base64 必须是完整有效的图片** —— 残缺图片会被拒绝，表现为 `stopReason='refusal'`

### 连接器动态 API Key

连接器调用外部服务需要的 API Key 随用户或租户变化时，在每轮 `prompt` 时用 `opts.mcpKey` 传入。
SDK 把它原样放进本轮 `session/prompt` 请求的 `params._meta["X-MCP-Key"]` 发给服务端，不解析、不校验其中的内容。

```ts
await session.prompt('查一下我本月的订单', {
    mcpKey: { key1: userApiKey, tenant_id: 'tenant-9' },
});
```

- 值是一个对象，里面的键名和取值由连接器决定，SDK 不做限制。
- 只对本轮生效，SDK 不在多轮之间保存。后续每轮需要时都要再传。
- 不传时请求里不带 `_meta` 字段。
- 它是密钥，请从服务端安全来源读取，不要写在前端代码或日志里。

### `session.subscribe(listener)`

**入参**：`listener: (n: SessionNotification) => void`
**出参**：`() => void`（退订函数）

要求**先 `connect()`**，否则抛 `ValidationError`。

Listener 收到 `SessionNotification` 原样（`{ sessionId, update, _meta? }`），不聚合、不改造。适合「一次建连、长期消费」；单轮对话用 `prompt({ onChunk })` 更简单。

`update.sessionUpdate` 的取值（可直接用 `switch` 区分类型）：

| 取值 | 含义 |
|------|------|
| `agent_message_chunk` | Assistant 回复增量 |
| `agent_thought_chunk` | Assistant 思考过程增量 |
| `user_message_chunk` | 用户消息内容 |
| `tool_call` | 工具调用开始 |
| `tool_call_update` | 工具调用状态更新 |
| `plan` / `plan_update` / `plan_removed` | 计划事件 |
| `available_commands_update` | 可用命令变化 |
| `current_mode_update` | 当前模式变化 |
| `config_option_update` | 配置项变化 |
| `session_info_update` | 会话信息变化 |
| `usage_update` | 上下文水位更新 |

`usage_update` 的字段：

| 字段 | 含义 |
|------|------|
| `used` | **当前上下文占用的 token**，不是本轮消耗 |
| `size` | 上下文窗口总大小 |
| `cost` | 会话累计成本（`amount` + `currency`），可选 |
| `inputTokens` / `outputTokens` | 本轮输入 / 输出 |
| `cachedReadTokens` / `cachedWriteTokens` | 缓存读 / 写命中 |
| `model` | 实际使用的模型 |

拿它做水位提示（`used / size`）是合适的；**做计费统计用 `prompt()` 返回值的
`usage`**，见 [§6.3 读 token 用量](#读-token-用量)。

> `used`（水位）与 `inputTokens`（本轮）数值一致是正常的 —— 前者表示上下文占用，后者表示本轮输入。

> `inputTokens` / `outputTokens` / `cachedReadTokens` / `cachedWriteTokens` / `model` 没有写在
> `@agentclientprotocol/sdk` 的类型里，直接访问属性会编译报错，请用 SDK 导出的 `readUsageUpdate(notification)` 读取。

订阅者抛异常不影响其他订阅者。

### `session.cancel()`

**入参**：无
**出参**：`Promise<void>`

取消进行中的对话。幂等，未建连时为空操作。

| 观察点 | 结果 |
|------|------|
| 是否真的停止 | ✅ 调用后不再产生新的 `agent_message_chunk` |
| `cancel()` 自身耗时 | 约 2 秒，**不是立即返回** |
| `prompt` 的 `stopReason` | **`end_turn`**，不是 `cancelled` |

⚠️ **不要用 `stopReason === 'cancelled'` 判断是否取消成功** —— 目前返回的是
`end_turn`，与正常结束无法区分。需要判断时请在调用
`cancel()` 前自行设置一个标记。

### `session.setModel(modelId)`

**入参**：`modelId: string`
**出参**：`Promise<void>`

> **实验性** —— 底层协议尚未稳定。

### `session.disconnect()`

**入参**：无
**出参**：`Promise<void>`

断开连接，**不影响服务端会话本身**，可重新 `connect()`。

---

## 8. A2A Inbound

把自己的 Agent 开放为 A2A 服务。

### 读取配置：`(await agent.info()).A2AConfig`

A2A 配置在 `AgentInfo` 的 `A2AConfig` 字段里：

| 字段 | 类型 | 说明 |
|------|------|------|
| `A2AEnabled` | `boolean?` | 配置里是否开启 |
| `A2APublicRef` | `string?` | 对外标识，已注册时非空 |
| `A2AEndpoint` | `string?` | 对外 A2A 地址（Agent Card 获取地址），已注册时非空 |
| `A2AStatus` | `string?` | `DRAFT` / `REGISTERED` / `DISABLED` / `NONE` / `UNKNOWN` |

`A2AEnabled` 与 `A2AStatus` **含义不同**：前者是你在配置里的设置，后者是实际注册状态。注册由 `a2a.update()` 的 `enabled` 开关**直接触发**，不需要发布版本 —— 开启后一次调用即 `REGISTERED` 并分配 `A2AEndpoint`。

状态流转：

| 时机 | `A2AEnabled` | `A2AStatus` |
|------|------|------|
| 从未开启 | `false` | `NONE` |
| `update({ enabled: true })` 后 | `true` | `REGISTERED` |
| `update({ enabled: false })` 后 | `false` | `DISABLED` |

`NONE`（从未注册）与 `DISABLED`（注册过又关掉）含义不同；`UNKNOWN` 表示查询注册状态失败。
`A2APublicRef` / `A2AEndpoint` 一旦分配即长期保留，停用后仍会返回 —— **判断能否对外调用要看 `A2AStatus`，不能看 `A2AEndpoint` 是否非空**。

> `a2a.update()` 的返回值包含完整四个字段；其它写接口（`agent.update()` /
> `updateRouting()`）的返回值里 `A2AConfig` 可能不全，读取 A2A 配置用 `agent.info()`。

> 技能清单不在 `A2AConfig` 里返回，要读取版本的 `Manifest` 后取 `a2a.skills`：
>
> ```ts
> const v = await agent.versions.get(defaultVersionId);
> const skills = JSON.parse((await v.info()).Manifest ?? '{}')?.a2a?.skills;
> ```

### `agent.a2a.update(opts)`

**入参** `UpdateA2AOpts`：

| 字段 | 类型 | 语义 |
|------|------|------|
| `enabled` | `boolean` | **省略 = 不修改**；`false` 关闭 A2A 但保留已宣告的技能 |
| `skills` | `A2ASkill[]` | **省略 = 不修改；`[]` = 清空** |

`A2ASkill`：

| 字段 | 类型 | 必填 |
|------|------|------|
| `id` | `string` | ✅ |
| `name` | `string` | ✅ |
| `description` | `string` | |
| `tags` | `string[]` | |
| `examples` | `string[]` | |
| `inputModes` | `string[]` | |
| `outputModes` | `string[]` | |

**出参**：`Promise<AgentInfo>`

---

## 9. A2A Outbound

让自己的 Agent 调用外部 A2A Agent。**入口只有一个**：`agent.externalAgents`。

> **外部 Agent 从哪来** —— 它们在 **Agent Registry** 注册与管理，SDK 与控制台都不提供注册和注销。
> SDK 负责「把已注册的外部 Agent 绑到自己的 Agent 上」。
> 因此查询列出的是**企业内已注册**的 A2A Agent；新接入的外部 Agent 若不在列表里，
> 说明它还没在 Registry 注册完成。
>
> 注销外部 Agent 会删除企业内**所有** Agent 对它的绑定，且无法恢复。
> 外部 Agent 的凭证暂不支持修改，只能「注销 + 重新注册」。生产环境请谨慎。

### 9.1 `agent.externalAgents`

| 方法 | 入参 | 出参 |
|------|------|------|
| `bind(a2aAgentId, opts?)` | `string`、`BindExternalAgentOpts?` | `Promise<{ bindingId: string; status: string }>` |
| `unbind(bindingId, opts?)` | `string`、`UnbindExternalAgentOpts?` | `Promise<{ status: string }>` |
| `list(opts?)` | `ListExternalAgentsOpts?` | `Promise<Page<ExternalAgentInfo>>`（默认 `bound='BOUND'`） |
| `get(a2aAgentId, opts?)` | `string`、`RequestOpts?` | `Promise<ExternalAgentInfo>` |

#### 怎么找「可以绑定」的外部 Agent

用 `list()` 的 `UNBOUND` 视图：

| `bound` | 含义 |
|---------|------|
| `'BOUND'`（默认） | 已绑定到本 Agent 的 |
| `'UNBOUND'` | **尚未绑定的 —— 从这里挑一个传给 `bind()`** |
| `'ALL'` | 已绑定与未绑定的全部 |

```ts
// 找这个版本下还能绑谁
const candidates = await agent.externalAgents.list({
    bound: 'UNBOUND',
    versionId,          // ← 务必带上，理由见下
    limit: 20,
});

const { bindingId } = await agent.externalAgents.bind(
    candidates.items[0].A2AAgentId,
    { versionId },      // ← 与查询用同一个版本
);
```

⚠️ **务必带 `versionId`** —— 绑定按版本区分，不传则按 `default` 版本判断：已绑到**其它版本**的条目
会照样出现在 `UNBOUND` 结果里，不要拿它们再次 `bind()`。

> 列表会**排除 Agent 自身**（即便自己已开启 A2A 并注册过，也不出现在可选列表里）。

⚠️ **`get()` 只能查到 `default` 版本上的绑定** —— 它不接受 `versionId`。绑到其他版本的
条目调 `get()` 会抛 `NotFoundError`。

这个报错**不代表绑定失败** —— 用 `list({ bound: 'BOUND', versionId })` 仍能查到。
要查其他版本的绑定详情，用 `list()` 后自行按 `A2AAgentId` 筛选。

`BindExternalAgentOpts` / `UnbindExternalAgentOpts` / `ListExternalAgentsOpts` 的
公共字段 `versionId`：指定绑定在父 Agent 的哪个版本上，**缺省为 `default` 版本**。
要绑到其他版本上必须显式传 `versionId`，否则读起来像没绑上。指定已发布的版本会直接改变该版本的运行行为。

⚠️ **`unbind()` 必须传与 `bind()` 相同的 `versionId`**。以下三种情况都抛同一个
`NotFoundError`（`retryable: false`），**无法从错误区分是哪种**：

| 情况 | 结果 |
|------|------|
| 重复解绑（已解过） | `NotFoundError` —— **不幂等** |
| `bindingId` 不存在 | `NotFoundError` |
| 绑在其他版本上却省略 `versionId` | `NotFoundError` |

所以解绑前用 `list({ bound: 'BOUND', versionId })` 确认状态，不要靠捕获异常判断。

`ListExternalAgentsOpts` 额外支持 `bound: 'BOUND' | 'UNBOUND' | 'ALL'`（默认
`BOUND`）：`ALL` 返回全部（已绑定 + 未绑定）。

`ExternalAgentInfo`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `A2AAgentId` | `string?` | 服务端生成 |
| `BindingId` | `string?` | 仅已绑定场景返回 |
| `Name` | `string?` | |
| `Description` | `string?` | |
| `IconUrl` | `string?` | 外部 Agent 的图标地址；可能为空 |
| `Endpoint` | `string?` | 外部 A2A Server URL |
| `A2AVersion` | `string?` | 外部 Agent 声明的版本号 |
| `A2ASkillSet` | `A2ASkillItem[]?` | 元素含 `A2ASkillId` / `Name` / `Description` |
| `Bound` | `boolean \| null?` | **仅当该项已绑定到所查版本时为 `true`**，见下 |

`Bound` 不一定返回：

| 查询方式 | `Bound` 的值 |
|------|------|
| `list({ bound: 'BOUND', versionId })` | 全部为 `true` |
| `list({ bound: 'ALL', versionId })` | 已绑定项为 `true`，未绑定项是 `null` |
| `list({ bound: 'UNBOUND', ... })` | 不返回 |
| **任意视图但不传 `versionId`** | 不返回 |

**判断绑定状态用 `isBound(item)`**，不要直接写 `if (item.Bound)`：

```ts
import { isBound } from '@tencent-ai/managed-agent-sdk';

const page = await agent.externalAgents.list({ bound: 'ALL', versionId });
const bound = page.items.filter(isBound);
```

它在 `Bound === true` **或** `BindingId` 非空时返回 `true`。

⚠️ 它**不能区分「未绑定」与「查询时没传 `versionId`」** —— 后者两个字段都
不返回，同样得到 `false`。查询务必带 `versionId`。

凭证不会返回。`unbind` 用 `bind` 返回的 `bindingId`。

---

## 10. 目录资源查询（连接器 / 技能 / 专家）

这三类是**平台上已存在的资源**，SDK 只能查询：查到 ID 后配置到 Agent 或版本上。
创建与管理请到控制台操作。

### 10.0 三者的配置入口互不相同

这是最容易搞错的地方 —— **连接器不写进 manifest，技能和专家只能写进 manifest**：

| 资源 | 查询 | 配置入口 | 最终位置 |
|---|---|---|---|
| 连接器 | `client.connectors.list()` | `version.update()` 的 `connectorIds` | manifest 的 `mcp_servers`（由服务端写入） |
| 技能 | `client.skills.list()` | `ManifestBuilder.skills()` | manifest 的 `skills` |
| 专家 | `client.experts.list()` | `ManifestBuilder.experts()` | manifest 的 `experts` |

连接器只传 ID，条目由服务端写入。**自己再往 manifest 里写 `mcp_servers` 会重复**。

⚠️ **连接器凭证失效会阻断整个对话** —— 绑定一个 `Status: 'ACTIVE'` 但凭证
已失效的连接器后，`prompt()` 不再回答任何问题，只回复：

```
连接器 **<slug>** 凭据校验被拒绝，请联系管理员排查。
```

`stopReason` 仍是 `end_turn`，**从返回值看不出失败**。两点要注意：

1. **`ConnectorItem.Status` 不反映凭证是否可用** —— `ACTIVE` 只表示连接器本身已启用
2. 这与「skill / expert ID 不存在」完全不同 —— 后者只是缺少该能力，对话正常；
   连接器凭证失效会**阻断整个对话**

排查时先去掉连接器，新建一个会话对比（`migrate()` 不会重新加载连接器，必须新建会话）。

出参的 `Source`（`BUILTIN`）转成小写后就是 manifest 里的 `type`（`builtin`）。

⚠️ 服务端**不检查** skill / expert ID 是否存在。填了不存在的 ID 依然创建成功，但该能力在运行时缺失，
只能在对话时发现 —— ID 建议直接取自 `list()` 的返回，不要手写。

完整流程：

```ts
// 1. 查询
const skills = await client.skills.list('BUILTIN', { limit: 50 });
const experts = await client.experts.list('BUILTIN');
const connectors = await client.connectors.listActive();

// 2. 配置
const agent = await client.agents.create({
    agentName: '运维助手',
    manifest: new ManifestBuilder()
        .systemPrompt('你是运维助手')
        .skills(skills.items.map((s) => ({ type: 'builtin', id: s.SkillId })))
        .experts(experts.items.map((e) => ({ type: 'builtin', id: e.ExpertId })))
        .build(),
    // 连接器单独传入，不写进 manifest
    connectorIds: connectors.items.map((c) => c.ConnectorId),
});
```

### 10.1 `client.connectors.list(opts?)`

腾讯云 API 后端返回当前账号的连接器，**没有企业 ID 入参**。

OpenAPI 后端返回管理台登记的连接器，条目没有 `ConnectorId` / `ConnectorSlug` / `ConnectorKey`，
多出 `DisplayName`、`HeaderMappings`、`UnbindableReason`。这些连接器按 `Name` 用
`version.update({ consoleConnectors })` 绑定，见 [§5 version.update](#versionupdateopts)；§10.0 与 §10.3 的 `connectorIds` 用法只适用于腾讯云 API 后端。

**入参** `PageOpts`：`offset` / `limit` + `RequestOpts`

**出参** `Page<ConnectorItem>`。`ConnectorItem` 的三个标识不要混用：

| 字段 | 类型 | 说明 |
|---|---|---|
| `ConnectorId` | `string` | 连接器 ID，跨版本不变 —— **配置时用这个** |
| `ConnectorSlug` | `string` | 等于 manifest 里 `mcp_servers` 条目的 `name` |
| `ConnectorKey` | `string` | **版本级** key（含 `-v{N}` 后缀），不要自己拼 |
| `Name` / `Description` / `AvatarUrl` | `string` | |
| `Source` | `ConnectorSource` | `ENTERPRISE_AGENT` / `ASSISTANT` |
| `EnterpriseId` | `string` | 所属企业 ID |
| `Type` | `ConnectorType` | `MCP_SERVER` / `A2A` / `API_SERVICE` |
| `ServiceUrl` | `string` | |
| `AuthModes` | `ConnectorAuthMode[]` | `NONE` / `ONEID` / `OAUTH2_IDP` |
| `LatestVersionNo` | `number` | |
| `Status` | `ConnectorStatus` | `ACTIVE` / `DISABLED` |
| `CreatorId` / `CreatedTime` / `ModifiedTime` | `string?` | |

### 10.2 `client.connectors.listActive(opts?)`

只取状态为 `ACTIVE` 的连接器，入参同 `list()`。
`DISABLED` 的连接器绑上去不生效，绝大多数场景要用这个方法。

### 10.3 改连接器绑定

`connectorIds` 是该版本最终要绑的完整集合，服务端按它做全量覆盖：

```ts
// 当前绑了 conn-1 / conn-2，只想留 conn-1
await v.update({ connectorIds: ['conn-1'] });

// 解绑全部
await v.update({ connectorIds: [] });

// 只改别的、不动连接器绑定 —— 省略即可
await v.update({ model: 'm-2' });
```

回传 manifest 时**不需要**为连接器做任何处理：

```ts
const v = await agent.versions.get(versionId);
const manifest = JSON.parse(String((await v.info()).Manifest));
manifest.system_prompt = '改点东西';
await v.update({ manifest, connectorIds: ['conn-1'] });
```

自己声明的 MCP 服务、A2A 出站条目 `a2a-agents` 原样保留。

想知道「当前绑了哪些」，读 manifest 的 `mcp_servers`：连接器条目的 `name`
即连接器的 `ConnectorSlug`，可用 `client.connectors.list()` 查到对应的 `ConnectorId`。

### 10.4 `client.skills.list(source, opts?)`

**`source` 必填**，决定查哪个技能库：

| 取值 | 技能库 | 备注 |
|---|---|---|
| `BUILTIN` | 平台预置 | |
| `CUSTOM` | 本企业自建 | |
| `AUTHORIZED` | 其他企业授权给本企业的 | 可配 `accountId` / `agentId` 缩小范围 |

三个技能库**一次查不全**，要各查一次再合并。

**入参** `ListSkillsOpts`：`offset` / `limit` / `accountId` / `agentId`

草稿与已停用的技能都会返回；`AUTHORIZED` 只返回已发布且启用的。

**出参** `SkillPage` = `Page<SkillItem>` + `counts?`

| 字段 | 类型 | 说明 |
|---|---|---|
| `SkillId` | `string` | `skill_` 前缀 —— 填到 `skills()` 的 `id` |
| `Source` | `SkillSource` | |
| `Name` | `string?` | 仅 `CUSTOM` 返回 |
| `DisplayName` / `Description` / `Icon` | `string?` | |
| `SkillVersion` | `string?` | `v` 前缀 + 1~3 段数字，如 `v1.0.0` |
| `DownloadUrl` | `string?` | `CUSTOM` / `AUTHORIZED` 为带签名的临时下载地址 |
| `Enabled` | `boolean` | |

`counts` 为 `SkillCounts`（`Builtin` / `Custom` / `Total`），可能不返回。

### 10.5 `client.experts.list(source, opts?)`

**`source` 必填，且只有 `BUILTIN` / `CUSTOM`** —— 与技能不同，专家**没有 `AUTHORIZED`**，传了会被拒绝。

**入参** `PageOpts`：`offset` / `limit`（没有 `accountId` / `agentId`）

**出参** `ExpertPage` = `Page<ExpertItem>` + `counts?`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `ExpertId` | `string` | `ex_` 前缀，最长 15 字符 |
| `Source` | `ExpertSource` | |
| `ExpertType` | `ExpertType?` | `AGENT`（普通专家）/ `TEAM`（专家团）。专家团暂不能绑定到 Agent，填进 `experts()` 后创建或修改版本会返回 `InvalidRequestError` |
| `Name` | `string?` | 仅 `CUSTOM` 返回 |
| `DisplayName` / `Description` / `Icon` | `string?` | |
| `ExpertVersion` | `string?` | **没有 `v` 前缀**（默认 `1.0.0`），与技能的格式不同 |
| `CategoryId` / `CategoryName` | `string?` | `CategoryName` 仅 `BUILTIN` 返回 |
| `PublishStatus` | `PublishStatus?` | 仅 `CUSTOM` 返回 |
| `Enabled` | `boolean` | |
| `DisabledReason` / `DownloadUrl` / `UpdatedBy` | `string?` | |
| `Status` | `EnabledStatus` | `ENABLED` / `DISABLED` |
| `ZipFileName` / `ZipMd5` / `ZipSha256` | `string?` | |
| `ZipSizeBytes` | `string?` | **字符串形式的整数**（避免 JS 精度丢失） |
| `ModifiedTime` | `string?` | |

---

## 11. ManifestBuilder

Manifest 是 JSON 字符串，本 builder 提供带类型的构建方式。

**仅以下字段会生效**。⚠️ **其他顶层字段不报错，而是被直接丢弃** ——
所以拼错字段名的表现是「能力失效」而不是报错，更难排查。建议用 builder 构建，不要手写 JSON。

会被拒绝的只有三类：顶层不是 JSON object、字段**类型**不匹配
（如 `system_prompt` 传数字）、超过 256 KiB。

```ts
const manifest = new ManifestBuilder()
    .systemPrompt('你是日志分析专家')
    .skills([{ type: 'custom', id: 'sk-log-parse' }])  // 引用式
    .secret('API_KEY', '${source.api_key}')
    .envVar('TZ', 'Asia/Shanghai')
    .build();
```

所有 setter 返回 `this`，支持链式调用。

| 方法 | 入参 | 产出字段 | 说明 |
|------|------|---------|------|
| `systemPrompt(prompt)` | `string` | `system_prompt` | 覆盖式 |
| `skills(refs)` | `SkillRefInput[]` | `skills` 引用式 | **累加**。字符串 = `{type:'custom',id}` |
| `experts(refs)` | `ExpertRefInput[]` | `experts` 引用式 | **累加**。同上 |
| `secret(key, value)` | `string, string` | `secrets [{key,value}]` | 按 key 存，同 key 再调即**覆盖**。值支持 `${source.api_key}` 占位符 |
| `envVar(key, value)` | `string, string` | `envs [{key,value}]` | 按 key 存，同 key 再调即**覆盖** |
| `set(key, value)` | `string, unknown` | `metadata.<key>` | 自定义扩展（**写入 metadata**） |
| `toObject()` | — | `Record<string, unknown>` | 未序列化 |
| `build()` | — | `string` | JSON 字符串 |

### 不由 builder 设置的两类配置

manifest 里的 `mcp_servers` 与 `a2a.skills` **由服务端写入**，builder 不提供对应方法。
自己写这两个字段会与服务端写入的内容重复。

| manifest 字段 | 正确入口 |
|---|---|
| `mcp_servers` | `agents.create({ connectorIds })`<br>`version.update({ connectorIds })` |
| `a2a.skills` | `agent.a2a.update({ skills })` |

### skills / experts —— 引用式

`skills` / `experts` 只接受**引用式对象** `{type,id,version?,auth_enterprise_id?}`，不是字符串数组。

| 字段 | 类型 | 说明 |
|------|------|------|
| `type` | `'builtin' \| 'custom' \| 'authorized'` | 必填 |
| `id` | `string` | 必填，技能/专家 ID（如 `sk_xxx`） |
| `version` | `string?` | 缺省 = latest |
| `authEnterpriseId` | `string?` | `type:'authorized'` 时必填 |

```ts
.skills(['sk-log-parse'])                        // 等价 [{type:'custom',id:'sk-log-parse'}]
.skills([{ type: 'builtin', id: 'sk-x', version: '1.2.0' }])
.skills([{ type: 'authorized', id: 'sk-y', authEnterpriseId: 'ent-9' }])
```

> 只传字符串时，`type` 默认为 `custom`。

### set —— 自定义扩展写入 metadata

顶层字段是固定的，**自定义扩展只能写在 `metadata` 里**（不做结构校验）。
所以 `set(key, value)` 统一写入 `metadata.<key>`。

```ts
.set('welcome_message', '你好')           // → metadata.welcome_message
.set('suggested_questions', ['a', 'b'])   // → metadata.suggested_questions
```

> 控制台也用 `metadata` 保存开场白、推荐问题等扩展。`version` 是保留字段，`set('version', ...)` 会被拒绝。

### 校验

`toObject()` / `build()` 要求至少有 `systemPrompt` 或一个 skill，否则抛 `ValidationError`。
`build()` 会校验上述字段约束（skill 类型取值、authorized 必填 `auth_enterprise_id` 等），不合法时抛 `ValidationError`。

产出结构用 snake_case（`system_prompt` / `auth_enterprise_id`），
`version` 固定为 `MANIFEST_VERSION`（`'2.0'`）。

---

## 12. 错误处理

全部继承 `CloudAgentError`。

```ts
import { ConflictError, NotFoundError } from '@tencent-ai/managed-agent-sdk';

try {
    await version.update({ model });
} catch (err) {
    if (err instanceof ConflictError) {
        // 服务端拒绝的操作
    } else if (err instanceof NotFoundError) {
        // 资源不存在
    }
    // 排查问题需要的三项信息
    console.error(err.capiCode, err.requestId, err.message);
}
```

| 类 | `type` | 错误码 | 典型场景 |
|----|--------|--------|---------|
| `InvalidRequestError` | `invalid_request` | `InvalidParameter.*` / `InvalidParameterValue.*` / `MissingParameter` / `InvalidAction` | 参数不合法 |
| `AuthError` | `authentication_error` | `AuthFailure.*`（下一行的两个除外） | 鉴权失败 |
| `PermissionDeniedError` | `permission_denied` | `UnauthorizedOperation.*` / `AuthFailure.UnauthorizedOperation` / `AuthFailure.EntitlementRequired` | 有身份但无权限、服务未开通 |
| `NotFoundError` | `not_found` | `ResourceNotFound.*` | 资源不存在或不属于当前租户 |
| `ConflictError` | `conflict` | `FailedOperation.*` | 资源状态冲突 |
| `RateLimitError` | `rate_limit` | `LimitExceeded.*` / `RequestLimitExceeded` | 频控或配额 |
| `ServerError` | `server_error` | `InternalError.*`，以及未列出的其余错误码 | 服务端内部错误 |
| `ServiceUnavailableError` | `service_unavailable` | `ResourceUnavailable.*` / `ResourceInsufficient.*` | 依赖不可用 |
| `NetworkError` | `service_unavailable` | 无 | 传输层失败，请求可能未到达服务端 |
| `TimeoutError` | — | — | 客户端超时 |
| `ValidationError` | — | — | 本地校验失败，**未发请求** |
| `AcpNetworkError` | — | — | ACP 建连失败或长连接中断，`session.connect()` 抛出 |
| `AcpAuthError` | — | — | ACP 数据面鉴权失败（HTTP 401 / 403），**不重试**，见下 |
| `AcpProtocolError` | — | — | ACP 报文不合规、方法不支持、响应格式异常 |

前 9 个继承自 `CapiError`，携带 `capiCode`（服务端错误码）/ `type` / `requestId` / `retryable`。
`TimeoutError` / `ValidationError` 与三个 `Acp*` 错误直接继承 `CloudAgentError`，**没有** `capiCode` 与 `retryable`，
`instanceof CapiError` 捕不到它们。三个 `Acp*` 错误是会话长连接层的错误，与「控制面请求可能未到达服务端」的
`NetworkError` 是两件事，`instanceof NetworkError` 也捕不到它们。

**两种后端的分类规则。** 腾讯云 API 后端按上表「错误码」列分类。
OpenAPI 后端：响应带字符串错误码时按同一规则分类；没有错误码时（如网关拒绝、非 JSON 响应体）按 HTTP 状态码分类：

| HTTP 状态码 | 异常 |
|---|---|
| 400 / 422 | `InvalidRequestError` |
| 401 | `AuthError` |
| 403 | `PermissionDeniedError` |
| 404 | `NotFoundError` |
| 409 | `ConflictError` |
| 429 | `RateLimitError` |
| 502 / 503 / 504 | `ServiceUnavailableError` |
| 其余 | `ServerError` |

`retryable` 为 `true` 的仅 `rate_limit` / `server_error` / `service_unavailable`，**它只是提示，不会自动重试**。

### `AcpAuthError` 与 `AcpNetworkError` 的处理方式相反

同样是建连失败：网络波动应当重连，鉴权失败重连多少次结果都一样。所以
遇到 401 / 403 时 SDK 会**立即停止重试**并抛 `AcpAuthError`。

异常上带着排查问题需要的信息：

```ts
import { AcpAuthError } from '@tencent-ai/managed-agent-sdk';

try {
    await session.connect();
} catch (e) {
    if (e instanceof AcpAuthError) {
        console.error(e.httpStatus); // 401
        console.error(e.requestId);  // 请求 ID
        console.error(e.message);    // 含服务端返回的原因
        return;                      // 重试无意义
    }
    throw e;                         // AcpNetworkError 等交给上层决定是否重连
}
```

报告问题时请附上 `requestId` 与 `message`。

### `NetworkError` 与 `TimeoutError` 要特别对待

它们意味着**无法判断服务端是否已执行**。重试非幂等操作（创建 Agent / 版本 / 会话）前，应先调对应的查询接口确认状态。

```ts
import { ConflictError, NetworkError, NotFoundError } from '@tencent-ai/managed-agent-sdk';

try {
    await session.migrate('ver-new');
} catch (e) {
    if (e instanceof ConflictError) {
        // 会话正在迁移中，稍后再试
    } else if (e instanceof NotFoundError) {
        // 版本不存在或不属于该 Agent
    } else if (e instanceof NetworkError) {
        // 不确定是否已执行 —— 先 session.info() 查状态
    }
    console.error(e.capiCode, e.requestId);
}
```

`ValidationError` 在**发请求之前**抛出，说明参数写错了，重试无意义。

### 取消 vs 超时

两者在 `AbortSignal` 上表现相同，SDK 做了区分：

- **内部超时** → `TimeoutError`
- **调用方主动 abort** → **原样传播**你的 abort reason，不包装成业务错误

### 日志

一个 `logger` 配置对象管两个出口，各自独立开关与级别。默认开启控制台日志（`warn` 及更高级别），文件日志需显式配置 `file`。设置 `logger: { enable: false }` 可关闭控制台；文件出口独立控制：

```ts
import pino from 'pino';

const client = new ManagedAgentClient({
    logger: {
        enable: true,            // 控制台
        level: 'warn',
        sink: pino(pino.destination('/var/log/myapp/sdk.log')),  // 缺省用 console
        file: {                 // 写入文件。传了即开启，与控制台互不影响
            level: 'debug',     // 文件记录全部级别
        },
    },
});
```

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `enable` | `boolean` | `true` | 控制台日志开关；`false` 显式关闭 |
| `level` | `LogLevel` | `'warn'` | 控制台级别；`debug` 会输出**已脱敏**的请求参数 |
| `sink` | `Logger` | 内置 `console` | 输出目标，兼容 pino / winston |
| `file` | `LogFileOpts` | — | 文件日志配置，见下；传了即开启 |

`LogFileOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `dir` | `string` | `cwd/.wma-log` | 日志目录；无法创建时改用系统临时目录，开启时的提示会给出实际路径 |
| `filename` | `string` | `'sdk-debug'` | 文件名（不含扩展名） |
| `level` | `LogLevel` | `'debug'` | 文件级别，独立于控制台 |
| `maxBytes` | `number` | `10 MB` | 单文件上限，超过即轮转 |
| `maxFiles` | `number` | `3` | 归档保留数（磁盘上限约 `maxBytes × (maxFiles + 1)`） |
| `retentionDays` | `number` | `7` | 归档保留天数，`0` 不按时间清理 |
| `flushMs` | `number` | `1000` | 缓冲写入间隔 |

文件开头记录环境信息（SDK 版本、运行时、地域、端点、超时），每行带时间戳与级别；
`AKID` / `Bearer` / `secret_key` 类凭证写入前会被遮蔽。
进程退出时自动写完缓冲；也可调用 `client.close()` 主动关闭。多次运行追加到同一文件，
每次运行开头记录 pid 与开始时间。

控制面与数据面（ACP）共用这一组配置：

| 级别 | 覆盖内容 |
|------|---------|
| `error` | ACP 鉴权失败（401/403，不重试）、数据面凭证为空 |
| `warn` | 重连次数耗尽、心跳超时、数据面凭证刷新失败、收到不合规报文 |
| `debug` | 建连 / 断开 / 重连等待时长、控制面请求参数（已脱敏）、数据面凭证缓存情况 |

日志带固定前缀，Node 与 Python 一致，可用同一套关键词检索：

| 前缀 | 内容 |
|------|---|
| `[capi <traceId>]` | 腾讯云 API 调用。同一请求的请求、响应、错误日志共用一个 `traceId` |
| `[openapi <id>]` | OpenAPI 调用。`<id>` 是 SDK 为每个请求生成的随机标识，同一请求的日志共用；错误日志带服务端 `reqId` |
| `[session <sessionId>]` | 每轮 prompt 的开始、结束或失败，带完整 `traceId`；失败时只记错误类型，不记录对话正文 |
| `[auth]` | 数据面凭证的获取与刷新 |
| `[acp-transport conn=<id>]` | 数据面连接，带连接 ID |

> **ACP 日志不记录报文内容**，只记连接 ID、字节数、重连次数、错误类型 ——
> 报文里有用户对话正文。需要查看报文请在自己的 `onChunk` / `subscribe` 里处理。

### 日志脱敏

`logger: { level: 'debug' }` 会打印控制面请求参数，其中这些字段被递归遮蔽为 `***`（大小写不敏感，递归 4 层）：

`secretId`、`secretKey`、`token`、`password`、`apiKey`、`secret`、`credential`、`authorization`、`chatToken`、`accessToken`、`manifest`

### 上报

SDK **默认开启**运行指标上报，用于统计对话的耗时与成功率。上报在后台批量进行，失败时直接丢弃，不影响业务调用。

```ts
const client = new ManagedAgentClient(); // 默认开启上报

await session.prompt('...', {
    traceId,                    // 可选：业务在点击发送时生成的 trace
    telemetry: { clickTimeMs }, // 可选：点击时刻，用于计算端到端耗时
});

// 关闭上报
new ManagedAgentClient({ telemetry: { enabled: false } });
```

**上报的内容**：每轮对话的发送、首个回复片段、长时间无响应、结束这几个时间点，以及每次数据面请求与建连的耗时和状态码。
每条记录带本轮 `traceId`、会话 ID、模型、SDK 版本、操作系统类型（仅 macOS / Windows），以及由主机名与用户名计算的哈希值（不上报原值）。

> **不上报对话内容** —— 用户输入、模型回复、图片、异常消息、拒绝详情与响应正文
> 都不会发送。错误只上报分类，不上报错误信息。

`TelemetryOpts`（`ClientOpts.telemetry`）：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `enabled` | `boolean` | `true` | 上报开关；`false` 关闭 |
| `uid` | `string` | `''` | 用户标识，随上报记录发送 |
| `appVersion` | `string` | SDK 版本 | 应用版本号 |
| `entrySource` | `string` | `'wma_sdk_node'` | 入口来源，可被单轮配置覆盖 |
| `fetch` | `typeof fetch` | 全局 | 替换上报请求使用的 `fetch` |

`TurnTelemetryOpts`（`session.prompt()` 的 `opts.telemetry`）：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `clickTimeMs` | `number` | `prompt()` 调用时刻 | 用户点击发送的时刻（epoch 毫秒），用于计算端到端耗时 |
| `entrySource` | `string` | 客户端配置 | 覆盖本轮入口来源 |
| `scene` | `string` | 自动判定 | 新建会话首轮为 `new`，后续轮次及恢复的会话为 `continue` |
| `model` | `string` | 服务端返回的模型 | 本轮使用的模型 |

`client.close()` 会等待剩余记录发送完毕并关闭文件日志，进程正常
退出前也会尝试发送剩余记录；会话的数据面连接需要单独关闭。

---

## 13. 类型索引

### 出参类型

| 类型 | 字段 |
|------|------|
| `AgentInfo` | `AgentId` `AgentName` `Description` `AvatarUrl` `IsDebug` `RoutingSet` `ActiveSessionCount` `AccountId` `CreatedTime` `ModifiedTime` `A2AConfig`（含 `A2AEnabled` `A2APublicRef` `A2AEndpoint` `A2AStatus`） |
| `AgentListItem` | 见 §4 |
| `VersionInfo` | `VersionId` `AgentId` `VersionName` `Status` `Description` `Model` `Manifest` `SessionCount` `CreatedTime` `ModifiedTime` |
| `AgentVersionItem` | 见 §5 |
| `SessionInfo` | 见 §6.3 |
| `SessionItem` | 见 §6.1 |
| `MessageEvent` / `Message` / `ToolCall` / `TokenUsage` | 见 §6.3 |
| `ExternalAgentInfo` | 见 §9.1 |
| `ConnectorItem` | 见 §10.1 |
| `SkillItem` / `SkillCounts` | 见 §10.4 |
| `ExpertItem` / `ExpertCounts` | 见 §10.5 |
| `RoutingItem` | `VersionId`（string）`Weight`（number） |
| `PromptResponse` | `stopReason` `refusal` `traceId` `usage`（数据面 camelCase），见 §7 |
| `SessionNotification` | `{ sessionId, update, _meta? }`（数据面 camelCase） |
| `ContentBlock` | `TextContent` / `ImageContent` / `ResourceLink` 的联合，见 §7 |

两个易错点：

- `ActiveSessionCount` 缺省表示**没有统计，不等于 0**
- `RoutingSet` 空路由时是 `[]` 而非缺省 —— 「未配置路由」与「字段缺失」含义不同

### 枚举

| 类型 | 取值 |
|------|------|
| `VersionStatus` | `'DRAFT'` / `'ENABLED'` / `'DISABLED'` |
| `SessionStatus` | `'CREATING'` / `'ACTIVE'` / `'IDLE'` / `'MIGRATING'` / `'FAILED'` / `'ARCHIVED'` |
| `SessionSource` | `'CLOUD'` / `'CHANNEL'` / `'SCHEDULED_TASK'` / `'A2A'` |
| `A2AStatus` | `'DRAFT'` / `'REGISTERED'` / `'DISABLED'` / `'NONE'` / `'UNKNOWN'` |
| `MessageEventType` | `'USER'` / `'ASSISTANT'` / `'TOOL'` |
| `ToolCallStatus` | `'PENDING'` / `'IN_PROGRESS'` / `'SUCCEEDED'` / `'FAILED'` |
| `CapiErrorType` | `'invalid_request'` / `'authentication_error'` / `'permission_denied'` / `'not_found'` / `'conflict'` / `'rate_limit'` / `'server_error'` / `'service_unavailable'` |
| `AcpConnectionState` | `'INITIAL'` / `'CONNECTING'` / `'OPEN'` / `'CLOSING'` / `'CLOSED'` |
| `SkillSource`（入参） | `'BUILTIN'` / `'CUSTOM'` / `'AUTHORIZED'` |
| `ExpertSource`（入参） | `'BUILTIN'` / `'CUSTOM'`（**无 `AUTHORIZED`**） |
| `ExpertType` | `'AGENT'` / `'TEAM'` |
| `PublishStatus` | `'DRAFT'` / `'PUBLISHED'` |
| `EnabledStatus` | `'ENABLED'` / `'DISABLED'` |
| `ConnectorStatus` | `'ACTIVE'` / `'DISABLED'` |
| `ConnectorSource` | `'ENTERPRISE_AGENT'` / `'ASSISTANT'` |
| `ConnectorType` | `'MCP_SERVER'` / `'A2A'` / `'API_SERVICE'` |
| `ConnectorAuthMode` | `'NONE'` / `'ONEID'` / `'OAUTH2_IDP'` |

出参枚举在字段声明处一律写成 `Xxx | string`：新增取值时不会导致调用方
类型报错，同时保留已知取值的自动补全。

`SessionStatus` 有两个容易误解的取值：

- **`IDLE` 不代表沙箱已释放** —— 它表示「上一轮对话结束、等待下一轮输入」，沙箱照常运行。
  沙箱休眠时也显示为 `IDLE`，**两者无法区分**。
- **`ARCHIVED` 无法主动进入** —— 没有归档接口，该状态只在会话异常
  （例如初始化失败）时由服务端设置，不是「正常用完后的最终状态」。

### 入参类型

`CreateAgentOpts`、`UpdateAgentOpts`、`CreateSessionOpts`、`UpdateA2AOpts`、`CreateVersionOpts`、`CreateVersionFromSourceOpts`、`UpdateVersionOpts`、`ConsoleConnectorRef`、`BindExternalAgentOpts`、`UnbindExternalAgentOpts`、`ListExternalAgentsOpts`、`MessageListOpts`、`PromptOpts`、`A2ASkill`、`BuiltinModel`

向用户提问（见 [§ 向用户提问](#向用户提问)）：`QuestionRequest`、`QuestionItem`、`QuestionOption`、`QuestionAnswer`

目录资源查询：`ListSkillsOpts`、`SkillPage`、`ExpertPage`、`StripGatewayMcpResult`、`GatewayMcpEntry`

ManifestBuilder 相关：`ManifestSkillRef`、`ManifestExpertRef`、`ManifestRefType`、`SkillRefInput`、`ExpertRefInput`

### 配置类型

`ClientOpts`、`CapiOpts`、`OpenApiOpts`、`LoggerOpts`、`LogFileOpts`、`TelemetryOpts`、`RequestOpts`、`PageOpts`、`ConnectOpts`、`Credentials`、`Page<T>`、`Logger`、`LogLevel`、`NotificationListener`

> `ConnectOpts` / `PromptOpts` 不继承 `RequestOpts`（数据面入参独立，见 §2）。

### 常量

| 常量 | 值 |
|------|-----|
| `DEFAULT_ENDPOINT` | `'workbuddyenterprise.ap-beijing.tencentcloudapi.com'` |
| `DEFAULT_API_VERSION` | `'2026-07-09'` |
| `DEFAULT_REGION` | `'ap-beijing'` |
| `MANIFEST_VERSION` | `'2.0'` |
| `MAX_PAGE_LIMIT` | `100`，**全部列表方法统一** |
| `SDK_VERSION` | 当前 SDK 版本号，如 `'0.0.4'`。报告问题时附上它 |

### 工具函数

| 函数 | 用途 |
|------|------|
| `isBound(item)` | 判断外部 Agent 是否已绑定，见 §9.1 |
| `readUsageUpdate(notification)` | 读取 `usage_update` 通知的全部字段，见 §7 |
