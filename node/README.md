# @tencent-ai/managed-agent-sdk

腾讯云 **WorkBuddy 企业版 Managed Agent** 的 Node.js SDK。

控制面走腾讯云 API（TC3 签名），数据面走 ACP 协议，两段凭证由 SDK 内部缝合。

```bash
npm i @tencent-ai/managed-agent-sdk @agentclientprotocol/sdk
```

> **Node.js 18+**。控制面依赖 `tencentcloud-sdk-nodejs-common`（Node-only），不支持浏览器。
> `@agentclientprotocol/sdk` 是 peer 依赖，需一并安装。

## 凭证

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

数据面（ACP）的凭证由 SDK 用这套密钥自动换取并缓存，无需单独配置。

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

// 2. 创建测试版本
const version = await agent.versions.create({ versionType: 'test' });

// 3. 创建会话（拉起沙箱，按时长计费）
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
agent.snapshot.AgentId      // ✅ 与云 API 文档一致
agent.snapshot.agentId      // ❌ 不存在
```

这样你能拿云 API 文档和抓包直接对照排查。**入参**则是 camelCase 便利层（`agentName` / `versionType`），因为入参属 SDK 设计自由度，不涉及与文档对照。

代价是服务端的几个契约缺陷会直接暴露给你，见下方[已知问题](#已知问题)。

### ② 不做控制面自动重试

请求失败直接抛异常，SDK **不重试**。原因：`Create*` 非幂等且服务端不提供 `ClientToken` —— 重试 `CreateAgentSession` 会**重复拉起沙箱并产生真实费用**。

异常上的 `retryable` 仅作信息提示，SDK 自身不据此行动。

唯一例外是 ACP SSE 断线重连（`Last-Event-ID` 断点续传，**不重放 prompt**）—— 那是连接层状态恢复，与请求重试是两回事。

### ③ 会话即沙箱，会计费

`sessions.create()` 每次调用都拉起一个真实沙箱，按时长计费。用完记得 `disconnect()`。

---

## 能力范围

本 SDK **只覆盖 Agent 生命周期与对话**：

| 域 | 覆盖 |
|---|---|
| Agent 增删改查 / 流量分发 | ✅ |
| 版本管理（default / test / prod） | ✅ |
| 会话与 ACP 对话 | ✅ |
| A2A Inbound（对外提供能力） | ✅ |
| A2A Outbound（调用外部 Agent） | ✅ |

**以下域不在 SDK 范围内**，请用控制台或直接调云 API：

```
Skill 管理        Expert 管理       ScheduledTask 定时任务
ChannelBinding    Monitor 监控      Entitlement 权益
```

Manifest 里可以**引用**已有 skill / expert（填 ID），但创建与管理它们需走控制台。

需要调用未封装的 Action 时用逃生舱：

```ts
await client.capi.call('DescribeSkillList', { Offset: 0, Limit: 20 });
```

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
await client.agents.get(agentId);
await client.agents.list({ offset?, limit?, filters?, sortBy?, sortDirection? });

// 实例级
await agent.update({ agentName?, description?, avatarUrl? });
await agent.updateRouting([{ VersionId: 'ver-1', Weight: 1 }]);
await agent.delete();

agent.agentId / agent.agentName / agent.snapshot / agent.routing
```

`updateRouting` 有本地校验：`VersionId` 不重复、`0 < Weight <= 1`、权重之和为 1（容差 `1e-9`）。
**`routing` 必须非空** —— 服务端禁止用空数组全量下线（返回 `InvalidParameter.RoutingRequired`），
要下线 Agent 请用 `agent.delete()`。

`connectorIds` 会被服务端物化成 `default` 版本 manifest 里的 `mcp_servers` 网关条目，
因此 `manifest` 里不应自带这些条目。

### 版本

```ts
await agent.versions.create({ versionType: 'test' | 'prod', model?, manifest?, description?, sandboxTemplateId? });
await agent.versions.createFromSource({ sourceVersionId, versionType, ... });
// VersionType filter 的值是大写枚举（DEFAULT / TEST / PROD）
await agent.versions.list({ filters: [{ name: 'VersionType', values: ['PROD'] }] });
await agent.versions.get(versionId);

await version.update({ model?, manifest?, description?, sandboxTemplateId?, connectorIds? });
```

三态模型：

| 出参 `VersionType` | 产生方式 | 可编辑 |
|---|---|---|
| `DEFAULT` | `agents.create()` 时自动创建，唯一 | ✅ |
| `TEST` | `versions.create({ versionType: 'test' })` | ✅ |
| `PROD` | `versions.create({ versionType: 'prod' })` | ❌ 冻结 |

入参 `versionType` 用小写（SDK 转 `IsTest` 下发），读回来的 `VersionType` 是大写枚举。

**`versionType` 强制必填** —— 服务端入参是 `IsTest: boolean`，漏传即 `false` 即发布 prod。SDK 要求显式指定，杜绝"漏传静默发正式版"。

