# @tencent-ai/managed-agent-sdk

腾讯云 **WorkBuddy 企业版 Managed Agent** 的 Node.js SDK。

控制面支持腾讯云 API（TC3 签名）与 WorkBuddy OpenAPI 两种后端，数据面走 ACP 协议，两段凭证由 SDK 内部缝合。

```bash
npm i @tencent-ai/managed-agent-sdk
```

> **Node.js 20.19+**。控制面依赖 `tencentcloud-sdk-nodejs-common`（Node-only），不支持浏览器。
> 数据面依赖 ESM-only 的 `@agentclientprotocol/sdk`，它是普通依赖，随本包自动安装。

想先看能跑的完整代码：[**入门示例**](../example/README.md)（`example/node/main.mjs`）。

## 凭证

### 腾讯云 API（默认）

从环境变量读取，或在构造时显式传入：

```bash
export TENCENTCLOUD_SECRET_ID=你的SecretId
export TENCENTCLOUD_SECRET_KEY=你的SecretKey
```

```ts
// 显式传入优先于环境变量
const client = new ManagedAgentClient({
    credentials: { secretId: '...', secretKey: '...' },
});
```

### WorkBuddy OpenAPI

设置开放平台凭证（API key 与企业 ID）：

```bash
export WORKBUDDY_ENTERPRISE_ID=你的企业ID
export WORKBUDDY_API_KEY=你的APIKey
```

通过 `openapi` 配置选择 OpenAPI 后端；省略的字段从上述环境变量读取：

```ts
import { ManagedAgentClient } from '@tencent-ai/managed-agent-sdk';

const client = new ManagedAgentClient({
    openapi: { enterpriseId: '...', apiKey: 'ck_...' },
});

const models = await client.models.list();
console.log(models.items);
```

服务地址固定在 SDK 内，不支持配置。API key 支持两种：`ck_` 前缀的开放平台 key
（`X-Api-Key` 头）与 `pt_` 前缀的幻影令牌（`Authorization: Bearer` 头），
SDK 按前缀自动选择鉴权方式，也可用 `authScheme` 显式指定；`enterpriseId` 与
`apiKey` 缺任何一项都在构造客户端时抛错。

OpenAPI 使用相同的 Agent、Version、Session 和目录方法，出参保持 PascalCase。
传入 `openapi` 后，`credentials`、`region`、`endpoint`、`apiVersion`、`language`
不参与控制面请求；同时传入 `proxy` 会抛出 `ValidationError`。

数据面（ACP）的凭证由 SDK 用控制面凭证自动换取并缓存，无需单独配置。

---

## 快速开始

```ts
import { ManagedAgentClient, ManifestBuilder } from '@tencent-ai/managed-agent-sdk';

// 凭证省略时读 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY
const client = new ManagedAgentClient();

// 1. 创建 Agent（服务端自动创建唯一的 default 版本）
const agent = await client.agents.create({
    agentName: '日志分析助手',
    manifest: new ManifestBuilder()
        .systemPrompt('你是日志分析专家，回答简洁。')
        .build(),
});

// 2. 创建测试版本（manifest 服务端必填）
const version = await agent.versions.create({
    manifest: new ManifestBuilder()
        .systemPrompt('你是日志分析专家，回答简洁。')
        .build(),
});

// 3. 创建会话（拉起真实沙箱，不会自动回收 —— 尽量复用）
const session = await agent.sessions.create({ versionId: version.versionId });

// 4. 对话
const res = await session.prompt('分析这段日志：ERROR connection refused', {
    onChunk: n => {
        const u = n.update;
        if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
            process.stdout.write(u.content.text);
        }
    },
});
console.log('\nstopReason:', res.stopReason);

// 5. 释放
await session.disconnect();
```

---

## 三个必须先知道的约定

### ① 出参与云 API 完全一致（PascalCase）

出参**原样透传**服务端字段，不做 camelCase 转换、不做枚举翻译、不做零值过滤：

```ts
const info = await agent.info();
info.AgentId                // ✅ 与云 API 文档一致
info.agentId                // ❌ 不存在
```

这样你能拿云 API 文档和抓包直接对照排查。**入参**则是 camelCase 便利层（`agentName` / `versionId`），入参形态由 SDK 定义，不涉及与文档对照。

