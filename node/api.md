# Managed Agent SDK — API 参考

包名：`@tencent-ai/managed-agent-sdk`
运行环境：**Node.js 20.19+**

控制面走腾讯云 API，数据面走 ACP 协议。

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

```ts
import { ManagedAgentClient, ManifestBuilder } from '@tencent-ai/managed-agent-sdk';

const client = new ManagedAgentClient();

// model 是自由字符串，控制面不校验 —— 填错只在对话（prompt）时才报错。
// 务必先查可用模型再选，不要盲填。详见 §4.0。
const { items: models } = await client.models.list();
const model = models.find(m => m.Status === 'ENABLED')?.ModelId;

const agent = await client.agents.create({
    agentName: '日志分析助手',
    model,   // 从可用模型里选，而非写死字符串
    manifest: new ManifestBuilder().systemPrompt('你是日志分析专家').build(),
});

// manifest 服务端必填，空值抛 ValidationError
const version = await agent.versions.create({
    manifest: new ManifestBuilder().systemPrompt('你是日志分析专家').build(),
});
// CreateSessionOpts 全部可选：不传 versionId 则按 Agent 的 routing 分流
const session = await agent.sessions.create({ versionId: version.versionId });

const res = await session.prompt('分析这份日志', {
    onChunk: n => {
        if (
            n.update.sessionUpdate === 'agent_message_chunk' &&
            n.update.content.type === 'text'
        ) {
            process.stdout.write(n.update.content.text);
        }
    },
});
console.log(res.stopReason); // 'end_turn'

await session.disconnect();
```

---

## 2. 通用约定

### 入参 camelCase，出参分两类

入参用 camelCase（`agentName` / `versionId`）。**控制面**出参原样透传云 API 字段名，是 PascalCase；

```ts
const agent = await client.agents.get('agent-xxx');
agent.snapshot.AgentId;   // ✅
agent.snapshot.agentId;   // ❌ 不存在
```

**数据面（ACP）**出参是 camelCase —— `PromptResponse.stopReason`、`SessionNotification` 的
`{ sessionId, update }`。这是协议原生字段名，与控制面不同源。

控制面抓包所见即所得，能直接对照云 API 文档排查。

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

⚠️ **`offset` 必须是 `limit` 的整数倍**，即落在页边界上，否则抛
`ValidationError`：

```ts
await client.agents.list({ offset: 30, limit: 20 }); // 抛 ValidationError
await client.agents.list({ offset: 40, limit: 20 }); // 正常
```

服务端对非页边界的偏移返回错误，SDK 提前拦掉，省一次必然失败的往返。
省略 `limit` 时按默认的 20 校验边界。按 `MAX_PAGE_LIMIT` 等固定步长翻页
天然满足该约束。

### 排序

`agents.list()` / `sessions.list()` 支持排序，两者的 `sortBy` 取值不同源：

```ts
type SortDirection = 'ASC' | 'DESC';               // 默认 DESC

type AgentSortBy   = 'created_at' | 'updated_at';  // 仅支持这两个取值
type SessionSortBy = 'CREATED_AT' | 'UPDATED_AT' | 'LAST_ACTIVE_AT';  // 大写枚举
```

不在取值范围内的 `sortBy` 会被服务端忽略并回落默认排序，不报错。

### 过滤

```ts
interface Filter {
    name: string;
    values: string[];
    /** 完全匹配；缺省走大小写不敏感的子串匹配 */
    exactMatch?: boolean;
}
```

多个 `Filter` 之间是 AND，同一 `Filter` 内多个 `values` 是 OR。

> ⚠️ `name` 拼错时服务端**静默返回空列表**而非报错。查不到数据先核对 filter 名。

### 逐请求选项

