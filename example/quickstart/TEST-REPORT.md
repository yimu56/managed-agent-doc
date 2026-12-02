# 测试报告：managed-agent-sdk 0.0.7 实测

测试时间：2026-12-02 10:50 ~ 11:10
环境：Windows / Node.js v22.23.4 / `@tencent-ai/managed-agent-sdk` 0.0.7
接入方式：WorkBuddy OpenAPI（`pt_` 前缀幻影令牌，走 `Authorization: Bearer`）

## 结论

SDK 与文档基本一致，主链路全部跑通。发现 **3 处与文档不符**、**2 处文档未覆盖**，
下面逐条给出证据。

---

## 一、成功项

| 用例 | 结果 |
|---|---|
| 鉴权与客户端构造 | ✅ |
| Agent 列表 / 模型 / 技能 / 专家 / 连接器目录 | ✅ 25 个模型全 ENABLED，技能 80051、专家 64304、连接器 98 |
| 新建 Agent（`agents.create` + ManifestBuilder） | ✅ `01M4TBXRFJXWFBET06Z82SAJM4`，自动建出 `default` 版本 |
| 新建会话 | ✅ `2109950138386931712`，状态 `ACTIVE` → `IDLE` |
| 流式对话 + 文本拼接 | ✅ 207 个 `agent_message_chunk` 拼出 418 字 |
| `usage` 结构化返回 | ✅ `inputTokens 96607 / outputTokens 2058 / cachedReadTokens 75264` |
| `traceId` 透传与回显 | ✅ 传入值原样回到 `res.traceId` |
| 上下文水位（`readUsageUpdate`） | ✅ `used/size` 正确 |
| `messages()` 落库用量对账 | ✅ 按轮次聚合正确 |
| 会话复用（第二次运行） | ✅ 复用同名 Agent 与 IDLE 会话，不重复建沙箱 |
| 取消（`AbortSignal`） | ✅ 见下 |
| 错误分支 `NotFoundError` | ✅ Agent / 会话填错都能准确识别 |
| `disconnect` → 会话保留 | ✅ 重连后继续对话正常 |

### 取消的行为（文档没写清楚的一点）

派生长任务，12 秒后 abort：

```
REJECTED AbortError | Prompt aborted | chunks = 0 | 用时 12935 ms
中断后 5 秒内新增 chunk = 0
```

- `prompt()` 以 `AbortError` reject，**不是** resolve 出 `stopReason=cancelled` ——
  这与 SDK 文档 §7 一致，但和 `acp/README.md §4.6`（"`session/prompt` 返回
  `stopReason: cancelled`"）矛盾。**SDK 路径下拿不到 `cancelled`**。
- 取消生效很快：abort 后没有再收到任何 `agent_message_chunk`。
- 注意 `chunks = 0` 是因为这 13 秒全部在输出 `agent_thought_chunk`（281 个），正文还没开始。
  这也说明 **首包延迟可能是十几秒的纯思考**，做超时要按这个量级设。

---

## 二、与文档不符（3 处）

### 1. `enterpriseId` 要填 OpenAPI 路径里的那一段，不是 19 位数字 ID

文档（`node/README.md` §OpenApiOpts、`acp/README.md` §2.4）只说"企业 ID"，没有说明取哪个值。

- 用 19 位数字的企业 ID → `403 PermissionDeniedError: token is not authorized for this enterprise`
- 用 OpenAPI 路径里的那一段（如 `your-enterprise-id`）→ ✅ 正常

从 SDK 源码看，OpenAPI 路径是 `/v2/enterprises/{enterpriseId}/managedagent`，这个
`{enterpriseId}` 段就是它。**建议文档补一句实际取值示例**，这个坑第一次接入必踩。

### 2. 取消后的 `stopReason`：SDK 路径拿不到 `cancelled`

见上。`acp/README.md §4.6` 描述的是裸 ACP 的行为；SDK 因为 abort 会关连接，
`prompt()` 直接 reject。两处文档需要加一句"SDK 用户走 `AbortError`"。

### 3. 会话历史里 `Sequence` 不连续，且 user 消息的 Sequence 更小

实测 `session.messages()`：

```
4    USER   <第一轮提问>                              [usage 22632]
151  ASST   <第一轮回答>...
166  USER   <第二轮提问>
346  ASST   <第二轮回答>...                            [usage 22842]
```

`Sequence` 从 4 跳到 151，中间是 147 个流式事件。文档没说 `Sequence` 的含义，
按它排序是对的（顺序确实正确），但**不能当轮次号用**。

---

## 三、文档未覆盖（2 处）

### 1. `ActiveSessionCount` 与实际会话数不一致

```
Agent: quickstart-demo | 会话数: 0     ← ActiveSessionCount
  会话 2109950138386931712 IDLE        ← sessions.list() 实际有 1 个
```

会话处于 `IDLE` 时 `ActiveSessionCount` 返回 0。文档只说"缺省表示没有统计（不等于 0）"，
没说 **`IDLE` 不计入 Active**。要统计会话数应该用 `agent.sessions.list()`。

### 2. `auto` 模型最终落到哪个模型，`usage` 里查不到

`usage` 里没有 `model` 字段（文档说"服务端扩展字段，可能缺失"），这次确实没给。
想看实际路由到哪个模型，只能从 `usage_update` 通知里读：

```js
const u = readUsageUpdate(notification); // u.model
```

而 `prompt()` 返回值里没有。做成本核算的话只能依赖通知，代码要多留一手。

---

## 四、成本实测

| 阶段 | tokens |
|---|---|
| 第 1 轮（一句话提问） | 输入 22,484 / 输出 148 |
| 第 2 轮（同一会话追问） | 输入 45,145 / 输出 329（含上下文累积） |
| 第 3 轮（约 300 字正文） | 输入 96,607 / 输出 2,058 |
| 取消的那一轮 | 未记入（取消不写用量，符合文档） |

**输入 token 增长很快**：同一会话聊到第 3 轮就接近 10 万，因为每轮都带完整历史。
文档说"一句短输入对应近 2 万 input token 是正常的"，实测确实如此——系统提示词 + 技能
清单 + 历史占了绝大部分。**做成本预估要按"轮次 × 上下文累积"算，不能按输入字数算。**

---

## 五、环境踩坑（不影响 SDK）

测试时本机环境变量里有 `HTTPS_PROXY` / `NO_PROXY`，导致本地 mock 测试走不通。
记录一下：**`tencentcloud-sdk-nodejs-common` 只读小写 `http_proxy`**，不认
`HTTPS_PROXY` / `https_proxy`。这和 SDK 0.0.5 删掉 `proxy` 字段、改成"设环境变量"
的变更有关，建议文档明确写"变量名是小写 `http_proxy`"。

---

## 六、遗留资源

跑完示例会在目标企业下留下两类资源，都需要手工清理：

| 资源 | 说明 |
|---|---|
| Agent `<AgentId>` | 含 1 个 `default` 版本；`quickstart/` 建的叫 `quickstart-demo` |
| 会话 `<SessionId>` | 沙箱常驻，`IDLE` 不回收；服务端没有销毁接口 |

删除 Agent 会连带删除版本与会话：

```js
await client.agents.get('<AgentId>').then((a) => a.delete());
```

⚠️ 测试用的 `pt_` 幻影令牌跑完建议重置，不要留在任何 `.env` 里。