一些容易踩的行为细节见下方[注意事项](#注意事项)。

### ② 不做控制面自动重试

请求失败直接抛异常，SDK **不重试**。原因：`Create*` 非幂等且服务端不提供 `ClientToken` —— 重试 `CreateAgentSession` 会**重复拉起沙箱并产生真实费用**。

异常上的 `retryable` 仅作信息提示，SDK 自身不据此行动。

唯一例外是 ACP SSE 断线重连（`Last-Event-ID` 断点续传，**不重放 prompt**）—— 那是连接层状态恢复，与请求重试是两回事。

### ③ 会话即沙箱，且不会自动回收

`sessions.create()` 每次调用都拉起一个**真实沙箱**，占用计算与磁盘资源。

⚠️ **`disconnect()` 只断 ACP 连接，不释放沙箱** —— 会话仍在服务端存活。而且：

- 服务端**没有**销毁 / 归档会话的接口（Session 域只有 create / describe / list / migrate 四个 Action）
- **没有**空闲超时自动回收 —— `IDLE` 只表示「上一轮对话结束」，是秒级翻转的轮次状态，沙箱照常满血运行
- `ARCHIVED` 状态**无法主动进入**，只由服务端在异常路径下写入

所以循环建会话会持续堆积沙箱。测试脚本尤其容易踩 —— 复用同一个会话，不要每次都新建。
需要批量清理时目前只能走控制台。

---

## 能力范围

本 SDK **只覆盖 Agent 生命周期与对话**：

| 域 | 覆盖 |
|---|---|
| Agent 增删改查 / 流量分发 | ✅ |
| 版本管理（配置快照与切流） | ✅ |
| 会话与 ACP 对话 | ✅ |
| A2A Inbound（对外提供能力） | ✅ |
| A2A Outbound（调用外部 Agent） | ✅ |
| 连接器 / 技能 / 专家的**查询与配置** | ✅ |

最后一项只覆盖「查列表 → 配到 Agent 上」，**不含创建与编辑**。

**以下域不在 SDK 范围内**，请用控制台或直接调云 API：

```
Skill / Expert / Connector 的创建与编辑    ScheduledTask 定时任务
ChannelBinding    Monitor 监控             Entitlement 权益
```

这些 Action 需要自行用腾讯云官方 SDK 调用 —— 本 SDK **不提供透传入口**，
底层的云 API 客户端不对外导出。

---

## API

### 客户端

```ts
const client = new ManagedAgentClient({
    credentials: { secretId, secretKey },  // 省略则读环境变量
    region: 'ap-beijing',
    endpoint: 'workbuddyenterprise.ap-beijing.tencentcloudapi.com',
    timeout: 30_000,
    logger: console,
    logLevel: 'debug',   // debug 会输出已脱敏的请求参数
});
```

只支持长期密钥，**不支持 STS 临时密钥** —— 调用方是服务端应用与 CI，且续期逻辑不由 SDK 承担。

### Agent

```ts
// 租户级
await client.agents.create({ agentName, model?, manifest?, description?, avatarUrl?, connectorIds? });
await client.agents.get(agentId);                 // 返回 Agent 实例
await client.agents.list({ offset?, limit? });

// 实例级
await agent.info();                               // 读取最新数据（AgentInfo）
await agent.update({ agentName?, description?, avatarUrl? });
await agent.updateRouting([{ VersionId: 'ver-1', Weight: 1 }]);
await agent.delete();

agent.agentId
```

`get()` 返回实例，用来执行操作；`info()` 每次请求接口，返回最新数据。实例不缓存数据，
写操作（`update` / `updateRouting` / `a2a.update`）返回服务端出参。

`updateRouting` 有本地校验：`VersionId` 不重复、`0 < Weight <= 1`、权重之和为 1（容差 `1e-9`）。
**`routing` 必须非空** —— 服务端禁止用空数组全量下线（返回 `InvalidParameter.RoutingRequired`），
要下线 Agent 请用 `agent.delete()`。

`connectorIds` 会被服务端物化成 `default` 版本 manifest 里的 `mcp_servers` 网关条目，
因此 `manifest` 里不应自带这些条目。

### 版本

```ts
await agent.versions.create({ manifest, model?, description? });
await agent.versions.createFromSource({ sourceVersionId, model?, manifest?, description? });
await agent.versions.list({ offset?, limit? });
await agent.versions.get(versionId);              // 返回 Version 实例

await version.info();                             // 读取最新数据（VersionInfo）
await version.update({ model?, manifest?, description?, connectorIds? });

version.versionId
```

`versions.create()` 的 `manifest` **服务端必填**，空值抛 `ValidationError`。
要从已有版本派生用 `createFromSource()`，那里 `manifest` 不传即沿用源版本。

⚠️ **创建版本不等于对外生效** —— 需再调 `agent.updateRouting()` 切流。

### 会话

```ts
// 创建与获取
const session = await agent.sessions.create({ versionId? });
const session = await client.sessions.get(sessionId);
await agent.sessions.list({ offset?, limit? });   // 自动按 AgentId 收窄
await client.sessions.list({ offset?, limit? });  // 全租户

// 控制面
await session.info();              // 读取最新数据（SessionInfo）
await session.messages({ limit: 100, eventTypes: ['USER', 'ASSISTANT'] });
await session.migrate(versionId);  // 原沙箱热更新配置，sessionId 不变

// 数据面
await session.connect();
await session.prompt(input, { onChunk?, signal?, onQuestion? });
const unsub = session.subscribe(listener);
await session.cancel();
await session.setModel(modelId);   // @experimental
await session.disconnect();

session.sessionId / session.agentId
session.connectionState   // 'CLOSED' | 'CONNECTING' | 'OPEN' | ...
```

`prompt()` 未连接时会自动 `connect()`。同一 session 的并发 `prompt` 自动排队（ACP 协议要求），无需自己加锁。

全部列表方法的 `limit` 上限统一为 **100**（导出常量 `MAX_PAGE_LIMIT`），超限由 SDK
本地抛 `ValidationError`、不发请求。手动翻页直接用这个常量作步长。

`prompt()` **没有请求超时** —— 服务端不响应时会一直等待。需要上限请传 `signal`（`AbortSignal.timeout(ms)`），SDK 会在 abort 时向服务端发 `session/cancel`。

模型调用 `AskUserQuestion` 工具向用户提问时，SDK 把提问交给 `onQuestion`，用它返回的回答（提交或跳过）回复 Agent；不传时 SDK 回复跳过。详见 [API 参考 · 向用户提问](./api.md#向用户提问)。

`migrate()` 的典型场景是「改完配置让运行中的测试会话立即生效」—— 沙箱不重启，上下文与 ACP 连接都保留。允许在 `FAILED` 状态迁移，便于配置写错后救回原会话。

### 多模态输入

`prompt()` 的 `input` 传 `ContentBlock[]` 即可混合文本与图片：

```ts
const res = await session.prompt([
    { type: 'text', text: '这张图片是什么颜色？请只回答颜色名。' },
    { type: 'image', data: pngBase64, mimeType: 'image/png' },   // base64 不带 data: 前缀
]);
```

`ContentBlock` 是 ACP 原生判别联合，支持 `text` / `image` / `audio` / `resource_link` / `resource`。

三个坑：

- **模型要挑真正会读图的** —— `BuiltinModel.SupportsImages` 只是服务端声明。实测 `glm-5v-turbo` / `kimi-k2.6` 能读出图片内容，而 `deepseek-v4-flash` / `minimax-m3` 虽然同样声明支持，却回复「没有看到图片」，且 `stopReason` 仍是 `end_turn`。**光看 `stopReason` 判断不出图片是否生效**
- **模型绑在版本上** —— 只传给 `agents.create()` 不生效，必须在 `versions.create({ model })` 上指定
- **base64 必须是完整有效的图片** —— 残缺图片被模型 provider 以 400 拒参，表现为 `stopReason='refusal'`

细节见 [API 参考 §7 多模态输入](./api.md#多模态输入)。

### 两段凭证如何缝合

调用方不需要感知，但排障时有用：

```
DescribeAgentSession（云 API，TC3 签名，每次建连都请求）
    → { SessionId, EndpointSet, ... }

DescribeUserAccessToken（云 API）
    → OneID access_token（用户级，跨 session 复用；SDK 内部缓存 + 临期刷新 + 并发合并）

ACP 建连：{EndpointSet[0].Url}/v1/agents/acp
    Authorization: Bearer <oneid-token>
    X-Agent-Session-Id: <sessionId>
```

两个细节：

- **Host 模式寻址** —— `agentId` 编码在接入点地址的子域里，URL 路径固定为 `/v1/agents/acp`。**不要自己拼域名**（多地域 / 私有化由服务端配置决定）
- **`sessionId` 走请求头** —— OneID token 是用户级凭证，claims 里没有 sessionId

### Manifest

```ts
const manifest = new ManifestBuilder()
    .systemPrompt('你是日志分析专家')
    .skills(['sk-log-parse'])          // 引用已有 skill，可多次调用累加
    .experts(['ex-ops'])
    .secret('API_KEY', '${source.api_key}')
    .envVar('TZ', 'Asia/Shanghai')
    .set('welcome_message', '你好')     // → metadata.welcome_message
    .build();                            // → JSON 字符串
```

`systemPrompt` 与 `skills` 至少要有一个，否则 `build()` 抛 `ValidationError`。

有两类配置**不由 builder 承载**，写在 manifest 里会与服务端写入重复：

- **MCP** —— 走 `agents.create({ connectorIds })` 或 `version.update({ connectorIds })`，
  服务端把每个连接器物化成一条 `mcp_servers` 网关条目。`connectorIds` 是最终要绑的
  完整集合，解绑直接从列表里去掉即可
- **A2A Inbound 技能** —— 走 `agent.a2a.update({ skills })`，服务端在处理该 Action 时
  回写 manifest 的 `a2a.skills`

`set(key, value)` 写入 **`metadata.<key>`** 而非顶层 —— 顶层字段是封闭白名单，
未识别的顶层 key **不报错但会被服务端静默丢弃**（表现为「设置了但没生效」），
`metadata` 是唯一的自由扩展出口。
`set('version', ...)` 被拒绝（schema 版本由 builder 固定）。

Manifest 在协议层是 **JSON 字符串**。读取时需自行 `JSON.parse`。

### A2A Inbound（对外提供能力）

```ts
(await agent.info()).A2AConfig;                    // 读取当前配置
await agent.a2a.update({ enabled: true, skills }); // 开启并宣告技能
await agent.a2a.update({ enabled: false });        // 关闭，保留已宣告的技能
```

`A2AEnabled` 与 `A2AStatus` **不同源**：前者是你的声明，后者是 registry 里 card 的真实状态。注册由开关**直接触发**，不需要发布版本 —— 开启后一次调用即 `REGISTERED`，关闭后转为 `DISABLED`（区别于从未开启的 `NONE`）。

`A2AEndpoint` 一旦分配就长期保留，停用后仍回显 —— **判断能否对外调用看 `A2AStatus`，别看 endpoint 是否非空**。

### A2A Outbound（调用外部 Agent）

入口只有 `agent.externalAgents`，查询的三种视图由 `bound` 切换。

```ts
// 找可以绑定的（UNBOUND 视图，服务端自动排除自身）
// ⚠️ 务必带 versionId：绑定按 (AgentId, VersionId) 存储
const candidates = await agent.externalAgents.list({
    bound: 'UNBOUND',
    versionId,
});
const a2aAgentId = candidates.items[0].A2AAgentId;

const { bindingId } = await agent.externalAgents.bind(a2aAgentId, { versionId });
await agent.externalAgents.list({ versionId });   // 默认 bound='BOUND'，只返回已绑定项
await agent.externalAgents.get(a2aAgentId);
await agent.externalAgents.unbind(bindingId, { versionId });
```

`bound` 三种取值：`'BOUND'`（默认，已绑定）/ `'UNBOUND'`（可绑定）/ `'ALL'`（全集）。

外部 Agent 由 **Agent Registry** 注册管理 —— SDK 不提供注册与注销入口，
只做绑定/解绑这层可逆操作。

### 内置模型

```ts
const { items } = await client.models.list({ offset?, limit? });
const model = items.find(m => m.Status === 'ENABLED')?.ModelId;
```

控制面**不校验** `model` 合法性（接受任意字符串），填错只在数据面 prompt 时才暴露，
所以别盲填模型名。`SupportsImages` 仅表示服务端声明支持，选型需实测校验回复内容。

### 目录资源（连接器 / 技能 / 专家）

三类资源的**配置入口不统一**，这是最容易配错的地方：

| 资源 | 查询 | 配置入口 | 最终落点 |
|---|---|---|---|
| 连接器（MCP） | `client.connectors.list()` | `connectorIds`（Action 入参） | 服务端物化成 manifest 的 `mcp_servers` |
| 技能 | `client.skills.list()` | `ManifestBuilder.skills()` | manifest 的 `skills` |
| 专家 | `client.experts.list()` | `ManifestBuilder.experts()` | manifest 的 `experts` |

技能与专家进 manifest，连接器**不进** —— 只把 ID 交给服务端，由它查网关地址后物化。

```ts
// 1. 查
const skills = await client.skills.list('BUILTIN', { limit: 50 });
const experts = await client.experts.list('BUILTIN');
const connectors = await client.connectors.listActive();

// 2. 配（三者可同时传，服务端各步操作的 manifest 字段互不相交）
const agent = await client.agents.create({
    agentName: '运维助手',
    manifest: new ManifestBuilder()
        .systemPrompt('你是运维专家')
        .skills(skills.items.map(s => ({ type: 'builtin', id: s.SkillId })))
        .experts(experts.items.map(e => ({ type: 'builtin', id: e.ExpertId })))
        .build(),
    connectorIds: connectors.items.map(c => c.ConnectorId),  // 独立入参
});
```

`source` 入参是**数据通路判别而非筛选条件**，必填。注意专家侧只认
`BUILTIN` / `CUSTOM`，**没有 `AUTHORIZED`**（与技能不同），传了会被服务端拒。

**改绑定直接传最终集合**，服务端按它做全量覆盖：

```ts
const manifest = JSON.parse(String((await v.info()).Manifest));
manifest.system_prompt = '改点东西';
await v.update({ manifest, connectorIds: ['conn-1'] });  // 其余连接器自动解绑
await v.update({ connectorIds: [] });                    // 解绑全部
```

回传 manifest 时不需要为连接器做任何处理 —— 服务端只收敛网关形态的连接器条目，
自己声明的直连 MCP 与 A2A 出站条目 `a2a-agents` 原样保留。

⚠️ 服务端**不校验** skill / expert ID 的存在性（`builtin` / `custom` 不查库，
`authorized` 查不到也只 Warn）。填了不存在的 ID 依然创建成功，但该能力运行期静默缺失，
只能在对话时发现 —— ID 建议直接取自 `list()` 的返回，不要手写。

---

## 错误处理

```ts
import { ConflictError, NotFoundError, RateLimitError } from '@tencent-ai/managed-agent-sdk';

try {
    await version.update({ model });
} catch (err) {
    if (err instanceof ConflictError) {
        // 服务端拒绝的操作
    } else if (err instanceof NotFoundError) {
        // 资源不存在
    }
    // 排障三件套
    console.error(err.capiCode, err.requestId, err.message);
}
```

| 错误类 | HTTP | 云 API Code |
|---|---|---|
| `InvalidRequestError` | 400 | `InvalidParameter.*` / `InvalidParameterValue.*` / `MissingParameter` / `InvalidAction` |
| `AuthError` | 401 | `AuthFailure.*`（下面两个除外） |
| `PermissionDeniedError` | 403 | `UnauthorizedOperation.*` / `AuthFailure.UnauthorizedOperation` / `AuthFailure.EntitlementRequired` |
| `NotFoundError` | 404 | `ResourceNotFound.*` |
| `ConflictError` | 409 | `FailedOperation.*` |
| `RateLimitError` | 429 | `LimitExceeded.*` / `RequestLimitExceeded` |
| `ServerError` | 500 | `InternalError.*`，以及未列出的其余错误码 |
| `ServiceUnavailableError` | 503 | `ResourceUnavailable.*` / `ResourceInsufficient.*` |
| `NetworkError` | — | 无 code（请求可能未到达服务端） |
| `TimeoutError` | — | 客户端超时 |
| `ValidationError` | — | 本地校验失败，未发请求 |
| `AcpNetworkError` | — | ACP 建连失败或长连接中断 |
| `AcpProtocolError` | — | ACP 报文不合规、响应形状异常 |

前 9 个继承自 `CapiError`，携带 `capiCode` / `type` / `requestId` / `retryable`。
`TimeoutError` / `ValidationError` / `AcpNetworkError` / `AcpProtocolError` 直接继承
`CloudAgentError`，**没有** `capiCode` 与 `retryable`，`instanceof CapiError` 捕不到它们。

**`NetworkError` 与 `TimeoutError` 要特别对待** —— 它们意味着**无法判断服务端是否已执行**。重试非幂等接口前先调对应 `Describe*` 确认状态。

---

## 注意事项

以下是使用中容易踩的行为细节，SDK 对这些不做兜底，按下面的方式处理：

### A2A skills 要从 Manifest 读

`agent.info()` 返回的 `A2AConfig` **不含 skills**，读技能清单需要读取版本的 Manifest：

```ts
const v = await agent.versions.get(defaultVersionId);
const skills = JSON.parse((await v.info()).Manifest ?? '{}')?.a2a?.skills;
```

### 外部 A2A 凭证无法轮换

外部 Agent 的凭证暂不支持修改，只能"注销 + 重注册"，而**注销会连带删除所有绑定关系**。生产环境请谨慎。

### `ActiveSessionCount` 缺省不等于 0

`ActiveSessionCount` 字段缺省表示「未统计」，与「统计为 0」不同——字段缺省时应回退占位展示，不能当 0。

---

## 完整 API 参考

每个接口的入参、出参字段与协议细节见 [API 参考](./api.md)。