**控制面**方法的入参类型（`CreateAgentOpts` / `UpdateAgentOpts` / `PageOpts` 等）都继承 `RequestOpts`，
最后一个位置参数也可直接传一个 `RequestOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `timeout` | `number` | 覆盖本次超时（毫秒） |
| `signal` | `AbortSignal` | 外部取消 |
| `headers` | `Record<string, string>` | 追加请求头（如 `traceparent`），不覆盖签名头 |

> 例外：**数据面**的 `connect(ConnectOpts)` 与 `prompt(..., PromptOpts)` **不继承** `RequestOpts` ——
> ACP 是长连接，超时/取消语义与控制面 HTTP 请求不同，各有独立入参（见 §7）。

### 不做自动重试

请求失败**直接抛异常**。因为 `Create*` 类接口非幂等且无 `ClientToken`，重试 `agent.sessions.create()` 会重复拉起沙箱并**产生真实费用**。

异常上的 `retryable` 仅作信息提示。

例外是 **ACP 断线自动重连**（断点续传，**不重放 prompt**）—— 那是连接层恢复，与请求重试无关。

---

## 3. ManagedAgentClient

### `new ManagedAgentClient(opts?)`

**入参** `ClientOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `credentials` | `{ secretId?: string; secretKey?: string }` | 读环境变量 | 省略则读 `TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY` |
| `region` | `string` | `'ap-beijing'` | 地域 |
| `endpoint` | `string` | `'workbuddyenterprise.ap-beijing.tencentcloudapi.com'` | 接入点域名（不含协议） |
| `apiVersion` | `string` | `'2026-07-09'` | 云 API 版本号 |
| `timeout` | `number` | `30000` | 单请求超时（毫秒） |
| `language` | `'zh-CN' \| 'en-US'` | `'zh-CN'` | 服务端错误信息语言 |
| `proxy` | `string` | — | HTTP 代理，如 `http://127.0.0.1:12639` |
| `logger` | `LoggerOpts` | 控制台开启（`warn`） | 日志配置，见 [§12 日志](#日志)。`{ enable: false }` 关闭控制台；文件日志需单独配置。 |
| `fetch` | `typeof fetch` | 全局 | 仅作用于 ACP 数据面 |
| `telemetry` | `TelemetryOpts` | 上报开启（正式环境） | 云端任务事件上报，见 [§12 上报](#上报)。`{ enabled: false }` 关闭 |

**出参**：`ManagedAgentClient` 实例。缺少凭证时抛 `AuthError`。

### 实例属性

| 属性 | 类型 | 说明 |
|------|------|------|
| `region` | `string` | 当前地域 |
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

**入参** `PageOpts & { filters?: Filter[] }`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `offset` | `number` | 起始偏移，默认 0 |
| `limit` | `number` | 每页条数，默认 20，**上限 100**（超限抛 `ValidationError`） |
| `filters` | `Filter[]` | 过滤条件 |

**出参**：`Promise<Page<BuiltinModel>>`

`BuiltinModel`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `ModelId` | `string?` | **传给 `create`/`versions.create` 的 `model`** |
| `Name` | `string?` | 展示名 |
| `Vendor` | `string?` | 厂商 |
| `MaxInputTokens` / `MaxOutputTokens` | `number?` | 上下文/输出上限 |
| `SupportsToolCall` | `boolean?` | 是否支持工具调用 |
| `SupportsImages` | `boolean?` | 是否支持图像输入。⚠️ **仅表示服务端声明支持** —— 实测部分模型收到 image block 后仍回复「没有看到图片」，选型见 [§7 多模态输入](#多模态输入) |
| `Tags` / `Clients` | `string[]?` | 标签 / 适用客户端 |
| `Status` | `string?` | **仅 `ENABLED` 可用**（大写枚举） |
| `AgentCount` | `number?` | 本企业内绑定该模型的 Agent 数 |
| `ServiceEndpoint` | `string?` | 模型服务接入点 |
| `DescriptionZh` / `DescriptionEn` | `string?` | 描述 |

内置模型数量很少（平台级），一页即可取完，故只提供 `list()`。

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
| `connectorIds` | `string[]` | | 绑定的连接器 ID；服务端据此在 `default` 版本的 manifest 里写入 `mcp_servers` 条目，因此 `manifest` 里不应自带这些条目。⚠️ **非空时必须同时提供 `manifest`** —— 缺 manifest 服务端返回 `InvalidParameter`，SDK 本地提前拦截抛 `ValidationError` |
| `accountId` | `string` | | 绑定的 OneID 企业账号 ID。**创建时确定、之后不可变**（服务端无换绑接口）；必须是当前 Uin 在企业授权表中已授权的租户 |

**出参**：`Promise<Agent>`

服务端会自动创建唯一的 `default` 版本承载 manifest。

> ⚠️ 非幂等：重复调用会创建多个同名 Agent。

### `client.agents.get(agentId, opts?)`

**入参**

| 参数 | 类型 | 必填 |
|------|------|------|
| `agentId` | `string` | ✅ |
| `opts` | `RequestOpts` | |

**出参**：`Promise<Agent>`，快照含完整 `AgentInfo`（`RoutingSet` / `A2A*` 齐全）。

### `client.agents.list(opts?)`

**入参**：`PageOpts & SortOpts<AgentSortBy> & { filters?: Filter[] }`

| 字段 | 类型 | 默认 |
|------|------|------|
| `offset` | `number` | `0` |
| `limit` | `number` | `20`（上限 100） |
| `filters` | `Filter[]` | — |
| `sortBy` | `'created_at' \| 'updated_at'` | 服务端默认（创建时间倒序） |
| `sortDirection` | `'ASC' \| 'DESC'` | `DESC` |

可用 filter 名：`AgentName`（子串匹配）/ `Model`（精确匹配，命中「最新版本引用该模型」的 Agent）。

**出参**：`Promise<Page<AgentListItem>>`

`AgentListItem` 对齐服务端列表出参 `AgentItem`（不含 `RoutingSet` / `A2AConfig` /
`ActiveSessionCount`，需要这些字段用 `agents.get(id)`）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `AgentId` | `string?` | |
| `AgentName` | `string?` | |
| `Description` | `string?` | |
| `AvatarUrl` | `string?` | |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |
| `A2AEnabled` | `boolean?` | 恒回显，「未开启」= `false` 而非缺省 |
| `A2AEndpoint` | `string?` | 对外 A2A card 发现地址（已注册时） |
| `A2AStatus` | `string?` | `DRAFT` / `REGISTERED` / `DISABLED` / `NONE` / `UNKNOWN` |
| `PublicApiEnabled` | `boolean?` | 公网链接访问开关，恒回显 |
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

| 属性 | 类型 | 说明 |
|------|------|------|
| `agentId` | `string` | |
| `agentName` | `string` | |
| `snapshot` | `AgentInfo` | 完整快照，不发请求 |
| `routing` | `RoutingItem[]` | 未配置路由时为 `[]` |
| `versions` | — | §5 |
| `sessions` | — | §6.2 |
| `a2a` | — | §8 |
| `externalAgents` | `AgentExternalAgents` | §9.1 |

`snapshot` 在 `update` / `updateRouting` / `a2a.update` 成功后自动刷新。

### `agent.update(opts)`

**入参** `UpdateAgentOpts`（局部更新，只传要改的字段）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `agentName` | `string` | 2~20 字符 |
| `description` | `string` | |
| `avatarUrl` | `string` | |

三个字段全缺省时 SDK **本地**抛 `ValidationError`（服务端
`InvalidParameter.NoUpdatableField`），不发请求。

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
- **禁止空数组** —— 服务端拒绝空 routing 全量下线（`InvalidParameter.RoutingRequired`）。
  要下线 Agent 请用 `agent.delete()`

违反时抛 `ValidationError`，不发请求。

**出参**：`Promise<AgentInfo>`

> `VersionId` 是字符串而非 number —— 19 位雪花 ID 超 `Number.MAX_SAFE_INTEGER`，裸数字会在 `JSON.parse` 阶段丢精度。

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
| `model` | `string` | | 同 §4.0，建议取 `client.models.list()` 的 `ModelId` |
| `manifest` | `Record<string, unknown> \| string` | ✅ | **服务端必填**，空值抛 `ValidationError` |
| `description` | `string` | | |

**出参**：`Promise<Version>`

> `manifest` 在类型上标可选，是因为 TS 无法表达「完全新建必填 vs 从源派生可选」
> 的差异。要从源版本派生用 `createFromSource()`，那里 manifest 才可选（不传沿用源版本）。
> `versions.create()` 传空 manifest 抛 `ValidationError`。

⚠️ **两个「不继承」要留意**：

1. **没有 `connectorIds` 入参** —— 服务端 `CreateAgentVersion` 不接受连接器，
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

**入参**：`PageOpts & { filters?: Filter[] }`，filters 透传服务端。

**出参**：`Promise<Page<AgentVersionItem>>`

`AgentVersionItem`（服务端集合字段名为 **`AgentVersionSet`**，非 `VersionSet`）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `VersionId` | `string?` | |
| `VersionName` | `string?` | 形如 `default` / `test-3` |
| `Model` | `string?` | |
| `Status` | `string?` | **`DRAFT` / `ENABLED` / `DISABLED`（大写枚举）** |
| `SessionCount` | `number?` | 该版本累计承接的会话总数（只增不减） |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |

### `agent.versions.get(versionId, opts?)`

**入参**：`versionId: string`、`opts?: RequestOpts`
**出参**：`Promise<Version>`，快照含 `Manifest`。

### Version 实例属性

| 属性 | 类型 | 说明 |
|------|------|------|
| `versionId` | `string` | |
| `agentId` | `string` | |
| `versionName` | `string` | |
| `status` | `string \| undefined` | 大写枚举，见下表 |
| `snapshot` | `VersionInfo` | |

**版本状态取值**（大写字符串枚举，CAPI 规范 1.2.2）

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
| `connectorIds` | `string[]`（该版本最终要绑的完整集合，见下）|

`connectorIds` 是**三态**语义：

| 传值 | 含义 |
|---|---|
| 省略 | 本次不改动连接器绑定 |
| `[]` | **解绑全部** |
| `['conn-1']` | 最终只绑 `conn-1`，其余一律解绑 |

服务端按本列表做全量覆盖，会移除本次未出现的网关条目 —— **解绑直接从列表里
去掉即可**，不需要自己改 manifest。用户手写的直连 MCP、A2A 出站条目
`a2a-agents` 不在覆盖范围内，回传 manifest 时原样保留。

**出参**：`Promise<VersionInfo>`

全部字段缺省时抛 `ValidationError`（服务端 `InvalidParameter.NoUpdatableField`）——
`connectorIds` 计入可更新字段，只改连接器是合法诉求。

### 读取 manifest

`Manifest` 是 JSON 字符串 —— 这样 manifest 结构演进无需重新登记云 API，未知字段也不会导致解析报错。

```ts
const v = await agent.versions.get('ver-xxx');
const manifest = JSON.parse(v.snapshot.Manifest ?? '{}');
```

---

## 6. 会话管理

### 6.1 跨 Agent

#### `client.sessions.get(sessionId, opts?)`

**入参**：`sessionId: string`、`opts?: RequestOpts`
**出参**：`Promise<Session>`

返回的会话可直接用于对话 —— 出参含 `EndpointSet`（接入点数组）。

#### `client.sessions.list(opts?)`

**入参**：`PageOpts & SortOpts<SessionSortBy> & { filters?: Filter[] }`

支持的 filter `name`：`SessionId` / `Status` / `AgentId` / `UserId` / `StartTime` + `EndTime`（RFC3339 时间窗口，两项必须成对传入）。
`sortBy` 取值为大写枚举 `CREATED_AT` / `UPDATED_AT` / `LAST_ACTIVE_AT`。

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
| `Source` | `string?` | 大写枚举：`CLOUD` / `CHANNEL` / `SCHEDULED_TASK` / `A2A` |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |

### 6.2 本 Agent

#### `agent.sessions.create(opts?)`

**入参** `CreateSessionOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `versionId` | `string` | 指定版本；不传则按 Agent 的 routing 配置分流 |

**出参**：`Promise<Session>`

服务端出参只含 `SessionId` / `EndpointSet`；快照里的 `AgentId` / `VersionId` 已补齐可直接读。

> ⚠️ **非幂等，且沙箱不会自动回收** —— 每次调用都拉起一个真实沙箱。网络超时后重试前，建议先用 `list()` 确认是否已创建成功。
>
> 服务端**没有**销毁 / 归档会话的接口，也**没有**空闲超时回收机制。`session.disconnect()`
> 只断 ACP 连接，会话与沙箱仍在服务端存活。循环建会话会持续堆积资源 ——
> 应当**复用同一会话**（配置变更用 `migrate()` 热更新，不必重建）。

#### `agent.sessions.list(opts?)`

**入参**：`PageOpts & SortOpts<SessionSortBy> & { filters?: Filter[] }`，
自动收窄到本 Agent。
**出参**：`Promise<Page<SessionItem>>`

### 6.3 Session 实例属性

| 属性 | 类型 | 说明 |
|------|------|------|
| `sessionId` | `string` | |
| `agentId` | `string` | |
| `snapshot` | `SessionInfo` | 不发请求 |
| `connectionState` | `string` | ACP 状态，未建连时 `'CLOSED'` |

### `session.info(opts?)`

拉取最新元数据并合并进快照（合并而非覆盖，避免窄响应清空已知值）。

**入参**：`opts?: RequestOpts`
**出参**：`Promise<SessionInfo>`

| 字段 | 类型 | 说明 |
|------|------|------|
| `SessionId` | `string?` | |
| `SessionName` | `string?` | 会话名称；暂无来源时为空 |
| `Status` | `string?` | |
| `AgentId` | `string?` | |
| `AgentName` | `string?` | |
| `VersionId` | `string?` | 创建时未显式指定（由服务端按 routing 自选）时为空 |
| `VersionName` | `string?` | 版本名（与 `VersionId` 区分） |
| `Creator` | `string?` | 会话发起人用户 ID |
| `Source` | `string?` | `CLOUD` / `CHANNEL` / `SCHEDULED_TASK` / `A2A`（大写枚举） |
| `EndpointSet` | `ChatEndpointItem[]?` | 接入点数组，元素含 `EndpointType`（`PUBLIC` / `PRIVATE`）与 `Url` |
| `CreatedTime` | `string?` | |
| `ModifiedTime` | `string?` | |

> 取接入点地址用 `EndpointSet[0].Url`，**不要手工拼域名** —— Host 模式寻址
> 由服务端下发（`agentId` 编码在接入点地址的子域里）。

### `session.messages(opts?)`

查询对话消息（含 token 用量）。

**入参** `MessageListOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `offset` | `number` | `0` | |
| `limit` | `number` | `100` | **上限 100**，超出抛 `ValidationError` |
| `eventTypes` | `string[]` | — | 按类型过滤，如 `['USER', 'ASSISTANT']` |



**出参**：`Promise<Page<MessageEvent>>`

`MessageEvent` 是判别联合，按 `EventType` 收窄：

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
[§6.5 通知类型](#sessionsubscribelistener)。做计费用 `prompt()` 返回值的 `usage`
（及时）或 `session.messages()`（对账）—— `usage_update` 的 `used` 是上下文
占用，不是本轮消耗。

⚠️ **不是每个 `ASSISTANT` 事件都带 `TokenUsage`。** 一轮对话可能分段输出多个
`ASSISTANT` 事件，服务端只在该轮**正常收尾**时写入，数值是整轮累计。实测一个
11 个 `ASSISTANT` 事件的轮次里只有最后一个带用量：

```
Seq=    4  USER
Seq=  102  ASSISTANT  ✅ TotalTokens=23024      ← 第 1 轮收尾
Seq=  110  USER
Seq=  136  ASSISTANT  ❌ 无                ┐
Seq=  558  ASSISTANT  ❌ 无                │ 同一轮的分段输出
   …（共 9 段）                            │
Seq=11865  ASSISTANT  ❌ 无                ┘
Seq=12335  ASSISTANT  ✅ TotalTokens=113629     ← 第 2 轮收尾，已涵盖上面 9 段
```

所以**按「有没有 `TokenUsage`」筛，等价于按轮次聚合**：

```ts
const page = await session.messages({ limit: 100 });

// ✅ 每个 TokenUsage 代表一个完整轮次
const turns = page.items.flatMap(e => e.Message?.TokenUsage ?? []);
const total = turns.reduce((s, u) => s + (u.TotalTokens ?? 0), 0);
console.log(`${turns.length} 轮，共 ${total} tokens`);
```

```ts
// ❌ 错的：大部分 ASSISTANT 事件没有 TokenUsage
const wrong = page.items
    .filter(e => e.EventType === 'ASSISTANT')
    .map(e => e.Message!.TokenUsage!.TotalTokens);   // 大量 undefined
```

`eventTypes: ['ASSISTANT']` 仍可用来减少传输量，但过滤后**不代表每条都有用量**。

⚠️ **轮次未正常收尾时服务端不写用量** —— 模型反问用户、工具失败、用户取消都属此类：

```
Seq=  4  USER
Seq=129  TOOL       Read/FAILED
Seq=471  ASSISTANT  ❌ 无用量
Seq=472  TOOL       AskUserQuestion/FAILED    ← 轮次没收尾
```

这意味着**求和结果会低于真实消耗**。做计费或配额时必须知悉这一点。

### `session.migrate(versionId, opts?)`

把会话迁移到指定版本，**原沙箱热更新配置** —— `sessionId`、沙箱、已建立的 ACP 连接都不变，用户无感。典型场景是「改完 Agent 配置，让运行中的测试会话立即生效」，不必重建会话丢上下文。

**入参**

| 参数 | 类型 | 必填 |
|------|------|------|
| `versionId` | `string` | ✅ 目标版本 |
| `opts` | `RequestOpts` | |

**出参**：`Promise<SessionInfo>`

服务端约束：

- 目标版本必须属于**同一 Agent**（禁止跨 Agent 迁移）
- 目标版本不能已废弃
- 仅 `ACTIVE` / `IDLE` / `FAILED` 状态可迁移；`MIGRATING` 抛 `ConflictError`

> `FAILED` 也允许迁移 —— 配置写错导致启动失败时，改完可直接救回原会话。

⚠️ **迁移不重建沙箱内已加载的 MCP 连接** —— 把会话从「带连接器」的版本迁到
一个 `mcp_servers` 为空的版本后，原连接器的凭据错误**依旧出现**，尽管
`DescribeAgentSession` 已回显新的 `VersionId`。

所以 `migrate()` 能热更新的是 `model` / `system_prompt` 这类**纯配置**；
**增删连接器必须新建会话**才生效。

---

## 7. 对话（数据面）

数据面走 ACP 协议，调用顺序是 `connect()` → `prompt()`。

一条约束：**接入点地址不得自行拼接** —— 用 `session.snapshot.EndpointSet` 里服务端下发的
`Url`（多地域与私有化部署由服务端决定）。快照里 `EndpointSet` 为空时 `connect()` 抛
`ValidationError`。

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

快照无可用接入点（`EndpointSet` 为空）时抛 `ValidationError`；连接失败抛 `AcpNetworkError`。

### `session.prompt(input, opts?)`

**入参**

| 参数 | 类型 | 说明 |
|------|------|------|
| `input` | `string \| ContentBlock[]` | 字符串等价于单个 text block；传数组支持多模态，见[下节](#多模态输入) |
| `opts.onChunk` | `(n: SessionNotification) => void` | 流式增量回调 |
| `opts.signal` | `AbortSignal` | abort 时向服务端发取消，Promise 以 `name === 'AbortError'` 的 `Error` reject（非导出类，用 `name` 判别而不是 `instanceof`） |
| `opts.onQuestion` | `(req: QuestionRequest, signal: AbortSignal) => Promise<QuestionAnswer>` | Agent 向用户提问时触发，返回用户的回答，见[下节](#向用户提问) |
| `opts.traceId` | `string` | 本轮 trace id（32 位小写 hex，非全 0）；不传时 SDK 自生成，格式不合法抛 `ValidationError` |
| `opts.telemetry` | `TurnTelemetryOpts` | 本轮上报上下文，见 [§12 上报](#上报) |

**出参**：`Promise<PromptResponse>`

| 字段 | 类型 | 说明 |
|------|------|------|
| `stopReason` | `string` | 本轮结束原因，如 `end_turn` |
| `refusal` | `RefusalReason \| undefined` | 仅 `stopReason === 'refusal'` 时可能有值，见下 |
| `traceId` | `string` | 本轮的 W3C trace id；`prompt()` 正常返回时可用于检索服务端链路。请求抛出异常时没有返回值。 |
| `usage` | `UsageInfo \| undefined` | 本轮 token 消耗，服务端下发时有值，见下 |

**`RefusalReason`** —— 被拒的结构化原因。服务端放在 ACP 的 `_meta` 扩展位
（键 `codebuddy.ai/errorMessage`），SDK 解析后透出：

| 字段 | 类型 | 说明 |
|------|------|------|
| `category` | `string?` | 粗分类，实测有 `rate_limit` / `internal`。服务端可能新增取值，**不要穷举匹配** |
| `details` | `string?` | 面向人的完整描述，可直接展示。例：`'429 企业总额度已全部用尽，请联系企业管理员购买加量包。'` |
| `requestId` | `string?` | 服务端请求 ID，报障时带上它 |
| `statusCode` | `number?` | 底层 HTTP 状态码，如 `429` |
| `source` | `string?` | 产生拒绝的上游组件，如 `lamp_agent_pool` |

```ts
const res = await session.prompt('...');
if (res.stopReason === 'refusal') {
    // 每个字段都可能缺失 —— 服务端不保证一定填
    console.error(res.refusal?.category, res.refusal?.details, res.refusal?.requestId);
}
```

> `refusal` **可能为 `undefined`**，即使 `stopReason === 'refusal'` —— 服务端不保证
> 一定给 `_meta`。同一种故障在两侧 SDK 上 `category` 也可能不同（实测见过
> `rate_limit` 与 `internal`），那是服务端行为，按 `details` 判断更可靠。
> SDK 同时会记一条 `warn` 日志，含分类与 `requestId`。

> **回复文本不在返回值里** —— 协议把「流式内容」与「终局结果」分离。两条路径：
> 用 `onChunk` / `subscribe` 收增量，或在本轮结束后调 `session.messages()`
> 按 `EventType === 'ASSISTANT'` 取 `Message.Content`。

**`UsageInfo`** —— 本轮 token 消耗（wire 层实测 2026-10 起服务端下发）。字段
全部可选（服务端按需给）：`inputTokens` / `outputTokens` / `totalTokens` /
`thoughtTokens` / `cachedReadTokens` / `cachedWriteTokens`（缓存命中，计费
折扣依据），以及协议外扩展的 `model`（实际路由的模型，`model: 'auto'` 时才有
意义）与 `requestId`（业务请求 ID，与 `refusal.requestId` 同序列）。

⚠️ `inputTokens` 含注入的 manifest 与系统提示词 —— 一句用户输入对应近 2 万
input token 是正常的，成本预估按这个量级算。

同一会话的并发 `prompt` 会**自动排队**（协议要求同会话不能并发），无需调用方加锁。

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
- 等待用户回答的时间不计入 `cloud_task_stream_idle` 的无响应时长。
- 提问请求丢失（下发时 SSE 流正好断开）时，SDK 按同一轮 `AskUserQuestion` 工具调用的输入向用户提问：收到这个工具调用约 1.5 秒后仍没收到提问请求，就用工具调用里的题目调用 `onQuestion`。同一次提问只调用一次 `onQuestion`。协议细节见 [ACP 文档 §4.8.1](../acp/README.md#481-_codebuddyaiquestion)。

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

`resource_link` 的两条硬要求：

- **`uri` 必须是公网可 GET 的 http(s) URL** —— `file://` 与内网地址（SSRF 防护）都不行；
  它是**指针**语义，不是内容载体。
- **单文件上限 100 MiB。**

> 没有「向沙箱上传文件」的接口，文件内容只能走上面两种方式传。

**模型绑在版本上。** 只把 `model` 传给 `agents.create()` 不生效，沙箱仍用服务端默认模型。
要用指定模型必须在 `versions.create({ model })` 上传，再用该版本建会话。

### `session.subscribe(listener)`

**入参**：`listener: (n: SessionNotification) => void`
**出参**：`() => void`（退订函数）

要求**先 `connect()`**，否则抛 `ValidationError`。

Listener 收到 `SessionNotification` 原样（`{ sessionId, update, _meta? }`），不聚合、不改造。适合「一次建连、长期消费」；单轮对话用 `prompt({ onChunk })` 更简单。

`update.sessionUpdate` 的取值（可直接 `switch` 收窄类型）：

| 取值 | 含义 |
|------|------|
| `agent_message_chunk` | Assistant 回复增量 |
| `agent_thought_chunk` | Assistant 思考过程增量 |
| `user_message_chunk` | 用户消息回显 |
| `tool_call` | 工具调用开始 |
| `tool_call_update` | 工具调用状态更新 |
| `plan` / `plan_update` / `plan_removed` | 计划事件 |
| `available_commands_update` | 可用命令变化 |
| `current_mode_update` | 当前模式变化 |
| `config_option_update` | 配置项变化 |
| `session_info_update` | 会话信息变化 |
| `usage_update` | 上下文水位更新 |

`usage_update` 的字段（协议 + 服务端扩展，wire 层实测 2026-10）：

| 字段 | 含义 |
|------|------|
| `used` | **当前上下文占用的 token**，不是本轮消耗 |
| `size` | 上下文窗口总大小 |
| `cost` | 会话累计成本（`amount` + `currency`），可选 |
| `inputTokens` / `outputTokens` | 本轮输入 / 输出（服务端扩展） |
| `cachedReadTokens` / `cachedWriteTokens` | 缓存读 / 写命中（服务端扩展） |
| `model` | 实际路由的模型（服务端扩展） |

拿它做水位提示（`used / size`）是合适的；**做计费统计用 `prompt()` 返回值的
`usage`**，见 [§6.3 读 token 用量](#sessionmessagesopts)。

> `used`（水位）与 `inputTokens`（本轮）数值一致是正常的 —— 语义不同：
> 前者是累计视角，后者是本轮视角。

> 上游 TS 类型只声明协议字段（`used` / `size` / `cost`）。服务端扩展字段
> 运行时在，类型上要经 SDK 的 `readUsageUpdate(notification)` helper 读取；
> 直接属性访问会编译报错。

订阅者抛异常不影响其他订阅者。

### `session.cancel()`

**入参**：无
**出参**：`Promise<void>`

取消进行中的对话。幂等，未建连时为空操作。

行为：

| 观察点 | 实际 |
|------|------|
| 是否真的停止 | ✅ 调用后不再产生新的 `agent_message_chunk` |
| `cancel()` 自身耗时 | ~2s，**不是立即返回** |
| `prompt` 的 `stopReason` | **`end_turn`**，不是 `cancelled` |

⚠️ **别用 `stopReason === 'cancelled'` 判断是否取消成功** —— 服务端当前回的是
`end_turn`，与正常结束无法区分。要判断只能靠调用方自己的标记（例如在调
`cancel()` 前置一个 flag），或比较 `cancel()` 前后收到的 chunk 数。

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

### `agent.a2a.get()`

**同步方法，不发请求** —— 从 Agent 快照读取。

**入参**：无

**出参**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `A2AEnabled` | `boolean?` | 配置里的**声明** |
| `A2APublicRef` | `string?` | 对外 handle，已注册时非空 |
| `A2AEndpoint` | `string?` | 对外 card 发现地址，已注册时非空 |
| `A2AStatus` | `string?` | `DRAFT` / `REGISTERED` / `DISABLED` / `NONE` / `UNKNOWN`（大写枚举） |

`A2AEnabled` 与 `A2AStatus` **不同源**：前者是你在配置里的声明，后者是注册中心里 card 的真实状态。注册由 `a2a.update()` / `a2a.enable()` 的开关**直接触发**，不需要发布版本 —— 开启后一次调用即 `REGISTERED` 并分配 `A2AEndpoint`。

状态流转：

| 时机 | `A2AEnabled` | `A2AStatus` |
|------|------|------|
| 从未开启 | `false` | `NONE` |
| `enable()` 后 | `true` | `REGISTERED` |
| `disable()` 后 | `false` | `DISABLED` |

`NONE`（从未注册）与 `DISABLED`（注册过又关掉）语义不同；`UNKNOWN` 表示注册中心查询失败。
`A2APublicRef` / `A2AEndpoint` 一旦分配即长期保留，停用后仍回显 —— **判断能否对外调用要看 `A2AStatus`，不能看 `A2AEndpoint` 是否非空**。

> 四个 `A2A*` 字段收在 **`AgentInfo.A2AConfig`** 嵌套结构里，
> 直读 `info.A2AEnabled` 会得到 `undefined`；用 `agent.a2a.get()` 读取。

> 技能清单不在此返回。读 skills 需 `agent.versions.get(id)` 后解析 `Manifest` 里的 `a2a.skills`。

### `agent.a2a.update(opts)`

**入参** `UpdateA2AOpts`：

| 字段 | 类型 | 语义 |
|------|------|------|
| `enabled` | `boolean` | **省略 = 不修改** |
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

### `agent.a2a.enable(opts?)` / `agent.a2a.disable(opts?)`

语法糖。

| 方法 | 入参 | 出参 |
|------|------|------|
| `enable` | `{ skills?: A2ASkill[] } & RequestOpts` | `Promise<AgentInfo>` |
| `disable` | `RequestOpts` | `Promise<AgentInfo>`（保留已宣告的技能） |

---

## 9. A2A Outbound

让自己的 Agent 调用外部 A2A Agent。**入口只有一个**：`agent.externalAgents`。

> **外部 Agent 从哪来** —— 它们由 **Agent Registry** 注册与管理，SDK 不提供注册入口
> （控制台同样不提供）。SDK 负责的是「把已注册的外部 Agent 绑到自己的 Agent 上」这层。
> 因此查询列出的是**企业内已注册**的 A2A Agent；新接入的外部 Agent 若不在列表里，
> 说明它还没在 Registry 注册完成。
>
> 对应地，SDK **不暴露注销**（`UnregisterExternalAgent`）：注销是租户级破坏性操作，
> 会连带删除该租户下**所有** Agent 对它的绑定且不可逆。既然注册不归 SDK 管，
> 就不该给出一个无法自行恢复的注销。要注销请到 Agent Registry 操作。

### 9.1 `agent.externalAgents`

| 方法 | 入参 | 出参 |
|------|------|------|
| `bind(a2aAgentId, opts?)` | `string`、`BindExternalAgentOpts?` | `Promise<{ bindingId: string; status: string }>` |
| `unbind(bindingId, opts?)` | `string`、`UnbindExternalAgentOpts?` | `Promise<{ status: string }>` |
| `list(opts?)` | `ListExternalAgentsOpts?` | `Promise<Page<ExternalAgentInfo>>`（默认 `bound='BOUND'`） |
| `get(a2aAgentId, opts?)` | `string`、`RequestOpts?` | `Promise<ExternalAgentInfo>` |

#### 怎么找「可以绑定」的外部 Agent

用 `list()` 的 `UNBOUND` 视图 —— 三种视图共用同一个 `DescribeExternalAgentList`：

| `bound` | 含义 |
|---------|------|
| `'BOUND'`（默认） | 已绑定到本 Agent 的 |
| `'UNBOUND'` | **尚未绑定的 —— 从这里挑一个喂给 `bind()`** |
| `'ALL'` | 不下发 filter、走服务端缺省，实测返回两者全集 |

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

⚠️ **务必带 `versionId`** —— 绑定按 `(AgentId, VersionId)` 存储，不传则服务端按
初始版本判断：已绑到**其它版本**的条目会照样出现在 `UNBOUND` 结果里（总数不变），
拿去重复 `bind()` 属于服务端未定义行为。

> 服务端会**排除 Agent 自身**（即便自己已开启 A2A 并注册过，也不出现在可选列表里）。

⚠️ **`get()` 只能查到落在初始版本的绑定** —— 服务端 `DescribeExternalAgent`
**不接受 `VersionId`**（传了报 `UnknownParameter`），固定按初始版本查。绑到其他版本的
条目调 `get()` 会抛：

```
NotFoundError: external agent not bound to this agent   // ResourceNotFound.ExternalAgent
```

这个报错**不代表绑定失败** —— 用 `list({ bound: 'BOUND', versionId })` 仍能查到。
要查非初始版本的绑定详情，只能走 `list()` 后自行筛选 `A2AAgentId`。

`BindExternalAgentOpts` / `UnbindExternalAgentOpts` / `ListExternalAgentsOpts` 的
公共字段 `versionId`：指定绑定落在父 Agent 的哪个版本，**缺省落在当前编辑版本**。
绑定按 `(AgentId, VersionId)` 存储 —— 要绑到其他版本上必须显式传 `versionId`，
缺省会落进初始版本，读起来像没绑上。

⚠️ **`unbind()` 必须传与 `bind()` 相同的 `versionId`** —— 它按
`(AgentId, BindingId, VersionId)` 定位。三种情况都抛同一个
`NotFoundError`（`ResourceNotFound.ExternalAgent`，`retryable: false`），
**无法从错误区分是哪种**：

| 情况 | 结果 |
|------|------|
| 重复解绑（已解过） | `NotFoundError` —— **不幂等** |
| `bindingId` 不存在 | `NotFoundError` |
| 绑在 test-1 却省略 `versionId` | `NotFoundError` |

所以解绑前用 `list({ bound: 'BOUND', versionId })` 确认状态，别靠捕异常判断。

`ListExternalAgentsOpts` 额外支持 `bound: 'BOUND' | 'UNBOUND' | 'ALL'`（默认
`BOUND`）：`ALL` 返回全部（已绑定 + 未绑定）。

`ExternalAgentInfo`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `A2AAgentId` | `string?` | 服务端生成 |
| `BindingId` | `string?` | 仅已绑定场景返回 |
| `Name` | `string?` | |
| `Description` | `string?` | |
| `IconUrl` | `string?` | 取自 provider card 的 `iconUrl`；为空可回落首字母头像 |
| `Endpoint` | `string?` | 外部 A2A Server URL |
| `A2AVersion` | `string?` | 外部 card 声明的版本号 |
| `A2ASkillSet` | `A2ASkillItem[]?` | 元素含 `A2ASkillId` / `Name` / `Description` |
| `Bound` | `boolean \| null?` | **仅当该项已绑定到所查版本时回显 `true`**，见下 |

`Bound` 是**真值标记**，不是恒回显的布尔开关：

| 查询方式 | 是否回显 `Bound` |
|------|------|
| `list({ bound: 'BOUND', versionId })` | ✅ 全部为 `true` |
| `list({ bound: 'ALL', versionId })` | 仅已绑定项为 `true`，未绑定项是 `null` |
| `list({ bound: 'UNBOUND', ... })` | ❌ 不回显该 key |
| **任意视图但不传 `versionId`** | ❌ 不回显 |

**判断绑定状态用 `isBound(item)`** —— 别直接写 `if (item.Bound)`，三种形态行为不一致：

```ts
import { isBound } from '@tencent-ai/managed-agent-sdk';

const page = await agent.externalAgents.list({ bound: 'ALL', versionId });
const bound = page.items.filter(isBound);
```

它取 `Bound === true` **或** `BindingId` 非空 —— 服务端这两个字段严格同源（出自
同一次绑定查找），互为印证，而 `BindingId` 是字符串、不受三态困扰。

⚠️ 它**不能区分「未绑定」与「查询时没传 `versionId`」** —— 后者服务端两个字段都
不回显，同样返回 `false`。绑定按 `(AgentId, VersionId)` 存储，查询务必带
`versionId`，否则结果无意义。

凭证不回显。`unbind` 用 `bind` 返回的 `bindingId`。

---

## 10. 目录资源查询（连接器 / 技能 / 专家）

这三类是**平台侧已存在的资源**，只能查询：查到 ID 后回填到 Agent 或版本上。
创建与管理走控制台（服务端也只暴露了只读 Action）。

### 10.0 三者的配置入口互不相同

这是最容易搞错的地方 —— **连接器不进 manifest，技能和专家只能进 manifest**：

| 资源 | 查询 | 配置入口 | 最终落点 |
|---|---|---|---|
| 连接器 | `client.connectors.list()` | `connectorIds`（Action 入参） | manifest 的 `mcp_servers`（由服务端写入） |
| 技能 | `client.skills.list()` | `ManifestBuilder.skills()` | manifest 的 `skills` |
| 专家 | `client.experts.list()` | `ManifestBuilder.experts()` | manifest 的 `experts` |

连接器只传 ID，条目由服务端写入。**自己再往 manifest 里写 `mcp_servers` 会重复**。

⚠️ **连接器凭据失效会硬阻断整个对话** —— 绑一个 `Status: 'ACTIVE'` 但凭据
已失效的连接器后，`prompt()` 不再回答任何问题，只回：

```
连接器 **<slug>** 凭据校验被拒绝，请联系管理员排查。
```

`stopReason` 仍是 `end_turn`，**从协议层看不出失败**。两点要注意：

1. **`ConnectorItem.Status` 不反映凭据可用性** —— `ACTIVE` 只表示连接器本身启用
2. 这与「skill / expert ID 不存在」完全不同 —— 后者静默降级（能力缺失但对话正常），
   连接器凭据失败是**整体阻断**

排查时先摘掉连接器建个新会话对比（`migrate()` 不重建沙箱内 MCP，必须新建会话）。

出参的 `Source`（`BUILTIN`）小写后即 manifest 里的 `type`（`builtin`）。

完整闭环：

```ts
// 1. 查
const skills = await client.skills.list('BUILTIN', { limit: 50 });
const experts = await client.experts.list('BUILTIN');
const connectors = await client.connectors.listActive();

// 2. 配
const agent = await client.agents.create({
    agentName: '运维助手',
    manifest: new ManifestBuilder()
        .systemPrompt('你是运维助手')
        .skills(skills.items.map((s) => ({ type: 'builtin', id: s.SkillId })))
        .experts(experts.items.map((e) => ({ type: 'builtin', id: e.ExpertId })))
        .build(),
    // 连接器走独立入参，不进 manifest
    connectorIds: connectors.items.map((c) => c.ConnectorId),
});
```

### 10.1 `client.connectors.list(opts?)`

`DescribeConnectorList`。归属由云 API 网关注入的 `Uin` 决定，**没有企业 ID 入参**。

**入参** `ListConnectorsOpts`：`offset` / `limit` / `filters` + `RequestOpts`

可用 filter 名：

| name | 匹配 | 取值 |
|---|---|---|
| `Name` | 子串 | 任意字符串 |
| `Status` | 精确 | `ACTIVE` / `DISABLED` |
| `Source` | 精确 | `ENTERPRISE_AGENT` / `ASSISTANT` |

⚠️ 与技能 / 专家不同，连接器域对**未知 filter 名静默忽略**（拼错会拿到未过滤
的全量），而技能 / 专家是直接报错。

**出参** `Page<ConnectorItem>`。`ConnectorItem` 的三个标识不要混用：

| 字段 | 类型 | 说明 |
|---|---|---|
| `ConnectorId` | `string` | 主表 ID，跨版本稳定 —— **配置时用这个** |
| `ConnectorSlug` | `string` | slug，等于 manifest 里 `mcp_servers` 条目的 `name` |
| `ConnectorKey` | `string` | **版本级** key（含 `-v{N}` 后缀），由服务端反推，调用方不应自己拼 |
| `Name` / `Description` / `AvatarUrl` | `string` | |
| `Source` | `ConnectorSource` | `ENTERPRISE_AGENT` / `ASSISTANT` |
| `EnterpriseId` | `string` | 归属企业 ID，回显即调用方主账号 Uin |
| `Type` | `ConnectorType` | `MCP_SERVER` / `A2A` / `API_SERVICE` |
| `ServiceUrl` | `string` | |
| `AuthModes` | `ConnectorAuthMode[]` | `NONE` / `ONEID` / `OAUTH2_IDP` |
| `LatestVersionNo` | `number` | |
| `Status` | `ConnectorStatus` | `ACTIVE` / `DISABLED` |
| `CreatorId` / `CreatedTime` / `ModifiedTime` | `string?` | |

### 10.2 `client.connectors.listActive(opts?)`

等价于自己追加 `filters: [{ name: 'Status', values: ['ACTIVE'] }]`。
`DISABLED` 的连接器绑上去不生效，绝大多数场景要的是这个。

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
const manifest = JSON.parse(String(v.snapshot.Manifest));
manifest.system_prompt = '改点东西';
await v.update({ manifest, connectorIds: ['conn-1'] });
```

服务端只收敛网关形态的连接器条目。自己声明的直连 MCP、A2A 出站条目
`a2a-agents`、形状异常的条目一律原样保留。

想知道「当前绑了哪些」，读 manifest 的 `mcp_servers`：网关条目的 `name`
即连接器的 `ConnectorSlug`，可用 `client.connectors.list()` 反查成 `ConnectorId`。

### 10.4 `client.skills.list(source, opts?)`

`DescribeSkillList`。

**`source` 必填**，且是**数据通路判别而非筛选条件**：

| 取值 | 数据源 | 备注 |
|---|---|---|
| `BUILTIN` | 平台预置库 | |
| `CUSTOM` | 本企业自建库 | |
| `AUTHORIZED` | 跨企业授权库 | 可配 `accountId` / `agentId` 收窄 |

三条通路数据源不同，**一次查不全**，要各查一次再合并。

**入参** `ListSkillsOpts`：`offset` / `limit` / `filters` / `accountId` / `agentId`

可用 filter 名：

| name | 匹配 | 取值 |
|---|---|---|
| `SkillId` | 精确，多值 OR | 技能 ID，**最多 100 个** |
| `Keyword` | 子串，只取首个值 | 搜 `DisplayName` / `Name` / `SkillId` |
| `PublishStatus` | 精确 | `DRAFT` / `PUBLISHED` / `ALL`，仅 `CUSTOM` 有效 |
| `Status` | 精确 | `ENABLED` / `DISABLED` / `ALL` |

三点要注意：**未知 filter 名直接报错**（不像连接器静默忽略）；带 `SkillId` 时
切换为按 ID 批量模式，**分页参数被忽略**；默认口径是**不过滤** —— 草稿与已停用
的技能都会返回，`AUTHORIZED` 例外（服务端强制只返回已发布且启用的）。

**出参** `SkillPage` = `Page<SkillItem>` + `counts?`

| 字段 | 类型 | 说明 |
|---|---|---|
| `SkillId` | `string` | `skill_` 前缀 —— 回填到 `skills()` 的 `id` |
| `Source` | `SkillSource` | |
| `Name` | `string?` | slug，仅 `CUSTOM` 返回 |
| `DisplayName` / `Description` / `Icon` | `string?` | |
| `SkillVersion` | `string?` | `v` 前缀 + 1~3 段数字，如 `v1.0.0` |
| `DownloadUrl` | `string?` | `CUSTOM` / `AUTHORIZED` 为预签名 URL |
| `Enabled` | `boolean` | |

`counts` 为 `SkillCounts`（`Builtin` / `Custom` / `Total`），服务端可能不返回。

### 10.5 `client.experts.list(source, opts?)`

`DescribeExpertList`。

**`source` 必填，且只有 `BUILTIN` / `CUSTOM`** —— 服务端校验白名单**不含
`AUTHORIZED`**（与技能不同），传了会被拒。

**入参** `ListExpertsOpts`：`offset` / `limit` / `filters`（没有 `accountId` / `agentId`）

可用 filter 名：

| name | 匹配 | 取值 |
|---|---|---|
| `ExpertId` | 精确，多值 OR | 专家 ID，**最多 100 个** |
| `Keyword` | 子串，只取首个值 | 搜 `DisplayName` / `Name` / `ExpertId` |
| `PublishStatus` | 精确，**大小写敏感** | `DRAFT` / `PUBLISHED` / `ALL`，仅 `CUSTOM` 有效 |

与技能的三处差异：专家**不支持 `Status`** filter（传了报 `unsupported filter name`）；
`PublishStatus` **大小写敏感**（技能侧做了大写归一，专家侧没做）；未知 filter
名同样直接报错。

**出参** `ExpertPage` = `Page<ExpertItem>` + `counts?`。服务端列表项与详情
**共用同一结构**，故字段比 `SkillItem` 多：

| 字段 | 类型 | 说明 |
|---|---|---|
| `ExpertId` | `string` | `ex_` 前缀，最长 15 字符 |
| `Source` | `ExpertSource` | |
| `Name` | `string?` | slug，仅 `CUSTOM` 返回 |
| `DisplayName` / `Description` / `Icon` | `string?` | |
| `ExpertVersion` | `string?` | **无 `v` 前缀**（默认 `1.0.0`），与技能形态不同 |
| `CategoryId` / `CategoryName` | `string?` | `CategoryName` 仅 `BUILTIN` 返回 |
| `PublishStatus` | `PublishStatus?` | 仅 `CUSTOM` 返回 |
| `Enabled` | `boolean` | |
| `DisabledReason` / `DownloadUrl` / `UpdatedBy` | `string?` | |
| `Status` | `EnabledStatus` | `ENABLED` / `DISABLED` |
| `ZipFileName` / `ZipMd5` / `ZipSha256` | `string?` | |
| `ZipSizeBytes` | `string?` | **字符串序列化的 int64**（规避 JS 精度丢失） |
| `ModifiedTime` | `string?` | |

---

## 11. ManifestBuilder

Manifest 在协议层是 JSON 字符串，本 builder 提供类型化构建。

**仅以下字段会生效**。服务端 `CreateAgent` / `CreateAgentVersion` 按
`pkg/manifest/v2` 的白名单做 typed 解码 —— ⚠️ **白名单外的顶层字段不报错，
而是被静默丢弃**（落库前做一次白名单投影）。所以拼错字段名的表现是
「能力静默失效」而不是 400，比报错更难排查。这正是要用 builder 而非手拼
JSON 的原因。

真正会被服务端拒绝的只有三类：顶层不是 JSON object、已声明字段的**类型**不匹配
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
| `set(key, value)` | `string, unknown` | `metadata.<key>` | 自定义扩展（**落在 metadata**） |
| `toObject()` | — | `Record<string, unknown>` | 未序列化 |
| `build()` | — | `string` | JSON 字符串 |

### 不由 builder 承载的两类配置

manifest 里的 `mcp_servers` 与 `a2a.skills` **由服务端写入**，builder 不提供对应方法。
client 侧自己拼这两个字段会与服务端写入重复。

| manifest 字段 | 正确入口 | 服务端行为 |
|---|---|---|
| `mcp_servers` | `agents.create({ connectorIds })`<br>`version.update({ connectorIds })` | 每个连接器对应一条条目 |
| `a2a.skills` | `agent.a2a.enable({ skills })`<br>`agent.a2a.update({ skills })` | 处理 `ModifyAgentA2AConfig` 时回写 |

### skills / experts —— 引用式

`skills` / `experts` 只接受**引用式对象** `{type,id,version?,auth_enterprise_id?}`，不是裸字符串数组。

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

> 字符串入参缺省落 `custom` —— 与控制台绑定时的兜底一致（自建技能走 enrich 反查）。

### set —— 自定义扩展落在 metadata

顶层字段是封闭集合，**唯一的自由扩展出口是 `metadata`**（不做结构校验）。
故 `set(key, value)` 统一写入 `metadata.<key>`，而非顶层。

```ts
.set('welcome_message', '你好')           // → metadata.welcome_message
.set('suggested_questions', ['a', 'b'])   // → metadata.suggested_questions
```

> 控制台前端也只用 `metadata` 做扩展（如开场白、推荐问题）。`version` 是保留字段，`set('version', ...)` 会被拒绝。

### 校验

`toObject()` / `build()` 要求至少有 `systemPrompt` 或一个 skill，否则抛 `ValidationError`。
`build()` 会校验上述字段约束（skill 类型取值、authorized 必填 `auth_enterprise_id` 等），不合法时抛 `ValidationError`。

产出结构用 snake_case（`system_prompt` / `auth_enterprise_id`），
`version` 固定为 `MANIFEST_VERSION`（`'2.0'`）。

---

## 12. 错误处理

全部继承 `CloudAgentError`。`CapiError` 及其子类携带 `capiCode`（服务端错误码）、`requestId`、`message`。

| 类 | HTTP | `type` | 典型场景 |
|----|------|--------|---------|
| `InvalidRequestError` | 400 | `invalid_request` | 参数不合法 |
| `AuthError` | 401 | `authentication_error` | 鉴权失败 |
| `PermissionDeniedError` | 403 | `permission_denied` | 有身份但无权限、服务未开通 |
| `NotFoundError` | 404 | `not_found` | 资源不存在或不属于当前租户 |
| `ConflictError` | 409 | `conflict` | 资源状态冲突 |
| `RateLimitError` | 429 | `rate_limit` | 频控或配额 |
| `ServerError` | 500 | `server_error` | 服务端内部错误 |
| `ServiceUnavailableError` | 503 | `service_unavailable` | 依赖不可用 |
| `NetworkError` | — | `service_unavailable` | 传输层失败，**无 `capiCode`** |
| `TimeoutError` | — | — | 请求超时 |
| `ValidationError` | — | — | 本地校验失败，**未发请求** |
| `AcpNetworkError` | — | — | ACP 建连失败或长连接中断，`session.connect()` 抛出 |
| `AcpAuthError` | 401 / 403 | — | ACP 数据面鉴权失败，**不重试**，见下 |
| `AcpProtocolError` | — | — | ACP 报文不合规、方法不支持、响应形状异常 |

`AcpNetworkError` / `AcpAuthError` / `AcpProtocolError` 继承 `CloudAgentError` 而不是 `CapiError` ——
它们是会话长连接层的错误，与「控制面请求可能未到达服务端」的 `NetworkError` 是两件事，
`instanceof NetworkError` 捕不到它们。

`retryable` 为 `true` 的仅 `rate_limit` / `server_error` / `service_unavailable`，**它只是提示，不会自动重试**。

### `AcpAuthError` 与 `AcpNetworkError` 的处置相反

同为建连失败，但方向相反：网络抖动该重连，鉴权失败重连多少次都一样。所以
连接层遇到 401 / 403 会**立即停止重试**并抛 `AcpAuthError`，而不是耗到握手超时
再报一个「网络失败」——那样服务端给的拒绝理由就全丢了。

异常上带着排障需要的一切：

```ts
import { AcpAuthError } from '@tencent-ai/managed-agent-sdk';

try {
    await session.connect();
} catch (e) {
    if (e instanceof AcpAuthError) {
        console.error(e.httpStatus); // 401
        console.error(e.requestId);  // 服务端 x-request-id，贴给服务端可直接定位
        console.error(e.message);    // 含服务端响应原文
        return;                      // 重试无意义
    }
    throw e;                         // AcpNetworkError 等交给上层决定是否重连
}
```

`requestId` 取自响应头 `x-request-id`，`message` 带服务端响应体原文 —— 这两样
一起贴给服务端团队就能定位，不需要再复现。

### `NetworkError` 要特别对待

它意味着**无法判断服务端是否已执行**。重试非幂等操作（创建 Agent / 版本 / 会话）前，应先调对应的查询接口确认状态。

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
        file: {                 // 落盘。传了即开启，与控制台互不影响
            level: 'debug',     // 文件记全量
        },
    },
});
```

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `enable` | `boolean` | `true` | 控制台日志开关；`false` 显式关闭 |
| `level` | `LogLevel` | `'warn'` | 控制台级别；`debug` 会输出**已脱敏**的请求参数 |
| `sink` | `Logger` | 内置 `console` | 输出目标，兼容 pino / winston |
| `file` | `LogFileOpts` | — | 落盘配置，见下；传了即开启 |

`LogFileOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `dir` | `string` | `cwd/.wma-log` | 落盘目录；建不起来时回退系统临时目录，开启提示给出真实路径 |
| `filename` | `string` | `'sdk-debug'` | 文件名（不含扩展名） |
| `level` | `LogLevel` | `'debug'` | 文件级别，独立于控制台 |
| `maxBytes` | `number` | `10 MB` | 单文件上限，超过即轮转 |
| `maxFiles` | `number` | `3` | 归档保留数（磁盘上限约 `maxBytes × (maxFiles + 1)`） |
| `retentionDays` | `number` | `7` | 归档保留天数，`0` 不按时间清理 |
| `flushMs` | `number` | `1000` | 缓冲刷盘间隔 |

文件带环境头（SDK 版本、运行时、地域、端点、超时），每行带时间戳与级别；
`AKID` / `Bearer` / `secret_key` 类凭据写盘前被遮蔽，内网地址不遮（定位根因要用）。
进程退出时自动刷干缓冲；也可手动 `client.closeLogFile()`。跨运行追加，
头部（pid 与开始时间）即会话分界。

控制面与数据面（ACP）共用这一组配置：

| 级别 | 覆盖内容 |
|------|---------|
| `error` | ACP 鉴权失败（401/403，不重试）、换票返回空 `AccessToken` |
| `warn` | 重连耗尽、心跳超时、换票失败后回退旧票、丢弃非法报文、token 缓存作废、服务端未返回 `ExpiresIn` 时的兜底估算 |
| `debug` | 建连 / 断开 / 重连退避时长、SSE 流结束、控制面请求参数（已脱敏）、token 缓存命中 / 换新 / 并发合并 |

日志按层带固定前缀，两侧一致，可用同一套关键词检索：

| 前缀 | 层 |
|------|---|
| `[capi <traceId>]` | 控制面云 API 调用。记录完整 `X-TC-TraceId`（包括调用方传入的值），请求 / 响应 / 错误三条日志共用，便于服务端定位 |
| `[session <sessionId>]` | 每轮 prompt 的开始、结束或失败日志带完整 `traceId`；失败时只记错误类型，不记录对话正文 |
| `[auth]` | OneID 换票（缓存、临期刷新、并发合并、作废） |
| `[acp-transport conn=<id>]` | 数据面传输，带连接 ID |

> **ACP 日志只记元信息**（连接 ID、字节数、重连次数、错误类型），
> **不记报文内容** —— SSE 帧里有用户对话正文，写进日志等于把用户输入落到
> 你的日志系统里。需要看报文请在自己的 `onChunk` / `subscribe` 里处理。

### 日志脱敏

`logLevel: 'debug'` 会打印控制面请求参数，其中这些字段被递归遮蔽为 `***`（大小写不敏感，递归 4 层）：

`secretId`、`secretKey`、`token`、`password`、`apiKey`、`secret`、`credential`、`authorization`、`chatToken`、`accessToken`、`manifest`

### 上报

SDK 内置云端任务 E2E 埋点，直接通过 HTTP 上报伽利略，无需额外注入或配置：接入 token 已内置，**默认开启并上报正式环境（`production`）**。上报异步、批量进行，失败静默丢弃，不影响业务调用。

```ts
const client = new ManagedAgentClient(); // 默认即开启上报

await session.prompt('...', {
    traceId,                    // 可选：业务在点击发送时生成的 trace
    telemetry: { clickTimeMs }, // 可选：点击时刻，用于计算端到端耗时
});

// 显式关闭
new ManagedAgentClient({ telemetry: { enabled: false } });
```

`TelemetryOpts`（`ClientOpts.telemetry`）：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `enabled` | `boolean` | `true` | 上报开关；`false` 显式关闭 |
| `env` | `string` | `'production'` | 上报环境；只有 `'production'` 进入正式环境，其余值进入测试环境。仅 SDK 自身的 e2e 联调设为 `'development'`，业务无需配置 |
| `uid` | `string` | `''` | 用户标识，写入批次信息 `uid` |
| `appVersion` | `string` | SDK 版本 | 写入事件字段 `appVersion` 与批次信息 `version` |
| `entrySource` | `string` | `'wma_sdk_node'` | 入口来源，可被单轮配置覆盖 |
| `fetch` | `typeof fetch` | 全局 | 替换上报请求使用的 `fetch` |

`TurnTelemetryOpts`（`session.prompt()` 的 `opts.telemetry`）：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `clickTimeMs` | `number` | `prompt()` 调用时刻 | 用户点击发送的时刻（epoch 毫秒），用于计算 `e2e_duration_ms` |
| `entrySource` | `string` | 客户端配置 | 覆盖本轮入口来源 |
| `scene` | `string` | 自动判定 | 新建会话首轮为 `new`，后续轮次及恢复的会话为 `continue` |
| `model` | `string` | 服务端返回的模型 | 发起本轮使用的模型；`auto` 原样上报，不被服务端返回的模型覆盖 |

SDK 自动上报以下事件：

| 事件 | 触发时机 | 专有字段 |
|------|---------|---------|
| `cloud_task_query_send` | 实际发送 `prompt` 前 | `sandbox_connect_duration_ms`（仅本轮发生建连时） |
| `cloud_task_first_token` | 收到第一个非空回复片段 | `ttft_ms` |
| `cloud_task_stream_idle` | 连续 2 分钟无响应数据（等待用户回答提问的时间不计入），每轮最多一次 | — |
| `cloud_task_turn_complete` | 本轮成功、取消或失败结束 | `status`、`finish_reason`、`turn_duration_ms`、`e2e_duration_ms`、`error_code`、`http_status_code` |
| `cloud_task_acp_post` | 每次 ACP POST 完成或失败 | `acp_method`、`duration_ms`、`http_status_code`、`error_code` |
| `cloud_task_acp_sse_connect` | 每次 ACP SSE 建连或重连 | `duration_ms`、`http_status_code`、`reconnect`、`error_code` |

`cloud_task_click_send` 与页面离开等业务终态由业务方自行上报。

每条事件都带公共字段：

| 字段 | 说明 |
|------|------|
| `trace` | 本轮完整 `traceId`，与 `PromptResponse.traceId` 一致 |
| `event_time_ms` | 事件发生时刻 |
| `event_schema_version` | 当前为 `1.0.0` |
| `appVersion` | 默认 SDK 版本 |
| `os` | 仅 macOS / Windows 上报，取值 `macos` / `windows` |
| `entry_source` | 默认 `wma_sdk_node`（Python SDK 为 `wma_sdk_python`） |
| `scene` | `new` / `continue`，见上 |
| `model` | 优先使用发起本轮时指定的模型；未指定时在服务端返回前省略，返回后加入后续事件 |
| `conversation_id` | 会话 ID |

批次信息另含 `uid`、`version`、`aid`、`env`、`platform`，扩展信息含 `sdk: 'node'` 与 `sdk_version`。`aid` 是主机名与用户名的哈希，不上报原值。

> **不上报对话内容** —— 用户输入、模型回复、图片、异常消息、拒绝详情与响应正文
> 都不会发送。`error_code` 只发送受控类别，其他错误统一记为 `unknown`；不发送 `mode`。

事件每满 20 条或每 2 秒发送一批，单次请求 5 秒超时；网络长时间不可用时队列最多保留
1000 条，超出丢弃最旧的。`client.close()` 等待队列发送完毕并关闭文件日志，进程正常
退出前也会尝试发送剩余事件；会话数据面连接需单独关闭。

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
| `SkillItem` / `SkillCounts` | 见 §10.3 |
| `ExpertItem` / `ExpertCounts` | 见 §10.5 |
| `RoutingItem` | `VersionId`（string）`Weight`（number） |
| `PromptResponse` | 仅 `stopReason`（数据面 camelCase） |
| `SessionNotification` | `{ sessionId, update, _meta? }`（数据面 camelCase） |
| `ContentBlock` | `TextContent` / `ImageContent` / `ResourceLink` 的联合，见 §7 |

两个易错点：

- `ActiveSessionCount` 缺省表示**服务端未统计，不等于 0**
- `RoutingSet` 空路由时是 `[]` 而非缺省 —— 「未配置路由」与「字段缺失」语义不同

### 枚举

| 类型 | 取值 |
|------|------|
| `VersionStatus` | `'DRAFT'` / `'ENABLED'` / `'DISABLED'`（大写枚举，CAPI 规范 1.2.2） |
| `SessionStatus` | `'CREATING'` / `'ACTIVE'` / `'IDLE'` / `'MIGRATING'` / `'FAILED'` / `'ARCHIVED'` |
| `SessionSource` | `'CLOUD'` / `'CHANNEL'` / `'SCHEDULED_TASK'` / `'A2A'`（大写枚举，CAPI 规范 1.2.2） |
| `A2AStatus` | `'DRAFT'` / `'REGISTERED'` / `'DISABLED'` / `'NONE'` / `'UNKNOWN'`（大写枚举，CAPI 规范 1.2.2） |
| `MessageEventType` | `'USER'` / `'ASSISTANT'` / `'TOOL'` |
| `ToolCallStatus` | `'PENDING'` / `'IN_PROGRESS'` / `'SUCCEEDED'` / `'FAILED'` |
| `CapiErrorType` | `'invalid_request'` / `'authentication_error'` / `'permission_denied'` / `'not_found'` / `'conflict'` / `'rate_limit'` / `'server_error'` / `'service_unavailable'` |
| `AcpConnectionState` | `'INITIAL'` / `'CONNECTING'` / `'OPEN'` / `'CLOSING'` / `'CLOSED'` |
| `SortDirection` | `'ASC'` / `'DESC'` |
| `AgentSortBy` | `'created_at'` / `'updated_at'`（仅支持这两个取值） |
| `SessionSortBy` | `'CREATED_AT'` / `'UPDATED_AT'` / `'LAST_ACTIVE_AT'`（大写枚举） |
| `SkillSource`（入参） | `'BUILTIN'` / `'CUSTOM'` / `'AUTHORIZED'` |
| `ExpertSource`（入参） | `'BUILTIN'` / `'CUSTOM'`（**无 `AUTHORIZED`**） |
| `PublishStatus` | `'DRAFT'` / `'PUBLISHED'` |
| `EnabledStatus` | `'ENABLED'` / `'DISABLED'` |
| `ConnectorStatus` | `'ACTIVE'` / `'DISABLED'` |
| `ConnectorSource` | `'ENTERPRISE_AGENT'` / `'ASSISTANT'` |
| `ConnectorType` | `'MCP_SERVER'` / `'A2A'` / `'API_SERVICE'` |
| `ConnectorAuthMode` | `'NONE'` / `'ONEID'` / `'OAUTH2_IDP'` |

出参枚举在字段声明处一律写成 `Xxx | string`：服务端新增取值时不至于让调用方
类型报错，但仍保留已知取值的自动补全。

`SessionStatus` 有两个易误解的取值：

- **`IDLE` 不代表沙箱已释放** —— 它表示「上一轮对话结束、等待下一轮输入」，
  是秒级翻转的轮次状态，沙箱照常运行。服务端还把 Runtime 级的「休眠」也映射到
  这个值上，**两者无法从 SDK 侧区分**。
- **`ARCHIVED` 无法主动进入** —— 服务端没有归档接口，该状态只在异常路径
  （初始化失败、Runtime 被删）下由服务端写入，不是「正常用完后的终态」。

### 入参类型

`CreateAgentOpts`、`UpdateAgentOpts`、`CreateSessionOpts`、`UpdateA2AOpts`、`CreateVersionOpts`、`CreateVersionFromSourceOpts`、`UpdateVersionOpts`、`BindExternalAgentOpts`、`UnbindExternalAgentOpts`、`ListExternalAgentsOpts`、`MessageListOpts`、`PromptOpts`、`SortOpts`、`A2ASkill`、`BuiltinModel`

向用户提问（见 [§ 向用户提问](#向用户提问)）：`QuestionRequest`、`QuestionItem`、`QuestionOption`、`QuestionAnswer`

目录资源查询：`ListConnectorsOpts`、`ListSkillsOpts`、`ListExpertsOpts`、`SkillPage`、`ExpertPage`、`StripGatewayMcpResult`、`GatewayMcpEntry`

ManifestBuilder 相关：`ManifestSkillRef`、`ManifestExpertRef`、`ManifestRefType`、`SkillRefInput`、`ExpertRefInput`

### 配置类型

`ClientOpts`、`RequestOpts`、`PageOpts`、`ConnectOpts`、`Credentials`、`Filter`、`Page<T>`、`Logger`、`LogLevel`、`ChatCredentialProvider`、`NotificationListener`

> `ConnectOpts` / `PromptOpts` 不继承 `RequestOpts`（数据面入参独立，见 §2）。
> `ChatCredentialProvider` 是接口 —— 自定义鉴权时实现它（默认实现 `OneIdCredentialProvider`）。
>
> 实现它要落实两个方法：`getToken()` 自己管缓存与临期刷新（传输层每次请求都会调）；
> `invalidate()` 在收到 **401** 时被调用，必须真的清掉缓存 —— 服务端可能提前失效
> 一张本地看来还没到期的票，不清的话下次取票又拿回那张废票，401 一直复现。
> 403 不会触发它（已认证但无权限，换新票也一样）。

### 常量

| 常量 | 值 |
|------|-----|
| `DEFAULT_ENDPOINT` | `'workbuddyenterprise.ap-beijing.tencentcloudapi.com'` |
| `DEFAULT_API_VERSION` | `'2026-07-09'` |
| `DEFAULT_REGION` | `'ap-beijing'` |
| `MANIFEST_VERSION` | `'2.0'` |
| `MAX_PAGE_LIMIT` | `100`，**全部列表方法统一** |
| `SDK_VERSION` | 当前 SDK 版本号，如 `'0.0.1'`。提 issue 时附上它 |

### 工具函数

| 函数 | 用途 |
|------|------|
| `isBound(item)` | 把三态 `Bound` 收敛成布尔，见 §9.1 |
