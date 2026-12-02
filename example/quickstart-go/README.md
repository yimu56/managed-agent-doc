# Managed Agent Go 最小示例

不依赖任何第三方库，**只用 Go 标准库直接实现 ACP 协议**，连接一个已存在的 Agent 做一轮对话。
控制面走 WorkBuddy OpenAPI，数据面走 ACP over Streamable HTTP。

和 [`../quickstart/`](../quickstart/)（Node SDK 版）的区别：那个用官方 SDK，这个不依赖 SDK，
协议怎么跑的全在代码里，适合需要嵌进自有 Go 服务、或 SDK 覆盖不到的运行时。

```bash
go build -o quickstart-go .
./quickstart-go "用一句话介绍这个 Agent 的能力范围"
```

`CGO_ENABLED=0` 可以直接交叉编译，产物是单个静态二进制：

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o quickstart-go .
```

## 凭证

两种填法，二选一：

```bash
# ① 环境变量
export WORKBUDDY_ENTERPRISE_ID=your-enterprise-id
export WORKBUDDY_API_KEY=pt_xxx
export AGENT_ID=01M4TBXRFJXWFBET06Z82SAJM4

# ② 同目录 .env（该文件已在 .gitignore 里）
cp .env.example .env
```

| 变量 | 必填 | 说明 |
|---|---|---|
| `WORKBUDDY_ENTERPRISE_ID` | 是 | 取 OpenAPI 路径里的那段，**不是** 19 位数字企业 ID |
| `WORKBUDDY_API_KEY` | 是 | `pt_` 开头的幻影令牌走 `Authorization: Bearer`，其余走 `X-Api-Key` |
| `AGENT_ID` | 是 | 要连接的 Agent |
| `SESSION_ID` | 否 | 指定会话，跳过会话列表查询 |
| `WORKBUDDY_ENDPOINT` | 否 | 专享 / 私有化部署的租户域名，缺省走 `https://www.workbuddy.cn` |
| `PROMPT_TIMEOUT_SEC` | 否 | 本轮时长上限，默认 180 秒 |
| `HTTPS_PROXY` 等 | 否 | 走系统代理环境变量；代理不可达时会直接连不上 |

提问文本直接跟在命令后面，不用引号也支持多词。

## 调试开关

```bash
# 只列会话，不新建、不进对话、不取详情（纯只读）
./quickstart-go --list

# 附带控制面原始 JSON，用于核对字段名
./quickstart-go --list --raw
./quickstart-go "问题" --raw
```

两个开关都可与提问文本混用，解析时会先从参数里摘出来，不会被当成提问内容。

## 四个步骤

| 步骤 | 做什么 | 对应协议 |
|---|---|---|
| ① 会话 | 按 `SESSION_ID` 取 → 列会话挑 `IDLE`/`ACTIVE` 候选 → 逐个取详情补端点 → 都没有才新建 | `CreateAgentSession` / `DescribeAgentSession` / `DescribeAgentSessionList` |
| ② 建连 | GET 建 SSE 长连接，再走 `initialize`、`session/load` | `acp/README.md` §3.2、§4.1、§4.2 |
| ③ 对话 | `session/prompt`，流式打印正文、工具调用、上下文水位 | §4.3、§4.4 |
| ④ 统计 | `stopReason`、`usage`、`traceId`、事件分布，最后 DELETE 断开 | §3.5 |

## 代码结构

单文件 `main.go`，按职责从上到下分层：

| 位置 | 内容 |
|---|---|
| `controlPlane` | OpenAPI 鉴权头、请求、envelope 解析、网关拒绝的三种形态 |
| `tokenCache` | 数据面 token 缓存：到期前 5 分钟换新，`ExpiresIn` 缺失按 3600 秒 |
| `readSSE` | SSE 逐事件解析，含注释行（心跳）与多行 `data` 拼接 |
| `acpConn` | 连接生命周期：GET 长连接 + 重连、POST、DELETE，按 JSON-RPC `id` 分发 |
| `prompt` | 一轮对话：拼文本、解析 refusal、发 trace 头、超时发 `session/cancel` |
| `resolveSession` | 会话选取，尽量复用，避免多拉沙箱 |

## 刻意处理的坑

### 1. `defer cancel()` 会把没读完的 SSE 流一起取消

最容易踩、且不报错的一个。`http.Client.Do` 返回后，**响应体仍然绑定在请求的 context 上**：

```go
// 错：函数返回时 cancel 执行，后台 goroutine 刚开始读流就被取消
ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
defer cancel()
res, err := client.Do(req)
go readSSE(ctx, res.Body, ...)   // 读不到任何东西，且没有错误
```

现象是 `session/prompt` 的结果永远不回来，客户端只能等到自己超时；
但正文其实已经从 GET 的长连接推送过来了，看起来像「答完了却没结束」。

