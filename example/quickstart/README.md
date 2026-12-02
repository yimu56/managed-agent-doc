# 最小可用示例

接一个已有 Agent 做对话的最短路径。与 [`../node/main.mjs`](../node/main.mjs) 的分工：
那个示例覆盖约 30 个 API 调用点（建 Agent、建版本、改元信息、清理），是用来**摸清
平台能力面**的；这里是**接入自己业务**的模板，五个步骤全部围绕一次真实对话。

| 步骤 | 做什么 | 对应文档 |
|---|---|---|
| ① 选 Agent | 环境变量指定 → 按名字查重 → 都没有才新建 | [§4 Agent 管理](../../node/README.md#4-agent-管理) |
| ② 选会话 | 复用已有 `IDLE` / `ACTIVE` 会话，没有再新建 | [§6.2 本 Agent](../../node/README.md#62-本-agent) |
| ③ 对话 | 流式输出，结构化处理 `stopReason` / `refusal` / `usage` | [§7 对话（数据面）](../../node/README.md#7-对话数据面) |
| ④ 对账 | 对比本轮 `usage`、上下文水位、`messages()` 落库用量 | [§读 token 用量](../../node/README.md#读-token-用量) |
| ⑤ 收尾 | 只断 ACP 连接，会话保留 | [§3 会话即沙箱](../../node/README.md#会话即沙箱且不会自动回收) |

## 跑起来

Node ≥ 20.19。两种控制面后端二选一，与 `../node` 示例一致 —— 检测到
`WORKBUDDY_API_KEY` 时用 WorkBuddy OpenAPI，否则用腾讯云 API。

**腾讯云 API**（子账号需已绑定企业身份）：

```bash
export TENCENTCLOUD_SECRET_ID=AKID...
export TENCENTCLOUD_SECRET_KEY=...
```

**WorkBuddy OpenAPI**：

```bash
export WORKBUDDY_ENTERPRISE_ID=...
export WORKBUDDY_API_KEY=ck_...
```

专享 / 私有化环境还要设 `WORKBUDDY_ENDPOINT=https://<租户服务域名>`：`ck_` 只在其签发环境内
有效，打 SaaS 主站会返回 `401 {"message":"not_found"}`。

也可以把凭证写进同目录的 `.env`，脚本启动时自动读取（命令行 export 优先，
文件已被 `.gitignore` 忽略）：

```bash
cp .env.example .env      # 编辑 .env 填入凭证
cd example/quickstart
npm install
node demo.mjs "用三行话说明这个 Agent 能做什么"
```

提问文本不传时使用示例默认值（见 `demo.mjs` 里的 `PROMPT`）。在终端里运行完一轮后会进入交互模式，
可以接着问（复用同一条 ACP 连接），直接回车退出。

## 可选环境变量

| 变量 | 作用 |
|---|---|
| `AGENT_ID` | 指定 Agent，跳过按名字查找 |
| `AGENT_NAME` | 按名字查找 Agent，默认 `quickstart-demo` |
| `SESSION_ID` | 指定会话，跳过会话列表查询 |
| `DEMO_MODEL` | 需要新建 Agent 时用的模型，默认 `auto` |
| `PROMPT_TIMEOUT_MS` | 单轮时长上限，默认 `180000`，到点发 `session/cancel` |

## ⚠️ 会产生费用

- **新建会话**拉起真实沙箱，计费仅在云 API 链路；沙箱**不随空闲回收**，也没有销毁接口
- **每轮对话**消耗 token

所以脚本只在确实找不到可用资源时才创建：Agent 先按名字 `list()` 查重（`create()`
非幂等，服务端不做同名校验），会话优先复用 `IDLE` / `ACTIVE`。跑完只 `disconnect()`，
下次运行接着用同一个会话。

清理这次建出来的 Agent —— 它会连同版本与会话一起删除：

```bash
AGENT_NAME=quickstart-demo node -e "
import('@tencent-ai/managed-agent-sdk').then(async (m) => {
  const c = new m.ManagedAgentClient({ logger: { level: 'error' } });
  const page = await c.agents.list({ limit: 100 });
  for (const a of page.items.filter((x) => x.AgentName === process.env.AGENT_NAME)) {
    await c.agents.get(a.AgentId).then((x) => x.delete());
    console.log('已删除', a.AgentId);
  }
});"
```

## 代码里刻意处理的几处

这几条都是从文档里挑出来的「不看就会踩」的点，逐个都用代码显式处理了：

**回复文本不在 `prompt()` 的返回值里** —— 只能从 `onChunk` 的 `agent_message_chunk`
按顺序拼。返回值只给 `stopReason` / `usage` / `traceId`。

**`stopReason === 'refusal'` 必须单独判** —— 被拒绝时服务端会把错误信息**塞进回复正文位**
（如「429 企业总额度已用尽」），既不抛异常也不是模型输出。不判就会把它当成回答展示给用户。
`refusal` 的每个字段都可能缺失，分支判断优先看 `details` 而不是 `category`。

**`prompt()` 没有请求超时** —— 服务端不响应时会一直等。用 `AbortSignal` 自己兜底，
abort 时 SDK 会向服务端发取消。

**取消后 `stopReason` 仍是 `end_turn`** —— 与正常结束无法区分，判断是否取消只能看自己
设的 abort 标记。

**上下文水位要用 `readUsageUpdate()` 读** —— `inputTokens` / `model` 等字段是服务端扩展，
不在 ACP 上游类型里，直接访问属性会编译报错。水位（`used` / `size`）与本轮消耗（`usage`）
是两个口径，不能混着算钱。

**`messages()` 的用量只统计正常收尾的轮次** —— 反问、工具失败、用户取消都不写，
求和结果低于真实消耗。代码里用「有没有 `TokenUsage`」筛，等价于按轮次聚合。

**建连错误与对话错误分开处理** —— `AcpAuthError`（401 / 403）重连无意义，要换会话；
`AcpNetworkError` 可以重连。`client.agents.get()` / `sessions.get()` 都会真发一次请求，
所以 `AGENT_ID` / `SESSION_ID` 填错在这里就会以 `NotFoundError` 暴露，而不是等到对话。

## 类型检查

`demo.mjs` 用 JSDoc 标注了类型，配 `jsconfig.json` 可以离线校验 —— 它同时也验证了
示例里用到的 SDK 类型是否与当前安装版本一致：

```bash
npm run typecheck
```
