# Managed Agent SDK — API 参考

包名：`@tencent-ai/managed-agent-sdk`
运行环境：**Node.js 18+**

控制面走腾讯云 API，数据面走 ACP 协议，两段凭证由 SDK 内部缝合。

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
- [10. 沙箱模板](#10-沙箱模板clientsandboxtemplates)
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

// versionType 必填；manifest 服务端必填（空值被 SDK 本地拦截，不发请求）
const version = await agent.versions.create({
    versionType: 'test',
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

例外：沙箱模板域（`SandboxTemplate.CreatedTime` / `ModifiedTime`）的时间由 Go
`time.Time` 序列化且不带 `omitempty`，零值是 `'0001-01-01T00:00:00Z'` 而非缺省，
判定需检查前缀。

### 分页

列表方法统一用 `offset` / `limit`，返回 `Page<T>`：

```ts
interface Page<T> {
    totalCount: number;   // 满足条件的总数
    items: T[];           // 当页数据
}
```

`limit` 默认 20、上限 200。例外：`session.messages()` 走 Tracing 域，
上限是 **100**（受底层 lamp-core 单次上限约束）。

### 排序

`agents.list()` / `sessions.list()` 支持排序，两者的 `sortBy` 取值不同源：

```ts
type SortDirection = 'ASC' | 'DESC';               // 默认 DESC

type AgentSortBy   = 'created_at' | 'updated_at';  // 小写：直传存储列白名单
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

异常上的 `retryable` 仅作信息提示，SDK 不据此行动。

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
| `logger` | `Logger` | — | 兼容 console / pino / winston |
| `logLevel` | `'off' \| 'error' \| 'warn' \| 'info' \| 'debug'` | `'off'` | `debug` 输出已脱敏的请求参数 |
| `fetch` | `typeof fetch` | 全局 | 仅作用于 ACP 数据面 |

**出参**：`ManagedAgentClient` 实例。缺少凭证时抛 `AuthError`。

### 实例属性

| 属性 | 类型 | 说明 |
|------|------|------|
| `region` | `string` | 当前地域 |
| `capi` | `CapiClient` | 底层客户端，用于调用 SDK 未封装的接口 |
| `agents` | — | Agent 管理，见 §4 |
| `sessions` | — | 跨 Agent 会话查询，见 §6.1 |
| `models` | — | 平台内置模型查询，见 §4.0 |
| `externalAgents` | `ExternalAgentRegistry` | 外部 Agent 注册，见 §9.1 |

### `client.capi.call(action, params, opts?)`

调用 SDK 未封装的接口。

**入参**

| 参数 | 类型 | 说明 |
|------|------|------|
| `action` | `string` | 接口名 |
| `params` | `object` | 业务参数，PascalCase。值为 `undefined` 的字段会被剔除 |
| `opts` | `RequestOpts` | 可选 |

**出参**：`Promise<TResp & { RequestId?: string }>`，`RequestId` 恒可读（排障用）。

```ts
const raw = await client.capi.call<{ AgentId: string }, { Foo?: string }>(
    'SomeAction',
    { AgentId: 'agent-xxx' },
);
```

---

## 4. Agent 管理

### 4.0 `client.models` —— 平台内置模型查询

**先查可用模型，再创建 Agent，不要盲填字符串。**

`model` 字段是**自由字符串，控制面不做任何校验**。这意味着：

```ts
// ❌ 危险：控制面接受，但 'deepseek-v3-typo' 根本不存在。
//    Agent 能建成、版本能发，直到对话时才报错 —— 且错误在数据面，
//    与控制面调用栈完全脱节，排查困难。
await client.agents.create({ agentName: 'x', model: 'deepseek-v3-typo', ... });
```

控制面/数据面校验分离是已知行为（见 #100478）：创建时不拦，对话时才发现模型不受支持。
**唯一的防御是先查可用列表**，从 `ModelId` 里选：

```ts
// ✅ 正确：先查，过滤 ENABLED，取 ModelId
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
| `limit` | `number` | 每页条数，默认 20，上限 200 |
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
| `DescriptionZh` / `DescriptionEn` | `string?` | 描述 |

内置模型数量很少（平台级），一页即可取完，故只提供 `list()`。

---

### `client.agents.create(opts)`

**入参** `CreateAgentOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `agentName` | `string` | ✅ | 长度 2~32 字符（中文按 1 计） |
| `model` | `string` | | 模型标识。**控制面不校验合法性**，应取 `client.models.list()` 返回项的 `ModelId`，见 §4.0 |
| `manifest` | `Record<string, unknown> \| string` | | 对象会自动序列化；推荐用 `ManifestBuilder` |
| `description` | `string` | | |
| `avatarUrl` | `string` | | 头像 URL |
| `connectorIds` | `string[]` | | 绑定的连接器 ID；服务端物化成 `default` 版本 manifest 里的 `mcp_servers` 网关条目，因此 `manifest` 里不应自带这些条目 |
| `accountId` | `string` | | 绑定的 OneID 企业账号 ID。**创建时确定、之后不可变**（服务端无换绑接口）；必须是当前 Uin 在企业授权表中已授权的租户 |

**出参**：`Promise<Agent>`

服务端会自动创建唯一的 `default` 版本承载 manifest。

> ⚠️ 非幂等：重复调用会创建多个同名 Agent。
>
> ⚠️ **不支持 `sandboxTemplateId`** —— 沙箱模板只能在版本级绑定，见 §10。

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
| `limit` | `number` | `20`（上限 200） |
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

手动翻页时用导出的 `MAX_PAGE_LIMIT`（200）收敛 `limit` —— 超过上限服务端会静默截断，与预期的翻页步长不一致会导致重复或漏读：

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

两个例外域的上限是 **100** 且由 SDK 本地拦截（超限直接抛 `ValidationError`）：
`session.messages()`（Tracing 域）与 `models.list()`（builtin 域，服务端会静默
截断到 100，按原步长翻页会漏读）。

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
| `externalAgents` | `AgentExternalAgents` | §9.2 |

`snapshot` 在 `update` / `updateRouting` / `a2a.update` 成功后自动刷新。

### `agent.update(opts)`

**入参** `UpdateAgentOpts`（局部更新，只传要改的字段）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `agentName` | `string` | 2~32 字符 |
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

SDK 本地前置校验（与服务端规则一致）：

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

### 三态模型

出参的 `VersionType` 为**大写枚举**（`DEFAULT` / `TEST` / `PROD`，CAPI 规范 1.2.2）：

| 出参值 | 产生方式 | 可编辑 | 可废弃 |
|------|---------|--------|--------|
| `DEFAULT` | 创建 Agent 时自动生成，唯一 | ✅ | ❌ 服务端拒绝 |
| `TEST` | `versions.create({ versionType: 'test' })` | ✅ | ✅ |
| `PROD` | `versions.create({ versionType: 'prod' })` | ❌ 冻结 | ✅ |

> 入参 `versionType` 用小写（`'test' / 'prod'`），SDK 转为 `IsTest` 下发；
> 读回来的 `VersionType` 是大写枚举。过滤版本列表时 `Filter` 值也用大写（`TEST`/`PROD`）。

> ⚠️ **创建 prod 版本不等于对外生效** —— 还要调 `agent.updateRouting()` 切流。

### `agent.versions.create(opts)`

**入参** `CreateVersionOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `versionType` | `'test' \| 'prod'` | ✅ | 必须显式指定，避免误发正式版 |
| `model` | `string` | | 同 §4.0，建议取 `client.models.list()` 的 `ModelId` |
| `manifest` | `Record<string, unknown> \| string` | ✅ | **服务端必填**（空串即 `InvalidParameterManifestRequired`），SDK 本地拦截空值 |
| `description` | `string` | | |
| `sandboxTemplateId` | `string` | | 沙箱模板 ID（`tpl-xxx`），见 §10 |

**出参**：`Promise<Version>`

> `manifest` 在类型上标可选，是因为 TS 无法表达「完全新建必填 vs 从源派生可选」
> 的差异。要从源版本派生用 `createFromSource()`，那里 manifest 才可选（不传沿用源版本）。
> `versions.create()` 传空 manifest 会被 SDK 本地 `ValidationError` 拦截，不发请求。

### `agent.versions.createFromSource(opts)`

基于源版本创建，未传的字段沿用源版本。

**入参** `CreateVersionFromSourceOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `sourceVersionId` | `string` | ✅ | 任意未废弃版本 |
| `versionType` | `'test' \| 'prod'` | ✅ | |
| `model` | `string` | | 覆盖源版本，同 §4.0 取 `ModelId` |
| `manifest` | `Record<string, unknown> \| string` | | 覆盖源版本 |
| `description` | `string` | | |
| `sandboxTemplateId` | `string` | | 覆盖源版本的沙箱模板，见 §10 |

**出参**：`Promise<Version>`

### `agent.versions.list(opts?)`

**入参**：`PageOpts & { filters?: Filter[] }`，支持 `Filter.name = 'VersionType'`
（Filter 值为大写枚举 `'DEFAULT' / 'TEST' / 'PROD'`）。

**出参**：`Promise<Page<VersionBrief>>`

`AgentVersionItem`（服务端集合字段名为 **`AgentVersionSet`**，非 `VersionSet`）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `VersionId` | `string?` | |
| `VersionName` | `string?` | 形如 `default` / `test-3` / `prod-2` |
| `VersionType` | `string?` | **`DEFAULT` / `TEST` / `PROD`（大写枚举，CAPI 规范 1.2.2）** |
| `Model` | `string?` | |
| `SandboxTemplateId` | `string?` | 绑定的沙箱模板 ID |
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
| `versionType` | `string \| undefined` | |
| `status` | `number \| undefined` | 见下表 |
| `snapshot` | `VersionInfo` | |

**版本状态取值**（大写字符串枚举，CAPI 规范 1.2.2）

| 值 | 含义 |
|----|------|
| `DRAFT` | 草稿（`default` 版本的常态） |
| `ENABLED` | 已启用，可被路由与建会话引用 |
| `DISABLED` | 已停用 |

> 历史上服务端出参为 int(0/1/2)，规范整改后已统一为字符串枚举 —— 若仍在用
> `=== 0` 之类的数字比较，需改为比较字符串。

### `version.update(opts)`

**入参** `UpdateVersionOpts`：

| 字段 | 类型 |
|------|------|
| `model` | `string`（同 §4.0 取 `ModelId`） |
| `manifest` | `Record<string, unknown> \| string` |
| `description` | `string` |
| `sandboxTemplateId` | `string` |
| `connectorIds` | `string[]`（服务端物化成 manifest 里的 `mcp_servers` 网关条目；空数组等同省略） |

**出参**：`Promise<VersionInfo>`

全部字段缺省时 SDK **本地**抛 `ValidationError`（服务端
`InvalidParameter.NoUpdatableField`）—— `connectorIds` 计入可更新字段，
只改连接器是合法诉求。

`prod` 版本已冻结 —— SDK 依据快照的 `VersionType === 'PROD'` **本地**抛
`ValidationError`，不发请求；快照未带该字段时不拦，交由服务端裁决。

> **`DeprecateAgentVersion` 已下线** —— 服务端在云 API 规范整改中删除了该接口，
> 版本停用改为通过 `ModifyAgentVersion` 调整状态（口径统一为「状态为 `ENABLED`」）。

### 读取 manifest

`Manifest` 是 JSON 字符串 —— 这样 manifest 结构演进无需重新登记云 API，旧版 SDK 也不会因未知字段报错。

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

支持的 filter `name`：`SessionId` / `Status` / `AgentId` / `UserId`。
`sortBy` 取值为大写枚举 `CREATED_AT` / `UPDATED_AT` / `LAST_ACTIVE_AT`。

**出参**：`Promise<Page<SessionBrief>>`

`SessionBrief`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `SessionId` | `string?` | |
| `AgentId` | `string?` | |
| `AgentName` | `string?` | |
| `AgentVersion` | `string?` | |
| `Status` | `string?` | |
| `Creator` | `string?` | |
| `Source` | `string?` | `cloud` / `channel` / `scheduledTask` / `a2a` |
| `CreatedTime` | `string?` | |

### 6.2 本 Agent

#### `agent.sessions.create(opts?)`

**入参** `CreateSessionOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `versionId` | `string` | 指定版本；不传则按 Agent 的 routing 配置分流 |

**出参**：`Promise<Session>`

服务端出参为窄响应（`SessionId` / `EndpointSet`），SDK 会用已知的 `AgentId` / `versionId` 补齐快照。

> ⚠️ **非幂等且产生真实费用** —— 每次调用都会拉起一个沙箱。网络超时后重试前，建议先用 `list()` 确认是否已创建成功。

#### `agent.sessions.list(opts?)`

**入参**：`PageOpts & SortOpts<SessionSortBy> & { filters?: Filter[] }`，
SDK 自动注入 `AgentId` filter。
**出参**：`Promise<Page<SessionBrief>>`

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

> **`ChatEndpoint` 单字符串字段已被服务端移除**，改为 `EndpointSet` 数组以支持
> 私网接入点。取地址用 `EndpointSet[0].Url`，勿再读 `ChatEndpoint`。

### `session.messages(opts?)`

查询对话消息（含 token 用量）。

**入参** `MessageListOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `offset` | `number` | `0` | |
| `limit` | `number` | `100` | **上限 100**（Tracing 域受 lamp-core 单次上限约束，比其他列表接口的 200 小），超出 SDK 本地抛 `ValidationError` |
| `eventTypes` | `string[]` | — | 按类型过滤，如 `['USER', 'ASSISTANT']` |

SDK 自动附上 `AgentId`（服务端将其列为必填）。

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
| `TokenUsage` | `TokenUsage?` | 仅 `ASSISTANT` 携带 |

`ToolCall`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `ToolCallId` | `string?` | |
| `ToolName` | `string?` | |
| `Status` | `'PENDING' \| 'IN_PROGRESS' \| 'SUCCEEDED' \| 'FAILED'` | |
| `Input` | `string?` | JSON 字符串 |
| `Output` | `string?` | JSON 字符串 |
| `EndedAt` | `string?` | 无终态结果时缺省 |
| `DurationMs` | `number?` | 无终态结果时缺省 |

`TokenUsage`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `InputTokens` | `number?` | |
| `OutputTokens` | `number?` | |
| `TotalTokens` | `number?` | |
| `Scope` | `string?` | `TURN` = 整轮口径，**不可归因到单个工具调用** |

```ts
const page = await session.messages({ eventTypes: ['ASSISTANT'] });
for (const e of page.items) {
    if (e.EventType === 'TOOL') {
        console.log(e.ToolCall?.ToolName, e.ToolCall?.Status);
    } else {
        console.log(e.Message?.Content, e.Message?.TokenUsage?.TotalTokens);
    }
}
```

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

---

## 7. 对话（数据面）

### 凭证与寻址（SDK 内部处理，调用方不感知）

```
创建会话（云 API）→ { SessionId, EndpointSet: [{ EndpointType, Url }] }
                          │
取用户级 access token（云 API，跨会话复用）
                          │
                          ▼
       ACP 建连：{EndpointSet[0].Url}/v1/agents/acp
       Authorization: Bearer <token>
       X-Auth-Method: oneid
       X-Agent-Session-Id: <sessionId>
```

三个协议约束：

1. **Host 模式寻址** —— `agentId` 编码在接入点 `Url` 的域名子域里，路径固定为 `/v1/agents/acp`，不带 agentId。客户端**不得自行拼接域名**（多地域 / 私有化部署由服务端配置决定）
2. **`sessionId` 走 `X-Agent-Session-Id` 头** —— token 是用户级的，claims 里没有 sessionId
3. **断线自动重连**（断点续传，不重放 prompt）

Token 由 SDK 缓存、到期前 5 分钟主动刷新、并发换票合并为一次请求；收到 401 时强制换新票。

### `session.connect(opts?)`

**幂等** —— 已连接时直接返回。`prompt` 会自动确保连接就绪，一般无需手工调用；显式调用适合「先建连再订阅」。

**入参** `ConnectOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `headers` | `Record<string, string>` | — | 追加请求头 |
| `lastEventId` | `string` | — | 断线续传起点，SDK 内部自动维护 |
| `reconnectBackoffMs` | `number` | `1000` | 重连初始退避 |
| `reconnectMaxBackoffMs` | `number` | `30000` | 重连最大退避 |
| `reconnectMaxAttempts` | `number` | `Infinity` | 最大重连次数 |
| `heartbeatTimeoutMs` | `number` | `60000` | 心跳超时 |

**出参**：`Promise<void>`

快照无可用接入点（`EndpointSet` 为空）时抛 `ValidationError`；连接失败抛 `NetworkError`。

### `session.prompt(input, opts?)`

**入参**

| 参数 | 类型 | 说明 |
|------|------|------|
| `input` | `string \| ContentBlock[]` | 传字符串时 SDK 包成 `[{ type: 'text', text }]`；传数组支持多模态，见[下节](#多模态输入) |
| `opts.onChunk` | `(n: SessionNotification) => void` | 流式增量回调 |
| `opts.signal` | `AbortSignal` | abort 时向服务端发取消，Promise 以 `AbortError` reject |

**出参**：`Promise<PromptResponse>`

| 字段 | 类型 | 说明 |
|------|------|------|
| `stopReason` | `string` | 本轮结束原因，如 `end_turn` |

> **回复文本不在返回值里** —— 协议把「流式内容」与「终局结果」分离，要拼接文本请用 `onChunk` 或 `subscribe`。

同一会话的并发 `prompt` 会**自动排队**（协议要求同会话不能并发），无需调用方加锁。

> **没有请求超时** —— `prompt` 在服务端不响应时会一直等待。需要上限请传 `opts.signal`（`AbortSignal.timeout(ms)` 即可），SDK 会在 abort 时向服务端发 `session/cancel`。

### 多模态输入

`input` 传 `ContentBlock[]` 即可在一轮对话里混合文本与图片。`ContentBlock` 是 ACP 协议原生的判别联合，SDK 原样透出：

```ts
type ContentBlock =
    | (TextContent & { type: 'text' })
    | (ImageContent & { type: 'image' })
    | (AudioContent & { type: 'audio' })
    | (ResourceLink & { type: 'resource_link' })
    | (EmbeddedResource & { type: 'resource' });
```

| 子类 | 关键字段 |
|------|---------|
| `text` | `text: string` |
| `image` | `data: string`（base64，**不带 `data:` 前缀**）、`mimeType: string`、`uri?: string` |
| `audio` | `data: string`（base64）、`mimeType: string` |
| `resource_link` | `uri: string`、`name: string`、`mimeType?`、`size?`、`title?` |
| `resource` | `uri: string`、`resource: EmbeddedResourceResource`（含内容本体） |

图片识别示例：

```ts
const res = await session.prompt(
    [
        { type: 'text', text: '这张图片是什么颜色？请只回答颜色名。' },
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
    ],
    {
        onChunk: n => {
            const u = n.update;
            if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
                process.stdout.write(u.content.text);
            }
        },
    },
);
```

三个必须知道的约束：

**① 模型要挑真正会读图的。** `BuiltinModel.SupportsImages` 只是服务端的声明，不代表模型真的读得到图片。2026-09 在测试环境对同一张纯红图逐个实测：

| 模型 | `stopReason` | 回复 |
|---|---|---|
| `glm-5v-turbo` | `end_turn` | 红色 |
| `kimi-k2.6` | `end_turn` | 红色 |
| `deepseek-v4-flash` | `end_turn` | 我没有看到您上传的图片 |
| `minimax-m3` | `end_turn` | 目前没有看到附带的图片 |

后两个模型 `SupportsImages` 同样是 `true`，但拿到 image block 后读不到图，且 `stopReason` 仍是 `end_turn` —— **只看 `stopReason` 判断不出图片是否生效**，必须校验回复内容。

**② 模型绑在版本上。** 只把 `model` 传给 `agents.create()` 不生效，沙箱仍用服务端默认模型。要用指定模型必须在 `versions.create({ model })` 上传，再用该版本建会话。

**③ base64 必须是完整有效的图片。** 服务端把 `data` 原样透传给模型 provider，残缺图片（例如 chunk 长度声明越界、缺 `IEND`）会被 provider 以 `400 the request parameters were rejected by the model provider` 拒掉，表现为 `stopReason='refusal'`。这类失败看着像多模态链路不通，实际是素材坏了。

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
| `usage_update` | token 用量更新 |

订阅者抛异常不影响其他订阅者。

### `session.cancel()`

**入参**：无
**出参**：`Promise<void>`

取消进行中的对话。幂等，未建连时为空操作。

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

`A2AEnabled` 与 `A2AStatus` **不同源，必须分开看**：前者是你在配置里的声明，后者是注册中心里 card 的真实状态。card 注册由**发布 prod 版本**触发，所以「开关已开但未发布 prod」时 `A2AEnabled=true` 而 `A2AStatus='NONE'` —— **此时对外调不通**。

> 服务端已把四个 `A2A*` 字段收进 **`AgentInfo.A2AConfig`** 嵌套结构，
> 直读 `info.A2AEnabled` 会得到 `undefined`；`agent.a2a.get()` 已内部适配。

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

让自己的 Agent 调用外部 A2A Agent。

### 9.1 租户级：`client.externalAgents`

#### `register(opts)`

**入参** `RegisterExternalAgentOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | `string` | ✅ | 展示名 |
| `endpoint` | `string` | ✅ | http(s) 绝对 URL |
| `description` | `string` | | |
| `skills` | `A2ASkill[]` | | 只取 `id` / `name` / `description` |
| `credential` | `Record<string, string>` | | 如 `{ Authorization: 'Bearer xxx' }`，出参不回显 |

SDK 本地校验 `endpoint`：非法 URL、非 http(s)、或内网地址（`localhost`、`127.*`、`10.*`、`192.168.*`、`172.16-31.*`、`169.254.*`、`::1`、`fe80:`、`fc00:`、`.internal`、`.local`）抛 `ValidationError`。

**出参**：`Promise<{ a2aAgentId: string }>`

> ⚠️ 非幂等：重复调用会注册出多个外部 Agent。

#### `unregister(a2aAgentId, opts?)`

**入参**：`a2aAgentId: string`、`opts?: RequestOpts`
**出参**：`Promise<void>`

> ⚠️ **会连带删除该 Agent 的所有绑定关系**。重复注销抛 `NotFoundError`。

#### `listAvailable(agentId, opts?)`

发现企业内**尚未绑定**到指定 Agent 的 A2A Agent。

**入参**：`agentId: string`（必填，绑定状态的归属主体）、`opts?: PageOpts & RequestOpts`

**出参**：`Promise<Page<ExternalAgentInfo>>`

> **`DescribeAvailableExternalAgentList` 已下线** —— 服务端把它合并进
> `DescribeExternalAgentList`，绑定状态改由 `Filters[Bound]` 表达
> （`BOUND` / `UNBOUND` / 缺省 = 全部）。本方法固定下发 `UNBOUND`。

### 9.2 Agent 级：`agent.externalAgents`

| 方法 | 入参 | 出参 |
|------|------|------|
| `bind(a2aAgentId, opts?)` | `string`、`BindExternalAgentOpts?` | `Promise<{ bindingId: string; status: string }>` |
| `unbind(bindingId, opts?)` | `string`、`UnbindExternalAgentOpts?` | `Promise<{ status: string }>` |
| `list(opts?)` | `ListExternalAgentsOpts?` | `Promise<Page<ExternalAgentInfo>>`（默认 `bound='BOUND'`） |
| `get(a2aAgentId, opts?)` | `string`、`RequestOpts?` | `Promise<ExternalAgentInfo>` |

`BindExternalAgentOpts` / `UnbindExternalAgentOpts` / `ListExternalAgentsOpts` 的
公共字段 `versionId`：指定绑定落在父 Agent 的哪个版本，**缺省落在当前编辑版本
（default）**。绑定按 `(AgentId, VersionId)` 存储 —— 在 test 版本上绑定必须显式
传 `versionId`，缺省会落进 default，读起来像没绑上。注意指定**已发布**版本会直接
改变该版本的运行时行为（prod 本是发版时刻的冻结快照）。

`ListExternalAgentsOpts` 额外支持 `bound: 'BOUND' | 'UNBOUND' | 'ALL'`（默认
`BOUND`）：`ALL` 不下发 filter，走服务端缺省返回合并全集（含通配行）。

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
| `Bound` | `boolean?` | 是否已绑定到查询时指定的 Agent |

凭证不回显。`unbind` 用 `bind` 返回的 `bindingId`。

> 技能集合字段是 **`A2ASkillSet`**、标识字段是 **`A2ASkillId`**（服务端标识统一
> `XxxId` 形态），不再是 `Skills` / `Id`。注册入参同理。

---

## 10. 沙箱模板（client.sandboxTemplates）

沙箱模板是**租户级**基础设施，对应 AGS 侧的 SandboxTool（计费资源），决定 Agent 版本
建箱时的网络形态（公网 / 接入客户 VPC）。**CRD，无 Update、无单查。**

```ts
// 创建（异步：返回 CREATING，不等待就绪）
const tpl = await client.sandboxTemplates.create({
    displayName: '生产 VPC 沙箱',
    networkMode: 'VPC',
    vpcId: 'vpc-xxx',
    subnetIds: ['subnet-xxx'],
    securityGroupIds: ['sg-xxx'],
});

// 之后建版本时引用（此时模板通常已 ACTIVE）
await agent.versions.create({
    versionType: 'test',
    sandboxTemplateId: tpl.TemplateId,
});

// 删除
const { referencedVersionCount } = await client.sandboxTemplates.delete(tpl.TemplateId);
```

### 三个服务端行为决定 SDK 形态

1. **创建是异步两阶段**。`create()` 只保证「AGS 已受理」，返回 `CREATING`，**不等待就绪**。
   服务端后台轮询收敛为 `ACTIVE`/`FAILED`（约 5s）。只有 `ACTIVE` 模板才能被版本引用；
   模板的创建与使用通常是分离的两个时点，无需在本进程内等待。
2. **无 Update**。AGS 不支持修改，模板不可变 —— 改配置需新建模板。
3. **无单查**。只有 `DescribeSandboxTemplateList`，列表项即完整详情。不提供 `get()`。

### `client.sandboxTemplates.create(opts)`

**入参** `CreateSandboxTemplateOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `displayName` | `string` | ✅ | 规格名称，≤128 **字节**（UTF-8，约 42 个中文），可重复 |
| `description` | `string` | | ≤512 **字节**（UTF-8，约 170 个中文） |
| `agsRegion` | `string` | | 缺省取 client region；AGS 是地域级资源，不可迁移 |
| `networkMode` | `'PUBLIC' \| 'VPC'` | | 默认 `PUBLIC` |
| `vpcId` | `string` | VPC 必填 | 客户 VPC |
| `subnetIds` | `string[]` | VPC 必填 | **最多 1 个** |
| `securityGroupIds` | `string[]` | VPC 必填 | **最多 3 个** |

**出参**：`Promise<CreateSandboxTemplateResult>` —— 服务端
`CreateSandboxTemplateResponse` 的**窄出参**，只有这五个字段：

| 字段 | 类型 | 说明 |
|------|------|------|
| `TemplateId` | `string?` | 新建模板的业务 ID |
| `Status` | `'CREATING' \| 'FAILED'` | **不会是 `ACTIVE`**，就绪与否需通过 `list()` 查看 |
| `ErrorMessage` | `string?` | 本侧归纳的失败原因（`Status=FAILED` 时有值） |
| `AGSStatus` | `string?` | AGS 原始状态，排障用 |
| `AGSStatusReason` | `string?` | AGS 给出的原因原文，比 `ErrorMessage` 更有诊断价值，展示时优先取它 |

不含 `DisplayName` / `NetworkMode` / 时间戳等 —— 创建接口只回「受理结果」，
完整模板信息用 `list()`。

> ⚠️ AGS 受理失败时**不抛异常**，返回 `Status: 'FAILED'` 的记录（服务端有意设计，
> 便于展示原因并删除重建）。需要区分时检查返回值的 `Status`。

**本地校验**（不发请求，抛 `ValidationError`）：

- `displayName` 必填、≤128 **字节**（UTF-8）；`description` ≤512 **字节**（服务端 Go `len()` 数字节，中文按 3 字节计）
- VPC 模式：`vpcId`/`subnetIds`/`securityGroupIds` 三样必填
- `subnetIds`、`securityGroupIds` 先去空白、去重再计数（与服务端 `dedupNonEmpty` 同口径），超过 1 / 3 拒绝
- **PUBLIC 模式传 VPC 参数显式拒绝**（服务端会静默丢弃，易造成「以为配了隔离实际没有」的误解）

### `client.sandboxTemplates.list(opts?)`

**唯一查询入口**（无单查）。建版本选模板时传 `status: 'ACTIVE'` 过滤。

**入参** `PageOpts & { networkMode?, status? }`；**出参** `Promise<Page<SandboxTemplate>>`

模板状态 `Status`：

| 值 | 含义 |
|----|------|
| `CREATING` | AGS 已受理，工具尚未就绪；服务端后台轮询收敛为 `ACTIVE`/`FAILED` |
| `ACTIVE` | 已就绪，可被版本引用 |
| `FAILED` | 创建失败（含「AGS 长时间未给终态」）；可删除重建 |
| `DELETING` | 删除已受理，后台正在确认 AGS 与 VPC 路由已回收 |

VPC 模板还要 `RouteStatus === 'ACTIVE'` 且 `RouteEffective === true` 才真正可绑定，
仅看 `Status` 不够。`RouteStatus` 取值：`NOT_APPLICABLE`（PUBLIC 模式固定值）/
`WAITING` / `PENDING` / `ACTIVE` / `DETACHING` / `FAILED` / `CLEANED`。

### `client.sandboxTemplates.delete(templateId)`

同步回收（撤路由 → 回收 AGS Tool → 软删），失败可安全重试。

**允许删除仍被引用的模板**；返回 `{ referencedVersionCount }` 提示仍在引用的版本数
（这些版本此后无法建箱，需新建版本重选模板）。仍有运行中实例时抛 `ConflictError`
（`FailedOperation.SandboxTemplateInUse`）。

### 在 Version 中引用模板

模板只能在**版本级**绑定，3 处 opts 支持 `sandboxTemplateId`：

```ts
agent.versions.create({ ..., sandboxTemplateId })
agent.versions.createFromSource({ ..., sandboxTemplateId })   // 覆盖源版本
version.update({ sandboxTemplateId })                         // 修改（仅 default/test）
```

> ⚠️ **`agents.create()` 不支持该参数** —— 服务端 `CreateAgent` 虽然接收
> `SandboxTemplateId`，但建号链路不消费它（default 版本的模板恒为空），
> 传了会造成「看起来绑定成功、实际没绑」。创建 Agent 后请改 `default` 版本，
> 或建 test/prod 版本时指定。

---

## 11. ManifestBuilder

Manifest 在协议层是 JSON 字符串，本 builder 提供类型化构建与本地校验。

**产出严格对齐服务端 v2 白名单**（`pkg/manifest/v2`）。服务端 `CreateAgent` / `CreateAgentVersion`
用强类型 `Manifest` struct 解码 —— 白名单外的字段、或格式不符的字段值**不会生效**，
因此 builder 的每个方法都与 v2 schema 逐字段对齐。

```ts
const manifest = new ManifestBuilder()
    .systemPrompt('你是日志分析专家')
    .skills([{ type: 'custom', id: 'sk-log-parse' }])  // 引用式
    .mcpServer({ name: 'fs', url: 'https://mcp.example.com/fs' })  // 仅 url 模式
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
| `mcpServer(server)` | `ManifestMcpServer` | `mcp_servers` | 累加，**仅 url 模式** |
| `secret(key, value)` | `string, string` | `secrets [{key,value}]` | 值支持 `${source.api_key}` 占位符 |
| `envVar(key, value)` | `string, string` | `envs [{key,value}]` | |
| `a2aSkills(skills)` | `ManifestA2ASkill[]` | `a2a.skills` | 覆盖式。**开关走 `agent.a2a.enable()`** |
| `set(key, value)` | `string, unknown` | `metadata.<key>` | 自定义扩展（**落在 metadata**） |
| `toObject()` | — | `Record<string, unknown>` | 未序列化 |
| `build()` | — | `string` | JSON 字符串 |

### skills / experts —— 引用式

服务端 v2 只认**引用式对象** `{type,id,version?,auth_enterprise_id?}`，不是裸字符串数组。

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

### mcpServer —— 仅 url 模式

服务端 v2 `MCPServer` 只承载 `{name,url,protocolVersion?,credentialRef?}`，
**不支持 stdio 的 `command`/`args`/`env`**（那类配置走 v1 `mcpJson` 链路，不在 CAPI v2 白名单内）。

| 字段 | 类型 | 说明 |
|------|------|------|
| `name` | `string` | 必填 |
| `url` | `string` | **必填**，http/sse 服务地址 |
| `protocolVersion` | `string?` | |
| `credentialRef` | `string?` | 凭据引用（如 `vault://xxx`），运行时解引用 |

`url` 缺省抛 `ValidationError`。

### set —— 自定义扩展落在 metadata

服务端 v2 对顶层字段做严格白名单，**唯一自由扩展出口是 `metadata`**（`map[string]any`，不做结构校验）。
故 `set(key, value)` 统一写入 `metadata.<key>`，而非顶层。

```ts
.set('welcome_message', '你好')           // → metadata.welcome_message
.set('suggested_questions', ['a', 'b'])   // → metadata.suggested_questions
```

> 控制台前端也只用 `metadata` 做扩展（如开场白、推荐问题）。`version` 是保留字段，`set('version', ...)` 会被拒绝。

### 校验

`toObject()` / `build()` 要求至少有 `systemPrompt` 或一个 skill，否则抛 `ValidationError`。
本地校验规则与服务端 v2 `Validate()` 对齐（type 白名单、authorized 必填 authEnterpriseId 等），尽量在客户端提前拦截。

产出结构用 snake_case（`system_prompt` / `mcp_servers` / `auth_enterprise_id`），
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
| `TimeoutError` | — | — | SDK 内部超时 |
| `ValidationError` | — | — | 本地校验失败，**未发请求** |

`retryable` 为 `true` 的仅 `rate_limit` / `server_error` / `service_unavailable`。**它只是提示，SDK 不会自动重试。**

### `NetworkError` 要特别对待

它意味着**无法判断服务端是否已执行**。重试非幂等操作（创建 Agent / 版本 / 会话、注册外部 Agent）前，应先调对应的查询接口确认状态。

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

### 日志脱敏

`logLevel: 'debug'` 会打印请求参数，其中这些字段被递归遮蔽为 `***`（大小写不敏感，递归 4 层）：

`secretId`、`secretKey`、`token`、`password`、`apiKey`、`secret`、`credential`、`authorization`、`chatToken`、`accessToken`、`manifest`

---

## 13. 类型索引

### 出参类型

| 类型 | 字段 |
|------|------|
| `AgentInfo` | `AgentId` `AgentName` `Description` `AvatarUrl` `IsDebug` `RoutingSet` `ActiveSessionCount` `CreatedTime` `ModifiedTime` `A2AConfig`（含 `A2AEnabled` `A2APublicRef` `A2AEndpoint` `A2AStatus`） |
| `AgentListItem` | `AgentInfo` 的子集，见 §4 |
| `VersionInfo` | `VersionId` `AgentId` `VersionName` `VersionType` `Status` `Description` `Model` `Manifest` `CreatedTime` `ModifiedTime` |
| `VersionBrief` | 见 §5 |
| `SessionInfo` | 见 §6.3 |
| `SessionBrief` | 见 §6.1 |
| `MessageEvent` / `Message` / `ToolCall` / `TokenUsage` | 见 §6.3 |
| `ExternalAgentInfo` | 见 §9.2 |
| `SandboxTemplate` | `TemplateId` `DisplayName` `Description` `AGSRegion` `NetworkMode` `VpcId` `SubnetIds` `SecurityGroupIds` `Status` `RouteStatus` `RouteEffective` `RouteError` `ErrorMessage` `AGSStatus` `AGSStatusReason` `CreatedBy` `CreatedTime` `ModifiedTime` |
| `RoutingItem` | `VersionId`（string）`Weight`（number） |
| `PromptResponse` | 仅 `stopReason`（数据面 camelCase） |
| `SessionNotification` | `{ sessionId, update, _meta? }`（数据面 camelCase） |
| `ContentBlock` | `TextContent` / `ImageContent` / `AudioContent` / `ResourceLink` / `EmbeddedResource` 的联合 |

两个易错点：

- `ActiveSessionCount` 缺省表示**服务端未统计，不等于 0**
- `RoutingSet` 空路由时是 `[]` 而非缺省 —— 「未配置路由」与「字段缺失」语义不同

### 枚举

| 类型 | 取值 |
|------|------|
| `VersionType`（出参） | `'DEFAULT'` / `'TEST'` / `'PROD'`（大写枚举，CAPI 规范 1.2.2） |
| `CreatableVersionType`（入参） | `'test'` / `'prod'`（小写，SDK 转 `IsTest`） |
| `VersionStatus` | `'DRAFT'` / `'ENABLED'` / `'DISABLED'`（大写枚举，CAPI 规范 1.2.2） |
| `SessionStatus` | `'CREATING'` / `'ACTIVE'` / `'IDLE'` / `'MIGRATING'` / `'FAILED'` / `'ARCHIVED'` |
| `SessionSource` | `'CLOUD'` / `'CHANNEL'` / `'SCHEDULED_TASK'` / `'A2A'`（大写枚举，CAPI 规范 1.2.2） |
| `A2AStatus` | `'DRAFT'` / `'REGISTERED'` / `'DISABLED'` / `'NONE'` / `'UNKNOWN'`（大写枚举，CAPI 规范 1.2.2） |
| `MessageEventType` | `'USER'` / `'ASSISTANT'` / `'TOOL'` |
| `ToolCallStatus` | `'PENDING'` / `'IN_PROGRESS'` / `'SUCCEEDED'` / `'FAILED'` |
| `CapiErrorType` | `'invalid_request'` / `'authentication_error'` / `'permission_denied'` / `'not_found'` / `'conflict'` / `'rate_limit'` / `'server_error'` / `'service_unavailable'` |
| `AcpConnectionState` | `'INITIAL'` / `'CONNECTING'` / `'OPEN'` / `'CLOSING'` / `'CLOSED'` |
| `SandboxTemplateStatus` | `'CREATING'` / `'ACTIVE'` / `'FAILED'` / `'DELETING'` |
| `SandboxTemplateRouteStatus` | `'NOT_APPLICABLE'` / `'WAITING'` / `'PENDING'` / `'ACTIVE'` / `'DETACHING'` / `'FAILED'` / `'CLEANED'` |
| `SandboxNetworkMode` | `'PUBLIC'` / `'VPC'` |
| `SortDirection` | `'ASC'` / `'DESC'` |
| `AgentSortBy` | `'created_at'` / `'updated_at'`（小写，直传存储列白名单） |
| `SessionSortBy` | `'CREATED_AT'` / `'UPDATED_AT'` / `'LAST_ACTIVE_AT'`（大写枚举） |

出参枚举在字段声明处一律写成 `Xxx | string`：服务端新增取值时不至于让调用方
类型报错，但仍保留已知取值的自动补全。

### 入参类型

`CreateAgentOpts`、`UpdateAgentOpts`、`CreateSessionOpts`、`UpdateA2AOpts`、`CreateVersionOpts`、`CreateVersionFromSourceOpts`、`UpdateVersionOpts`、`RegisterExternalAgentOpts`、`BindExternalAgentOpts`、`UnbindExternalAgentOpts`、`ListExternalAgentsOpts`、`CreateSandboxTemplateOpts`、`MessageListOpts`、`PromptOpts`、`SortOpts`、`A2ASkill`、`BuiltinModel`

ManifestBuilder 相关：`ManifestMcpServer`、`ManifestA2ASkill`、`ManifestSkillRef`、`ManifestExpertRef`、`ManifestRefType`、`SkillRefInput`、`ExpertRefInput`

### 配置类型

`ClientOpts`、`RequestOpts`、`PageOpts`、`ConnectOpts`、`Credentials`、`Filter`、`Page<T>`、`Logger`、`LogLevel`、`ChatCredentialProvider`、`NotificationListener`

> `ConnectOpts` / `PromptOpts` 不继承 `RequestOpts`（数据面入参独立，见 §2）。
> `ChatCredentialProvider` 是接口 —— 自定义鉴权时实现它（默认实现 `OneIdCredentialProvider`）。

### 常量

| 常量 | 值 |
|------|-----|
| `DEFAULT_ENDPOINT` | `'workbuddyenterprise.ap-beijing.tencentcloudapi.com'` |
| `DEFAULT_API_VERSION` | `'2026-07-09'` |
| `DEFAULT_REGION` | `'ap-beijing'` |
| `MANIFEST_VERSION` | `'2.0'` |
| `MAX_PAGE_LIMIT` | `200` |
| `MODEL_LIST_MAX_PAGE_LIMIT` | `100` |
