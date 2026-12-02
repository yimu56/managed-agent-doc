# 入门示例

一个能直接跑起来的完整流程，两种语言同构实现；另有一个可以在网页上对话的
React 示例，见 [`react-chat/`](react-chat/README.md)。

| 目录 | 内容 |
|------|------|
| `quickstart/` | 最小可用示例：复用 Agent 与会话、流式对话、结构化取用量与拒绝原因，接入自有业务的模板起点 |
| `quickstart-go/` | 同上，Go 版：零第三方依赖，只用标准库直接实现 ACP 协议，`CGO_ENABLED=0` 可直接编译 |
| `node/` | `main.mjs` + `package.json`，覆盖约 30 个 API 调用点的完整链路 |
| `python/` | `main.py` + `requirements.txt` |
| `react-chat/` | 网页对话示例（Vite + React） |
| `agent-url/` | 已有 Agent 访问地址的直连接入（Node.js），不使用 SDK；控制面分云 API（`demo_capi.mjs`）与 OpenAPI（`demo_openapi.mjs`）两版，接入文档见 [`../agent-url/`](../agent-url/README.md) |

## 跑起来

两种后端二选一，示例检测到 `WORKBUDDY_API_KEY` 时使用 WorkBuddy OpenAPI，否则使用腾讯云 API。

**腾讯云 API**：需要一对腾讯云子账号长期密钥，且该子账号已绑定企业身份（SDK 用它换 OneID 票据）。

```bash
export TENCENTCLOUD_SECRET_ID=AKID...
export TENCENTCLOUD_SECRET_KEY=...
```

**WorkBuddy OpenAPI**：需要企业 ID 与 API key（`ck_` 前缀的开放平台 key 或 `pt_` 前缀的幻影令牌）。

```bash
export WORKBUDDY_ENTERPRISE_ID=...
export WORKBUDDY_API_KEY=ck_...
```

**Node**（需要 Node ≥ 20.19）：

```bash
cd node && npm install && node main.mjs
```

**Python**（需要 Python ≥ 3.10）：

```bash
cd python && pip install -r requirements.txt && python main.py
```

## ⚠️ 会产生费用

第 ④ 步的 `sessions.create()` 会拉起**真实沙箱**（沙箱计费仅云 API 链路），`prompt()` 会消耗 token。

**服务端没有单独的会话销毁接口** —— 删除 Agent 时，它的版本与会话一并删除。示例把
`agent.delete()` 放在 `finally` 里，中途任何一步抛错都会清理干净；但若
**Ctrl-C 强制中断**，那个沙箱会留下来继续计费（云 API 链路），需要手动删掉打印出的 AgentId：

```js
await client.agents.get('<AgentId>').then((a) => a.delete());
```

## 示例做了什么

| 步骤 | 内容 | 有无副作用 |
|------|------|-----------|
| ① 探索 | 列模型、技能、专家、连接器、已有 Agent | 只读，免费 |
| ② 创建 | `ManifestBuilder` 构造能力清单 → 建 Agent | 建一个 Agent |
| ③ 版本 | 列版本、建新版本、从版本派生、回读详情 | 建两个版本 |
| ④ 对话 | 建会话 → 建连 → 订阅 → 流式对话 → 查用量 | **拉起沙箱 + 消耗 token** |
| ⑤ 运维 | 改元信息、读 A2A 配置、查外部绑定、查会话 | 改一次描述 |
| ⑥ 清理 | 删除 Agent（版本与会话一并删除） | 删掉 ② 建的全部资源 |

共约 30 个 API 调用点。

## 示例里几个刻意的选择

**模型填 `auto`** —— 让平台自动选。要指定具体模型就用第 ① 步列出的
`ModelId`。注意控制面**不校验**这个值，填错要到第 ④ 步 `prompt` 时才暴露。
模型按版本生效：`agents.create` 的 `model` 写到 `default` 版本，`versions.create`
新建的版本不继承它，所以第 ③ 步建版本时也传了 `model`。

**`try/finally` 包住清理** —— 中间任何一步抛异常都会漏下计费沙箱（云 API 链路）。

**处理 `stopReason !== 'end_turn'`** —— 第一次跑很可能撞上额度或权限问题。
这时服务端会把错误信息**塞进回复正文位**（实测「429 企业尚未激活」），既不走
错误通道也不是模型输出。不判断 `stopReason` 就会把它当成模型的回答。
`refusal` 里有结构化的 `category` / `statusCode` / `details` / `requestId`。

**不改流量分发** —— `agent.updateRouting()` 直接影响线上，示例只建 TEST
版本、不切流量。

## 没覆盖的部分

这些需要额外前置条件或会影响线上，示例里跳过了：

- 流量灰度（`updateRouting`）、版本热迁移（`session.migrate`）
- A2A 出入站（`a2a.update`、`externalAgents.bind`）
- 会话取消（`session.cancel`）、运行时换模型（`session.setModel`）
- 多模态图片输入、技能/专家/连接器的配置闭环

这些 API 的签名与语义见 [Node.js SDK 文档](../node/README.md) 与
[Python SDK 文档](../python/README.md)，两份都按命名空间列全了参数与返回结构。

## 排障

| 现象 | 成因 |
|------|------|
| `AuthError` + 提示绑定企业身份 | 腾讯云 API：子账号没绑企业，或密钥不对 |
| `AuthError` / `ValidationError`（构造客户端时） | OpenAPI：缺 `WORKBUDDY_API_KEY` 或 `WORKBUDDY_ENTERPRISE_ID`，或 API key 无效 |
| `stopReason=refusal` + 429 | 企业未激活 / 额度用尽 |
| `stopReason=refusal` + `requires the Agent version model` | 会话所用版本没有设置 `model` |
| `stopReason=refusal` + 模型相关 | 该模型未开通，换第 ① 步列出的 `ModelId` |

想看 SDK 内部日志（换票、建连、重连、401 作废）：

```js
new ManagedAgentClient({ logger: { level: 'debug' } })
```

```python
ManagedAgentClient(ClientOpts(logger=LoggerOpts(level="debug")))
```
