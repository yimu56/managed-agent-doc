# React 对话示例

一个可以直接对话的网页：顶部填凭证、选 Agent，左侧切换会话，右侧流式对话。

| 文件 | 内容 |
|------|------|
| `server/api.ts` | 全部 SDK 调用（挂在 Vite 开发服务器的 `/api` 下） |
| `server-python/main.py` | 同一套接口的 Python（FastAPI）实现 |
| `src/App.tsx` | 页面 |
| `src/api.ts` | 页面调用 `/api` 的封装 |
| `src/types.ts` | 页面与服务共用的消息结构 |
| `vite.config.ts` | Vite 配置 |

## 跑起来

需要 Node ≥ 20.19。在示例目录里一条命令选择后端：

```bash
./start.sh node      # /api 由 Node 服务端处理（默认）
./start.sh python    # /api 由 Python 服务端处理，需要 Python ≥ 3.10 与 uv
```

打开 <http://127.0.0.1:5173>，在顶部选择接入方式并填凭证，点「连接」，选择一个
Agent。示例只列出已有 Agent，不负责创建，可以先跑 [`../node`](../node) 示例或在
控制台建一个。Ctrl+C 退出时 Python 模式下的 FastAPI 服务会一并结束。

<details>
<summary>不用脚本时</summary>

Node 后端：

```bash
npm install
npm run dev
```

Python 后端（两个终端）：

```bash
cd server-python
uv run main.py
```

```bash
npm run dev:py
```
</details>

两种接入方式：

| 接入方式 | 凭证 | 说明 |
|---|---|---|
| 云 API | 腾讯云子账号的 SecretId / SecretKey | 走 TC3 签名 |
| OpenAPI | WorkBuddy 企业 ID + API key | `ck_` 前缀走 `X-Api-Key` 头，`pt_` 前缀的幻影令牌走 `Authorization: Bearer` 头，SDK 按前缀自动处理 |

回复按 Markdown 渲染（含表格）。思考过程和工具调用默认折叠：工具调用折叠时
显示状态、工具名、简述（命令、文件路径等）和耗时，展开可看输入参数与输出，
单个字段超过 4000 字会截断。本轮停止或出错时还没做完的工具调用显示为已中断（■）。
历史消息里没有思考过程。

Agent 调用 `AskUserQuestion` 工具提问时，对应的工具调用下方会出现提问表单：每道题
可以勾选选项，也可以自己填写，然后「提交」或「跳过」。点「停止」会结束本轮并收起
表单。历史消息里这个工具调用的简述是各题题面，展开后在输出里看到当时的回答。

## 为什么要经过本地服务

SDK 需要在 Node 里运行（云 API 要用 SecretKey 签名），不能放进浏览器。所以页面把
凭证放在请求头里发给本机的 Vite 开发服务器，由 `server/api.ts` 调用 SDK：

- 服务只监听 `127.0.0.1`，凭证不出本机，也不会写进日志
- 页面把凭证存在 `sessionStorage`，关掉标签页即清除

这只适合本地体验。正式产品应把凭证放在自己的后端，不要让用户在页面上填写。

发送区上方有一个「连接器动态 API Key」输入框：Agent 的连接器调用外部服务需要
API Key 时，填入 JSON 对象（键名与取值由连接器决定，如 `{"key1": "xxx"}`），随
本轮 `session.prompt` 的 `mcpKey` 透传给服务端，只对发送的这轮生效；留空不传。

## ⚠️ 会产生费用

点「+ 新对话」会拉起一个**真实沙箱**并开始计费，发送消息会消耗 token。服务端
**没有单独删除会话的接口**，会话只能随 Agent 一起删除，所以尽量复用已有会话。

## 用到的 SDK 接口

| 页面操作 | SDK 调用 |
|---|---|
| 连接 / Agent 下拉框 | `client.agents.list()` |
| 左侧会话列表 | `client.agents.get()` → `agent.sessions.list()` |
| 新对话 | `client.agents.get()` → `agent.sessions.create()` |
| 切换会话加载历史 | `client.sessions.get()` → `session.messages()`，含 `TOOL` 事件 |
| 发送消息 | `session.prompt(text, { onChunk, signal })`，回复文本在 `onChunk` 里；填了动态 API Key 时再传 `mcpKey` || 回复、思考过程、工具调用 | `onChunk` 中的 `agent_message_chunk` / `agent_thought_chunk` / `tool_call` 与 `tool_call_update` |
| 提问表单、提交与跳过 | `session.prompt()` 的 `onQuestion` 回调：提问经 SSE 推给页面，页面作答后由 `POST /api/sessions/:id/questions/:requestId` 交回回调；回调的 `signal` 中止时收起表单 |
| 停止 | `session.cancel()` |
| 助手气泡底部的用量（对话中实时刷新） | `onChunk` 中的 `usage_update`，经 `readUsageUpdate()` 读取服务端扩展字段；本轮结束再合并 `prompt()` 返回值的 `usage` 与 `traceId` |
| 历史回复的用量 | `session.messages()` 中一轮收尾的 `ASSISTANT` 事件带的 `Message.TokenUsage` |

## 排障

| 现象 | 原因 |
|---|---|
| 连接时报签名验证失败 | SecretId / SecretKey 不对 |
| 连接时报 invalid_format（401） | OpenAPI 方式的 API key 格式不对（应为 `ck_` 或 `pt_` 前缀） |
| 回复下方出现红字 | 本轮被拒（如额度用尽、企业未激活），红字是服务端给的原因，报障时带上 `requestId` |
| 打开别人创建或其他渠道产生的会话，发送后报 403 / 建连超时 | 当前账号对该会话没有对话权限，新建一个会话即可 |

想看 SDK 内部日志，在 `server/api.ts` 创建客户端时加上
`logger: { level: 'debug' }`。