`prod` 版本调 `update()` 会被 SDK 本地拦截（按 `VersionType === 'PROD'` 判定），省一次注定失败的往返。

⚠️ **创建 prod 版本不等于对外生效** —— 需再调 `agent.updateRouting()` 切流。

### 会话

```ts
// 创建与获取
const session = await agent.sessions.create({ versionId? });
const session = await client.sessions.get(sessionId);
await agent.sessions.list({ sortBy?, sortDirection? });   // 自动按 AgentId 收窄
await client.sessions.list({ sortBy?, sortDirection? });  // 全租户

// 控制面
await session.info();
await session.messages({ limit: 100, eventTypes: ['USER', 'ASSISTANT'] });  // limit ≤ 100
await session.migrate(versionId);  // 原沙箱热更新配置，sessionId 不变

// 数据面
await session.connect();
await session.prompt(input, { onChunk?, signal? });
const unsub = session.subscribe(listener);
await session.cancel();
await session.setModel(modelId);   // @experimental
await session.disconnect();

session.connectionState   // 'CLOSED' | 'CONNECTING' | 'OPEN' | ...
```

`prompt()` 未连接时会自动 `connect()`。同一 session 的并发 `prompt` 自动排队（ACP 协议要求），无需自己加锁。

`prompt()` **没有请求超时** —— 服务端不响应时会一直等待。需要上限请传 `signal`（`AbortSignal.timeout(ms)`），SDK 会在 abort 时向服务端发 `session/cancel`。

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
CreateAgentSession（云 API，TC3 签名）
    → { SessionId, ChatEndpoint }

DescribeUserAccessToken（云 API）
    → OneID access_token（用户级，跨 session 复用；SDK 内部缓存 + 临期刷新 + 并发合并）

ACP 建连：{ChatEndpoint}/v1/agents/acp
    Authorization: Bearer <oneid-token>
    X-Auth-Method: oneid
    X-Agent-Session-Id: <sessionId>
```

两个细节：

- **Host 模式寻址** —— `agentId` 编码在 `ChatEndpoint` 的子域里，URL 路径固定为 `/v1/agents/acp`。**不要自己拼域名**（多地域 / 私有化由服务端配置决定）
- **`sessionId` 走请求头** —— OneID token 是用户级凭证，claims 里没有 sessionId

### Manifest

```ts
const manifest = new ManifestBuilder()
    .systemPrompt('你是日志分析专家')
    .skills(['sk-log-parse'])          // 引用已有 skill，可多次调用累加
    .experts(['ex-ops'])
    .mcpServer({ name: 'fs', command: 'npx', args: ['-y', '@mcp/fs'] })
    .mcpServer({ name: 'remote', url: 'https://mcp.example.com' })
    .secret('API_KEY', '${source.api_key}')
    .envVar('TZ', 'Asia/Shanghai')
    .a2aSkills([{ id: 'sk-1', name: '日志分析' }])
    .set('future_field', {})            // 逃生舱：写入 SDK 未建模的字段
    .build();                            // → JSON 字符串
```

`systemPrompt` 与 `skills` 至少要有一个，否则 `build()` 抛 `ValidationError`。

Manifest 在协议层是 **JSON 字符串**（架构决策：避免每次 schema 演进都要重新登记云 API）。读取时需自行 `JSON.parse`。

### A2A Inbound（对外提供能力）

```ts
agent.a2a.get();                                   // 读快照，不发请求
await agent.a2a.update({ enabled: true, skills });
await agent.a2a.enable({ skills? });
await agent.a2a.disable();
```

`A2AEnabled` 与 `A2AStatus` **不同源**，必须分开看：前者是你在 default 版本里的声明，后者是 registry 里 card 的真实状态。"开关已开但未发布 prod"时 `A2AEnabled=true` 而 `A2AStatus='NONE'` —— 此时对外调不通。

### A2A Outbound（调用外部 Agent）

```ts
// 租户级：注册
const { a2aAgentId } = await client.externalAgents.register({
    name: '外部助手',
    endpoint: 'https://a2a.partner.com',
    skills: [{ id: 'sk-1', name: '翻译' }],
    credential: { Authorization: 'Bearer xxx' },
});
// agentId 是必填位置参数：绑定状态的归属主体
await client.externalAgents.listAvailable(agentId, { offset?, limit? });
await client.externalAgents.unregister(a2aAgentId);