正确做法是 POST 不设响应头超时，交给上层 context 控制。客户端要区分
「响应头超时」和「响应体读完」，就不可能只用一个 context。

### 2. `session/prompt` 的结果可能从任一条流回来

POST 返回的 SSE 流、GET 的长连接流、或者一个 `application/json` 响应体，三种都可能
（`acp/README.md` §3.3）。所以不能「发完 POST 就在这条流上等结果」，必须三处都读，
按 JSON-RPC `id` 把结果和请求对应起来。这里的做法是共用一个 `pending` map：

```go
c.mu.Lock()
d := c.pending[key]
delete(c.pending, key)
c.mu.Unlock()
if d != nil { d.resolve(m) }
```

### 3. 建连与对话的超时要分开

`session/prompt` 要等整轮结束才返回，不能用 30 秒的请求超时。这里的 `Client.Timeout`
设成 0（它会掐断长连接的读流），GET 的响应头超时交给 `Transport.ResponseHeaderTimeout`，
每轮的时长上限交给传入的 `context`。

### 4. 取消要发 `session/cancel`，不是直接断连

客户端超时的时候只断开本地连接，服务端还在跑这一轮。这里在 `prompt` 里起了一个
goroutine 监听 ctx，取消时补发一条 `session/cancel` 通知；发送期间不能关连接，
否则这条 POST 会被中止、服务端收不到取消（§4.6）。

### 5. 心跳注释行要算作连接活跃

SSE 的 `: heartbeat <时间戳>` 不带数据，但说明连接还在。`readSSE` 收到以 `:` 开头的行时
重置看门狗，60 秒没有任何数据才判定连接失效并重连。

### 6. Agent 发来的请求必须回复

`session/request_permission` 与 `_codebuddy.ai/question` 都带 `id`，不回 Agent 会一直等。
这里的无人值守策略：

- `session/request_permission` → `{"outcome":{"outcome":"cancelled"}}`
- `_codebuddy.ai/question` → `{"outcome":{"outcome":"submitted","data":{"answers":{"_action":"skip_question"}}}}`
- `fs/*` 等未声明能力的方法 → `-32601`

### 7. `ActiveSessionCount` 不统计 `IDLE` 会话

统计会话数要用会话列表，不要读 Agent 上的 `ActiveSessionCount`：会话处于 `IDLE` 时它返回 0。

### 8. 会话新建是有代价的

`CreateAgentSession` 非幂等，每次调用拉起一个真实沙箱；服务端没有销毁接口，
也没有空闲回收。所以这里的顺序是「指定 ID → 复用 IDLE/ACTIVE → 最后才新建」，
不要在循环里反复创建。

### 8. 会话列表不带端点

`DescribeAgentSessionList` 返回的会话对象只有 `SessionId`、`Status`、`Source`、
`SessionName` 等列表字段，**没有 `EndpointSet`**。端点只有 `DescribeAgentSession`
（单条详情）才给。

若照直觉写成「列表里筛出 `Status` 为 `IDLE` 且 `EndpointSet` 非空的会话」，
`EndpointSet` 恒为空，条件永不成立，结果是**每次运行都新建会话**，沙箱持续累积。

正确顺序是两段式：列表只用来挑候选，候选再逐条取详情拿端点。新建接口的返回体
同样不含端点，创建后也要补一次详情。

```go
// 错：列表里没有 EndpointSet，这个条件永远为假
if (s.Status == "IDLE" || s.Status == "ACTIVE") && len(s.EndpointSet) > 0 { }

// 对：列表挑候选，详情取端点
for _, s := range items {
    if s.Status != "IDLE" && s.Status != "ACTIVE" { continue }
    full, _ := describeSession(ctx, cp, agentID, s.SessionID)
    if hasEndpoint(full.EndpointSet) { return full, nil }
}
```

诊断这类字段缺失，最直接的办法是把原始 JSON 打出来（`--raw`），
不要靠猜命名风格。`encoding/json` 在 tag 不匹配时**不报错、只给零值**，
字段名猜错和字段不存在表现完全一样。

### 9. traceId 要用 `crypto/rand`

`traceId` 要求 32 位小写十六进制且不能全为 0，`spanId` 16 位。用 `math/rand` 生成的
理论上有全 0 的可能，服务端会忽略这条 trace。

## 换别的接入方式

`controlPlane` 与 `acpConn` 是分开的两层，换成腾讯云 API 只需要替换控制面那三个调用：
`CreateAgentSession`、`DescribeAgentSession`、`DescribeUserAccessToken`，数据面一行不用改。
云 API 用 TC3 签名，标准库实现需要 HMAC-SHA256 与规范化请求串，比 OpenAPI 繁琐，
本示例只做了 OpenAPI 这一条路径。