// Agent 级：绑定
const { bindingId } = await agent.externalAgents.bind(a2aAgentId);
await agent.externalAgents.list();
await agent.externalAgents.get(a2aAgentId);
await agent.externalAgents.unbind(bindingId);
```

`register()` 会本地拦截内网地址（`localhost` / `10.x` / `192.168.x` / `169.254.169.254` 等），降低把内部服务误注册为外部 A2A 的风险。真正的 SSRF 防线在服务端。

### 内置模型

```ts
const { items } = await client.models.list({ offset?, limit?, filters? });
const model = items.find(m => m.Status === 'ENABLED')?.ModelId;
```

控制面**不校验** `model` 合法性（接受任意字符串），填错只在数据面 prompt 时才暴露，
所以别盲填模型名。`SupportsImages` 仅表示服务端声明支持，选型需实测校验回复内容。

### 沙箱模板

```ts
const tpl = await client.sandboxTemplates.create({
    displayName: '生产 VPC 沙箱',
    networkMode: 'VPC',          // 或 'PUBLIC'（默认）
    vpcId, subnetIds, securityGroupIds,   // 仅 VPC 模式，最多 1 子网 / 3 安全组
});
await client.sandboxTemplates.list({ status: 'ACTIVE', networkMode? });
await client.sandboxTemplates.delete(templateId);   // → { referencedVersionCount }
```

只有增 / 查列表 / 删：AGS 不提供 Update，模板不可变，改配置需删除重建；列表项即完整详情，故无单查。

`create()` 是**异步两阶段**：只保证「AGS 已受理」，返回 `Status: 'CREATING'`（不会是 `ACTIVE`），
由服务端后台轮询收敛。AGS 受理失败时**不抛异常**，而是返回 `Status: 'FAILED'` 的记录，
需要区分时检查返回值的 `Status`。

模板只能在**版本级**绑定（`versions.create` / `createFromSource` / `version.update` 的
`sandboxTemplateId`），`agents.create()` 不支持。VPC 模板还要
`RouteStatus === 'ACTIVE' && RouteEffective === true` 才真正可绑定。

---

## 错误处理

```ts
import { ConflictError, NotFoundError, RateLimitError } from '@tencent-ai/managed-agent-sdk';

try {
    await version.update({ model });
} catch (err) {
    if (err instanceof ConflictError) {
        // 服务端拒绝：如修改已冻结的 prod 版本
    } else if (err instanceof NotFoundError) {
        // 资源不存在
    }
    // 排障三件套
    console.error(err.capiCode, err.requestId, err.message);
}
```

| 错误类 | HTTP | 云 API Code |
|---|---|---|
| `InvalidRequestError` | 400 | `InvalidParameter.*` / `MissingParameter` |
| `AuthError` | 401 | `AuthFailure.*` |
| `PermissionDeniedError` | 403 | `UnauthorizedOperation` / `AuthFailure.UnauthorizedOperation` |
| `NotFoundError` | 404 | `ResourceNotFound.*` |
| `ConflictError` | 409 | `FailedOperation.*` |
| `RateLimitError` | 429 | `LimitExceeded` / `RequestLimitExceeded` |
| `ServerError` | 500 | `InternalError` |
| `ServiceUnavailableError` | 503 | `ResourceUnavailable` / `ResourceInsufficient` |
| `NetworkError` | — | 无 code（请求可能未到达服务端） |
| `TimeoutError` | — | 客户端超时 |

全部继承自 `CapiError`，携带 `capiCode` / `type` / `requestId` / `retryable`。

**`NetworkError` 与 `TimeoutError` 要特别对待** —— 它们意味着**无法判断服务端是否已执行**。重试非幂等接口前先调对应 `Describe*` 确认状态。

---

## 已知问题

以下是**服务端契约缺陷**，SDK 按设计原则不做兜底（客户端各自兜底会漏，且让同一份数据在多处呈现不同形状）。已登记待服务端修复：

### 沙箱模板的时间零值不是 `undefined`

Agent / Version / Session 域的时间字段是 RFC3339 字符串 + `omitempty`，无值即字段缺省，
判空用 `if (!t)` 即可。**沙箱模板域例外** —— 它的 `CreatedTime` / `ModifiedTime` 由 Go
`time.Time` 序列化且不带 `omitempty`，而 Go 的 `omitempty` 对 struct 不生效，零值会
输出成看似合法的 `'0001-01-01T00:00:00Z'`：

```ts
// ⚠️ 这两种写法都拦不住
const t1 = tpl.CreatedTime ?? '';        // '0001-01-01T00:00:00Z' 不是 null
if (!tpl.CreatedTime) { /* ... */ }      // 非空字符串，判断为 false

// ✅ 检查前缀
const valid = tpl.CreatedTime && !tpl.CreatedTime.startsWith('0001-01-01')
    ? tpl.CreatedTime : undefined;
```

### A2A skills 读不回来

`agent.a2a.get()` **不返回 skills** —— 服务端 `AgentInfo` 出参受白名单限制，且缺独立的读接口。当前只能绕道：

```ts
const v = await agent.versions.get(defaultVersionId);
const skills = JSON.parse(v.snapshot.Manifest!)?.a2a?.skills;
```

### 外部 A2A 凭证无法轮换

服务端缺 `ModifyExternalAgentCredential`，只能"注销 + 重注册"，而**注销会连带删除所有绑定关系**。生产环境请谨慎。

### `ActiveSessionCount` 缺省不等于 0

服务端带 `omitempty` 且用指针区分「未统计」与「统计为 0」，且只有 `DescribeAgent`
读路径填充。字段缺省时应回退占位展示，不能当 0。

---

## 完整 API 参考

每个接口的入参、出参字段与协议细节见 [API 参考](./api.md)。

