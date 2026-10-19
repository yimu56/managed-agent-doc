# Managed Agent SDK（Python）— API 参考

包名：`managed-agent-sdk`　模块：`managed_agent_sdk`
运行环境：**Python 3.10+**

控制面支持腾讯云 API（TC3 签名）与 WorkBuddy OpenAPI（OAuth2），数据面使用 ACP 协议。
**API 与 Node 版 `@tencent-ai/managed-agent-sdk` 一一对应**（命名按 Python 惯例转 snake_case）。

---

## 目录

- [1. 快速开始](#1-快速开始)
- [2. 通用约定](#2-通用约定)
- [3. 与 Node 版的差异](#3-与-node-版的差异)
- [4. ManagedAgentClient](#4-managedagentclient)
- [5. Agent 管理](#5-agent-管理)
- [6. 版本管理](#6-版本管理)
- [7. 会话管理](#7-会话管理)
- [8. 对话（数据面）](#8-对话数据面)
- [9. A2A Inbound](#9-a2a-inbound)
- [10. A2A Outbound](#10-a2a-outbound)
- [11. 目录资源查询（连接器 / 技能 / 专家）](#11-目录资源查询连接器--技能--专家)
- [12. ManifestBuilder](#12-manifestbuilder)
- [13. 错误处理](#13-错误处理)
- [14. 类型索引](#14-类型索引)

---

## 1. 快速开始

```python
import asyncio
from managed_agent_sdk import (
    CreateAgentOpts, CreateSessionOpts, CreateVersionOpts,
    ManagedAgentClient, ManifestBuilder, PromptOpts,
)

async def main():
    # 凭证省略时读 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY
    async with ManagedAgentClient() as client:
        # model 是自由字符串，控制面不校验 —— 填错只在对话（prompt）时才报错。
        # 务必先查可用模型再选，不要盲填。详见 §4.0。
        models_page = await client.models.list()
        model = next(
            (m.get("ModelId") for m in models_page.items if m.get("Status") == "ENABLED"),
            None,
        )

        agent = await client.agents.create(CreateAgentOpts(
            agent_name="日志分析助手",
            model=model,   # 从可用模型里选，而非写死字符串
            manifest=ManifestBuilder().system_prompt("你是日志分析专家").build(),
        ))

        # manifest 服务端必填，空值抛 ValidationError
        version = await agent.versions.create(CreateVersionOpts(
            manifest=ManifestBuilder().system_prompt("你是日志分析专家").build(),
        ))
        session = await agent.sessions.create(
            CreateSessionOpts(version_id=version.version_id)
        )

        def on_chunk(n):
            if n.update.session_update == "agent_message_chunk":
                print(n.update.content.text, end="", flush=True)

        res = await session.prompt("分析这份日志", PromptOpts(on_chunk=on_chunk))
        print(res.stop_reason)

        await session.disconnect()

asyncio.run(main())
```

**所有网络方法都是 `async`。** 建议用 `async with` 管理客户端，退出时自动关闭连接池。

---

## 2. 通用约定

### 入参 snake_case，出参 PascalCase

入参用 Python 惯例的 snake_case；**出参原样透传云 API 字段名**，是 PascalCase 的 dict。

```python
info = await agent.info()
info["AgentId"]   # ✅
info["agent_id"]  # ❌ 不存在
```

这样抓包所见即所得，能直接对照云 API 文档排查。出参用 `TypedDict`，IDE 有补全但运行时就是普通 dict。

### 入参用 dataclass

```python
from managed_agent_sdk import CreateAgentOpts

# model 是自由字符串、控制面不校验，建议先 client.models.list() 取 ModelId（§4.0）
await client.agents.create(CreateAgentOpts(agent_name="x", model=model_id))
```

### 时间格式

所有时间字段都是 RFC3339 字符串。Agent / Version / Session / 消息域**无值时字段缺省**，用 `.get()` 判空即可。

### 分页

列表方法统一用 `PageOpts(offset=..., limit=...)`，返回 `Page`：

```python
page = await client.agents.list(PageOpts(limit=10))
page.total_count       # 满足条件的总数
page.items             # 当页数据
len(page)              # 当页条数
for a in page: ...     # 可直接迭代
```

`limit` 默认 20，**全部列表方法统一上限 100**（导出常量 `MAX_PAGE_LIMIT`）。
超限抛 `ValidationError`，不发请求。

⚠️ **`offset` 必须是 `limit` 的整数倍**，即落在页边界上，否则抛
`ValidationError`：

```python
await client.agents.list(PageOpts(offset=30, limit=20))  # ValidationError
await client.agents.list(PageOpts(offset=40, limit=20))  # 正常
```

服务端对非页边界的偏移返回错误，SDK 提前拦掉，省一次必然失败的往返。
省略 `limit` 时按默认的 20 校验边界。按 `MAX_PAGE_LIMIT` 等固定步长翻页
天然满足该约束。

### 逐请求选项

所有方法的 opts 都继承 `RequestOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `timeout` | `int \| None` | 覆盖本次超时（毫秒） |
| `headers` | `dict[str, str] \| None` | 追加请求头（如 `traceparent`），不覆盖签名头 |

### 重试与重连

控制面失败直接抛出异常，不做自动重试。

`create` 类接口非幂等且无 `ClientToken`，重试 `sessions.create()` 会重复拉起沙箱并产生真实费用。异常上的 `retryable` 仅作信息提示。

ACP 支持断线自动重连（断点续传，不重放 prompt）。

---

## 3. 与 Node 版的差异

只有这几处，都是语言惯例或依赖差异，**不影响 API 语义**：

| 项 | Node | Python | 原因 |
|----|------|--------|------|
| 命名 | `camelCase` | `snake_case` | Python 惯例 |
| 入参传递 | 对象字面量 | `dataclass` | Python 无对象字面量类型推导 |
| 关闭客户端 | `close()` | **`aclose()`** | Python 异步生态惯例（同 `httpx.AsyncClient`） |
| **数据面出参** | plain object，`res.stopReason` | **pydantic 模型，`res.stop_reason`** | 上游 `agent-client-protocol` 给的类型 |
| 取消对话 | `AbortSignal` | `asyncio.Event` | Python 异步取消惯例 |
| 日志方法 | `logger.warn` | `logger.warning` | 兼容标准库 `logging.Logger` |
| 依赖的官方 SDK | `tencentcloud-sdk-nodejs-common` | `tencentcloud-sdk-python-common` | 两端都用官方 SDK 承担签名与信封拆解 |
| 阻塞模型 | 原生异步 | 官方 SDK 同步，内部用 `asyncio.to_thread` 桥接 | 不阻塞事件循环 |

⚠️ **控制面与数据面的取值方式相反**，这是最容易踩的一处：

```python
# 控制面：TypedDict + PascalCase → 下标取值
info = await agent.a2a.update(UpdateA2AOpts(enabled=True))
info["A2AConfig"]["A2AEnabled"]

# 数据面：pydantic 模型 + snake_case → 属性取值
res = await session.prompt("hi")
res.stop_reason          # ✅
res["stopReason"]        # ❌ TypeError
res.get("stopReason")    # ❌ AttributeError
```

分界线是**控制面（云 API）vs 数据面（ACP）**：前者由本 SDK 定义、遵循「原样透传服务端字段」；
后者的类型来自上游 `agent-client-protocol` 包，本 SDK 不改造它。`session.messages()` 属于
**控制面**（走 `DescribeMessageEventList`），所以仍是 `TypedDict` —— 取 token 用量写
`event.get("Message", {}).get("TokenUsage")`（**不是每个事件都有**，见 §7.3）。

腾讯云 API 的签名、`{"Response": {...}}` 响应处理、`Response.Error` → 异常由官方 SDK 承担。OpenAPI 每个请求带 `X-Api-Key` 头；SDK 将 REST 出参转换为 PascalCase，并按业务错误码或 HTTP 状态码抛出对应异常。

---

## 4. ManagedAgentClient

### `ManagedAgentClient(opts=None)`

**入参** `ClientOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `credentials` | `Credentials \| None` | 读环境变量 | 腾讯云 API 凭证；省略则读 `TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY` |
| `openapi` | `OpenApiOpts \| None` | — | 传入时选择 WorkBuddy OpenAPI，见下方配置 |
| `region` | `str` | `"ap-beijing"` | 腾讯云 API 地域 |
| `endpoint` | `str` | `"workbuddyenterprise.ap-beijing.tencentcloudapi.com"` | 腾讯云 API 接入点域名（不含协议） |
| `api_version` | `str` | `"2026-07-09"` | 云 API 版本号 |
| `timeout` | `int` | `30000` | 单请求超时（毫秒）；OpenAPI 的会话补查与详情请求共用此超时 |
| `language` | `"zh-CN" \| "en-US"` | `"zh-CN"` | 腾讯云 API 错误信息语言 |
| `proxy` | `str \| None` | — | 腾讯云 API 的 HTTP 代理；与 `openapi` 同时传入抛出 `ValidationError` |
| `transport` | `httpx.AsyncBaseTransport \| None` | — | 配置 OpenAPI 与 ACP 的 HTTP 传输层；对应 Node 侧的 `ClientOpts.fetch` |
| `logger` | `LoggerOpts \| None` | 控制台开启（`warn`） | 日志配置，见[§ 日志](#日志)。`LoggerOpts(enable=False)` 关闭控制台；文件日志需单独配置。 |
| `telemetry` | `TelemetryOpts \| None` | 上报开启（正式环境） | 云端任务事件上报，见[§ 上报](#上报)。`TelemetryOpts(enabled=False)` 关闭 |

`Credentials(secret_id=..., secret_key=...)`。缺少凭证时构造即抛 `AuthError`；
`logger.level` 传上表以外的值抛 `ValidationError`（错误信息会列出合法取值）。

### `OpenApiOpts`

通过 `ClientOpts(openapi=OpenApiOpts())` 选择 OpenAPI。服务地址固定在 SDK 内，不支持配置。各字段优先使用显式配置，省略时读取环境变量：

- `enterprise_id: str | None`：企业 ID；环境变量为 `WORKBUDDY_ENTERPRISE_ID`。
- `api_key: str | None`：开放平台应用的 API key（`ck_` 前缀）；环境变量为 `WORKBUDDY_API_KEY`。

缺企业 ID 时构造抛出 `ValidationError`；缺 API key 时抛出 `AuthError`。传入 `openapi` 后，`ClientOpts.credentials`、`region`、`endpoint`、`api_version`、`language` 不参与控制面请求。

```python
import asyncio

from managed_agent_sdk import ClientOpts, ManagedAgentClient, OpenApiOpts


async def main() -> None:
    async with ManagedAgentClient(ClientOpts(openapi=OpenApiOpts())) as client:
        page = await client.models.list()
        print(page.items)


asyncio.run(main())
```

每个控制面请求带 `X-Api-Key` 头调用 `/v2/enterprises/{enterpriseId}/managedagent`；
逐请求 `headers` 不覆盖 SDK 管理的 `X-Api-Key`。

所有领域方法保持相同用法，REST 响应的 camelCase 字段递归转换为 PascalCase（包括 `a2a` → `A2A`）。新建 Agent 默认不下发到 WorkBuddy 客户端。
`client.sessions.get(session_id)` 按会话 ID 查询列表取得 `AgentId`，随后请求详情；`session.info()` 使用实例的 `agent_id` 直接请求详情。

### 属性与方法

| 成员 | 类型 | 说明 |
|------|------|------|
| `region` | `str` | 当前地域 |
| `agents` | — | Agent 管理，见 §5 |
| `sessions` | — | 跨 Agent 会话查询，见 §7.1 |
| `models` | — | 平台内置模型查询，见 §4.0 |
| `aclose()` | `async` | 等待上报发送完成，关闭上报线程与控制面资源；会话数据面连接需单独关闭 |

---

## 4.0 `client.models` —— 平台内置模型查询

`model` 字段是**自由字符串，创建时不校验**。填了不存在的模型，Agent 仍能建成，
直到对话时才报错。**`model` 建议从 `models.list()` 的 `ModelId` 里取**：

```python
# ✅ 先查，过滤 ENABLED，取 ModelId
page = await client.models.list()
enabled = [m for m in page.items if m.get("Status") == "ENABLED"]

if not enabled:
    raise RuntimeError("no enabled model available")

agent = await client.agents.create(CreateAgentOpts(
    agent_name="日志分析助手",
    model=enabled[0].get("ModelId"),   # 从可用模型里选，而非写死字符串
    manifest=ManifestBuilder().system_prompt("你是日志分析专家").build(),
))
```

> 想指定某个具体模型？也先用 `models.list()` 确认它在列表里且 `Status == "ENABLED"`，
> 再用它的 `ModelId` —— 模型名拼写、大小写、版本后缀都可能与你的预期不符。

### `client.models.list(opts=None)`

**入参** `PageOpts`（`offset` / `limit`）；**出参** `Page[BuiltinModel]`。

`BuiltinModel`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `ModelId` | `str` | **传给 `agents.create`/`versions.create` 的 `model`** |
| `Name` | `str` | 展示名 |
| `Vendor` | `str` | 厂商 |
| `MaxInputTokens` / `MaxOutputTokens` | `int` | 上下文/输出上限 |
| `SupportsToolCall` | `bool` | 是否支持工具调用 |
| `SupportsImages` | `bool` | 是否支持图像输入。⚠️ **仅表示服务端声明支持** —— 实测部分模型收到 image block 后仍回复「没有看到图片」，选型见 [§8 多模态输入](#多模态输入) |
| `Tags` / `Clients` | `list[str]` | 标签 / 适用客户端 |
| `Status` | `str` | **仅 `ENABLED` 可用**（大写枚举） |
| `AgentCount` | `int` | 本企业内绑定该模型的 Agent 数 |
| `ServiceEndpoint` | `str` | 模型服务接入点 |
| `DescriptionZh` / `DescriptionEn` | `str` | 描述 |

内置模型数量很少（平台级），一页即可取完，故只提供 `list()`。

---

## 5. Agent 管理

### `client.agents.create(opts)`

**入参** `CreateAgentOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `agent_name` | `str` | ✅ | 长度 2~50 字符（中文按 1 计） |
| `model` | `str \| None` | | 模型标识。**控制面不校验合法性**，建议取 `client.models.list()` 的 `ModelId`，见 §4.0 |
| `manifest` | `dict \| str \| None` | | dict 会自动序列化 |
| `description` | `str \| None` | | |
| `avatar_url` | `str \| None` | | |
| `connector_ids` | `list[str] \| None` | | 绑定的连接器 ID。服务端据此在 `default` 版本的 manifest 里写入 `mcp_servers` 条目，因此 `manifest` 里**不应**自带这些条目。⚠️ **非空时必须同时提供 `manifest`** —— 缺 manifest 服务端返回 `InvalidParameter`，SDK 本地提前拦截抛 `ValidationError` |
| `account_id` | `str \| None` | | 绑定的 OneID 企业账号 ID。**创建时确定、之后不可变**（服务端无换绑接口）；必须是当前 Uin 在企业授权表中已授权的租户 |

**出参**：`Agent`

服务端会自动创建唯一的 `default` 版本承载 manifest。

> ⚠️ 非幂等：重复调用会创建多个同名 Agent。

### `client.agents.get(agent_id, opts=None)`

**入参**：`agent_id: str`、`opts: RequestOpts | None`
**出参**：`Agent`

会请求一次 `DescribeAgent` 确认 Agent 存在，不存在时抛 `NotFoundError`。读取 Agent 数据用
`agent.info()`。

### `client.agents.list(opts=None)`

**入参**：`PageOpts`
**出参**：`Page[AgentListItem]`

`AgentListItem` 对齐服务端列表出参 `AgentItem`（不含 `RoutingSet` / `A2AConfig` /
`ActiveSessionCount`，需要这些字段用 `agent.info()`）：`AgentId` / `AgentName` /
`Description` / `AvatarUrl` / `CreatedTime` / `ModifiedTime` / `A2AEnabled` /
`A2AEndpoint` / `A2AStatus` / `PublicApiEnabled` / `PublicApiUrl` / `CreatorUin` /
`SessionCount` / `Model` / `LatestVersionId` / `LatestVersionName`。其中最新版本
摘要三项让列表场景无需对每个 Agent 再调 `agent.info()`。

手动翻页时用导出的 `MAX_PAGE_LIMIT`（100）作为步长 —— 这个值对所有列表方法都适用：

```python
from managed_agent_sdk import MAX_PAGE_LIMIT, PageOpts

offset = 0
while True:
    page = await client.agents.list(PageOpts(offset=offset, limit=MAX_PAGE_LIMIT))
    for a in page.items:
        print(a["AgentId"])
    offset += len(page.items)
    if not page.items or offset >= page.total_count:
        break
```

两个例外域的上限是 **100**（超限抛 `ValidationError`）：
`session.messages()`（Tracing 域）与 `models.list()`（builtin 域，服务端会静默
截断到 100，按原步长翻页会漏读）。

### Agent 属性

Agent 实例用来执行操作，只保存 `agent_id`，不缓存 Agent 数据。

| 属性 | 类型 | 说明 |
|------|------|------|
| `agent_id` | `str` | |
| `versions` | `AgentVersions` | §6 |
| `sessions` | `AgentSessions` | §7.2 |
| `a2a` | `AgentA2A` | §9 |
| `external_agents` | `AgentExternalAgents` | §10.1 |

### `agent.info(opts=None)`

读取 Agent 的最新数据，每次调用都请求 `DescribeAgent`。

**出参**：`AgentInfo` —— `AgentId` / `AgentName` / `Description` / `AvatarUrl` / `IsDebug` /
`RoutingSet`（未配置时为 `[]`）/ `ActiveSessionCount`（缺省表示服务端未统计，**不等于 0**）/
`AccountId` / `CreatedTime` / `ModifiedTime` / `A2AConfig`（§9）

```python
info = await agent.info()
print(info.get("AgentName"), info.get("RoutingSet"))
```

### `agent.update(opts)`

**入参** `UpdateAgentOpts`：`agent_name` / `description` / `avatar_url`（均可选，只传要改的）
**出参**：`AgentInfo`，服务端出参（窄响应）；读取完整数据用 `agent.info()`。

三个字段全为 `None` 时 SDK **本地**抛 `ValidationError`（服务端
`InvalidParameter.NoUpdatableField`），不发请求。

### `agent.update_routing(routing, opts=None)`

覆盖式设置流量分发。

**入参**：`routing: list[RoutingItem]`，`RoutingItem` 是 `{"VersionId": str, "Weight": float}`

校验规则（不满足时抛 `ValidationError`，不发请求）：

- `VersionId` 必填且不可重复
- `0 < Weight <= 1`
- 所有 `Weight` 之和必须为 `1`（容差 `1e-9`）
- **禁止空列表** —— 服务端拒绝空 routing 全量下线（`InvalidParameter.RoutingRequired`）。
  要下线 Agent 请用 `agent.delete()`

违反时抛 `ValidationError`，不发请求。

**出参**：`AgentInfo`

```python
await agent.update_routing([
    {"VersionId": "ver-1", "Weight": 0.2},
    {"VersionId": "ver-2", "Weight": 0.8},
])
```

> `VersionId` 是字符串 —— 19 位雪花 ID 超出安全整数范围。

### `agent.delete(opts=None)`

**出参**：`None`

> ⚠️ 非幂等：重复删除抛 `NotFoundError`。

---

## 6. 版本管理

### 版本模型

创建 Agent 时服务端自动生成一个初始版本，之后可以用 `versions.create()` /
`create_from_source()` 追加新版本。版本承载配置快照（`model` / `manifest`），
互不影响。

创建版本不等于对外生效，要再调 `agent.update_routing()` 切流量。

### `agent.versions.create(opts)`

**入参** `CreateVersionOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `model` | `str \| None` | | 同 §4.0，建议取 `client.models.list()` 的 `ModelId` |
| `manifest` | `dict \| str \| None` | ✅ | **服务端必填**，空值抛 `ValidationError` |
| `description` | `str \| None` | | |

**出参**：`Version`

> `manifest` 服务端必填；要从源版本派生用 `create_from_source()`，那里 manifest 可选
> （不传沿用源版本）。`versions.create()` 传空 manifest 抛 `ValidationError`。

⚠️ **两个「不继承」要留意**：

1. **没有 `connector_ids` 入参** —— 服务端 `CreateAgentVersion` 不接受连接器，
   新版本一律是「无连接器」状态。要带连接器只能两步走：
   ```python
   v = await agent.versions.create(CreateVersionOpts(manifest=m))
   await v.update(UpdateVersionOpts(manifest=m, connector_ids=["conn-1"]))
   ```
2. **manifest 是整体替换，不继承任何现有版本的内容** —— 传进去的就是全部。
   想「基于现有版本改一点」请用 `create_from_source()`，它会连连接器一起沿用。

### `agent.versions.create_from_source(opts)`

基于源版本创建新版本，未传的字段沿用源版本。

**入参** `CreateVersionFromSourceOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `source_version_id` | `str` | ✅ | 任意未废弃版本 |
| `model` / `manifest` / `description` | | | 覆盖源版本；未传则沿用。`model` 同 §4.0 取 `ModelId` |

**出参**：`Version`

### `agent.versions.list(opts=None)`

**入参**：`PageOpts`
**出参**：`Page[AgentVersionItem]`

`AgentVersionItem`（服务端集合字段名为 **`AgentVersionSet`**，非 `VersionSet`）：
`VersionId` / `VersionName` / `Model` / `Status`（`DRAFT` / `ENABLED` / `DISABLED`）/ `SessionCount` / `CreatedTime` / `ModifiedTime`

### `agent.versions.get(version_id, opts=None)`

**出参**：`Version`

会请求一次 `DescribeAgentVersion` 确认版本存在，不存在时抛 `NotFoundError`。读取版本数据用
`version.info()`。

### Version 属性

Version 实例用来执行操作，只保存 `version_id`，不缓存版本数据。

| 属性 | 类型 | 说明 |
|------|------|------|
| `version_id` | `str` | |

### `version.info(opts=None)`

读取版本的最新数据，每次调用都请求 `DescribeAgentVersion`。

**出参**：`VersionInfo` —— `VersionId` / `AgentId` / `VersionName`（形如 `default` / `test-3` /
`prod-2`）/ `VersionType`（`DEFAULT` / `TEST` / `PROD`）/ `Status`（见下表）/ `Description` /
`Model` / `Manifest`（JSON 字符串）/ `SessionCount` / `CreatedTime` / `ModifiedTime`

**版本状态取值**

| 值 | 含义 |
|----|------|
| `"DRAFT"` | 草稿 |
| `"ENABLED"` | 已启用 |
| `"DISABLED"` | 已停用 |

### `version.update(opts)`

**入参** `UpdateVersionOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `model` | `str \| None` | |
| `manifest` | `dict \| str \| None` | |
| `description` | `str \| None` | |
| `connector_ids` | `list[str] \| None` | 该版本最终要绑的完整集合，见下 |

`connector_ids` 是**三态**语义：

| 传值 | 含义 |
|---|---|
| 省略（`None`）| 本次不改动连接器绑定 |
| `[]` | **解绑全部** |
| `["conn-1"]` | 最终只绑 `conn-1`，其余一律解绑 |

服务端按本列表做全量覆盖，会移除本次未出现的网关条目 —— **解绑直接从列表里
去掉即可**，不需要自己改 manifest。用户手写的直连 MCP、A2A 出站条目
`a2a-agents` 不在覆盖范围内，回传 manifest 时原样保留。

**出参**：`VersionInfo`，服务端出参（窄响应）；读取完整数据用 `version.info()`。

全部字段为 `None` 时抛 `ValidationError`（服务端 `InvalidParameter.NoUpdatableField`）——
`connector_ids` 计入可更新字段，只改连接器是合法诉求。

`PROD` 版本内容已冻结，修改时服务端拒绝并抛 `ConflictError`。

### 读取 manifest

```python
import json

v = await agent.versions.get("ver-xxx")
manifest = json.loads((await v.info()).get("Manifest") or "{}")
```

`Manifest` 协议层是 JSON 字符串 —— 这样 manifest 结构演进无需重新登记云 API。

---

## 7. 会话管理

### 7.1 跨 Agent

#### `client.sessions.get(session_id, opts=None)`

**出参**：`Session`，**可直接用于数据面**。

会请求一次 `DescribeAgentSession` 确认会话存在并取得所属 `AgentId`，不存在时抛
`NotFoundError`。读取会话数据用 `session.info()`。

#### `client.sessions.list(opts=None)`

**入参**：`PageOpts`。返回全租户的会话，只要某个 Agent 的会话用 `agent.sessions.list()`
**出参**：`Page[SessionItem]`

`SessionItem`：`SessionId` / `SessionName` / `AgentId` / `AgentName` / `VersionId` / `VersionName` / `Status` / `Creator` / `Source` / `CreatedTime` / `ModifiedTime`

`Source` 取值（大写枚举）：`CLOUD` / `CHANNEL` / `SCHEDULED_TASK` / `A2A`

### 7.2 本 Agent

#### `agent.sessions.create(opts=None)`

**入参** `CreateSessionOpts`：`version_id`（可选，不传则按 routing 分流）
**出参**：`Session`

> ⚠️ **非幂等，且沙箱不会自动回收** —— 每次调用都拉起一个真实沙箱。网络超时后重试前，先用 `list()` 确认是否已创建成功。
>
> 服务端**没有**销毁 / 归档会话的接口，也**没有**空闲超时回收机制。`session.disconnect()`
> 只断 ACP 连接，会话与沙箱仍在服务端存活。循环建会话会持续堆积资源 ——
> 应当**复用同一会话**（配置变更用 `migrate()` 热更新，不必重建）。

#### `agent.sessions.list(opts=None)`

**出参**：`Page[SessionItem]`，自动收窄到本 Agent。

### 7.3 Session 属性

Session 实例保存会话标识与 ACP 连接，不缓存会话数据。

| 属性 | 类型 | 说明 |
|------|------|------|
| `session_id` | `str` | |
| `agent_id` | `str` | 所属 Agent |
| `connection_state` | `str` | ACP 状态，未建连时 `"CLOSED"` |

### `session.info(opts=None)`

读取会话的最新数据，每次调用都请求 `DescribeAgentSession`。

**出参**：`SessionInfo` —— `SessionId` / `SessionName` / `Status` / `AgentId` / `AgentName` / `VersionId` / `VersionName` / `Creator` / `Source` / `EndpointSet` / `CreatedTime` / `ModifiedTime`

> 取接入点地址用 `EndpointSet[0].Url`，**不要手工拼域名** —— Host 模式寻址
> 由服务端下发（`agentId` 编码在接入点地址的子域里）。

### `session.messages(opts=None)`

查询对话消息（含 token 用量）。

**入参** `MessageListOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `offset` | `int \| None` | `0` | |
| `limit` | `int \| None` | `20` | **上限 100**，超出本地抛 `ValidationError` |
| `event_types` | `list[str]` | `[]` | 如 `["USER", "ASSISTANT"]` |


**出参**：`Page[MessageEvent]`

`MessageEvent` 按 `EventType` 收窄：

| 字段 | 类型 | 说明 |
|------|------|------|
| `Sequence` | `int` | 会话内序号 |
| `EventType` | `"USER" \| "ASSISTANT" \| "TOOL"` | |
| `OccurredAt` | `str` | RFC3339 |
| `Message` | `Message` | 仅 `USER` / `ASSISTANT` |
| `ToolCall` | `ToolCall` | 仅 `TOOL` |

`Message`：`Content`（已服务端脱敏，仍应按不可信文本渲染）/ `TokenUsage`（**仅该轮收尾的 `ASSISTANT` 携带**，见下）

`ToolCall`：`ToolCallId` / `ToolName` / `Status`（`PENDING`/`IN_PROGRESS`/`SUCCEEDED`/`FAILED`）/ `Input` / `Output`（JSON 字符串）/ `StartedAt` / `EndedAt` / `DurationMs`

`TokenUsage`：`InputTokens` / `OutputTokens` / `TotalTokens` / `Scope`（`TURN` = **整轮累计**，不可归因到单个工具调用，也不可与同轮其它分段相加）

```python
page = await session.messages(MessageListOpts(event_types=["TOOL"]))
for e in page.items:
    if e["EventType"] == "TOOL":
        print(e["ToolCall"]["ToolName"], e["ToolCall"]["Status"])
    else:
        print(e["Message"]["Content"])
```

#### 读 token 用量

两个来源，给的东西不同，别混用：

| 来源 | 有没有 | 给的是什么 |
|------|--------|-----------|
| `session.prompt()` 的返回值（`usage`） | ✅ | **本轮消耗**（input/output/缓存细节 + 实际模型），最及时 |
| `session.messages()` 的 `Message["TokenUsage"]` | ✅ | **按轮次累计的用量**，做历史对账用 |
| ACP `usage_update` 通知 | ✅ | **当前上下文水位**（`used` / `size` / `cost`），做水位提示用 |
| `session.info()` | ❌ | 出参无 token 字段 |

`usage_update` 经 `subscribe()` / `on_chunk` 的通知通道下发，字段见
[§7.5 通知类型](#sessionsubscribelistener)。做计费用 `prompt()` 返回值的
`usage`（及时）或 `session.messages()`（对账）—— `usage_update` 的 `used`
是上下文占用，不是本轮消耗。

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

```python
page = await session.messages(MessageListOpts(limit=100))

# ✅ 每个 TokenUsage 代表一个完整轮次
turns = [u for e in page.items if (u := e.get("Message", {}).get("TokenUsage"))]
total = sum(u.get("TotalTokens", 0) for u in turns)
print(f"{len(turns)} 轮，共 {total} tokens")
```

```python
# ❌ 错的：大部分 ASSISTANT 事件没有 TokenUsage
wrong = [
    e["Message"]["TokenUsage"]["TotalTokens"]
    for e in page.items if e["EventType"] == "ASSISTANT"
]   # KeyError
```

`event_types=["ASSISTANT"]` 仍可用来减少传输量，但过滤后**不代表每条都有用量**。

⚠️ **轮次未正常收尾时服务端不写用量** —— 模型反问用户、工具失败、用户取消都属此类：

```
Seq=  4  USER
Seq=129  TOOL       Read/FAILED
Seq=471  ASSISTANT  ❌ 无用量
Seq=472  TOOL       AskUserQuestion/FAILED    ← 轮次没收尾
```

这意味着**求和结果会低于真实消耗**。做计费或配额时必须知悉这一点。

### `session.migrate(version_id, opts=None)`

把会话迁移到指定版本，**原沙箱热更新配置** —— `session_id`、沙箱、已建立的 ACP 连接都不变，用户无感。典型场景是「改完 Agent 配置，让运行中的测试会话立即生效」，不必重建会话丢上下文。

**出参**：`SessionInfo`，服务端出参（窄响应，不一定回显 `VersionId`）；确认迁移结果用
`session.info()`。

服务端约束：

- 目标版本必须属于**同一 Agent**
- 目标版本不能已废弃
- 仅 `ACTIVE` / `IDLE` / `FAILED` 可迁移；`MIGRATING` 抛 `ConflictError`

> `FAILED` 也允许迁移 —— 配置写错导致启动失败时，改完可直接救回原会话。

⚠️ **迁移不重建沙箱内已加载的 MCP 连接** —— 把会话从「带连接器」的版本迁到
一个 `mcp_servers` 为空的版本后，原连接器的凭据错误**依旧出现**，尽管
`DescribeAgentSession` 已回显新的 `VersionId`。

所以 `migrate()` 能热更新的是 `model` / `system_prompt` 这类**纯配置**；
**增删连接器必须新建会话**才生效。

---

## 8. 对话（数据面）

数据面走 ACP 协议，调用顺序是 `connect()` → `prompt()`。

一条约束：**接入点地址不得自行拼接** —— 用服务端下发的 `EndpointSet` 里的 `Url`
（多地域与私有化部署由服务端决定）。SDK 每次建连都请求 `DescribeAgentSession` 获取当前接入点，
`EndpointSet` 为空时 `connect()` 抛 `ValidationError`。

### `session.connect(opts=None)`

**幂等** —— 已连接时直接返回。`prompt` 会自动确保连接就绪，一般无需手工调用；显式调用适合「先建连再订阅」。

**入参**：`ConnectOpts`（复用 ACP 层）

| 字段 | 默认 | 说明 |
|------|------|------|
| `headers` | — | 追加请求头 |
| `acp_token` | — | 显式指定 ACP token（缺省走 OneID 换票） |
| `auto_refresh_token` | `True` | token 临期自动刷新 |
| `initialize` | `True` | 建连后立即发送协议初始化 |
| `last_event_id` | — | 断线续传起点，通常无需手工传 |
| `reconnect_backoff_ms` | `300` | 重连初始退避 |
| `reconnect_max_backoff_ms` | `30000` | 重连最大退避 |
| `reconnect_max_attempts` | `inf` | 最大重连次数 |
| `heartbeat_timeout_ms` | `45000` | 心跳超时 |

建连前请求 `DescribeAgentSession` 获取当前接入点；会话没有可用接入点（`EndpointSet` 为空）时抛
`ValidationError`（不要手工拼 URL）。

### `session.prompt(input, opts=None)`

**入参**

| 参数 | 类型 | 说明 |
|------|------|------|
| `input` | `str \| list` | 传字符串时 SDK 包成 `[{"type": "text", "text": ...}]`；传 list 支持多模态，见[下节](#多模态输入) |
| `opts.on_chunk` | `Callable` | 流式增量回调 |
| `opts.cancel_event` | `asyncio.Event` | 置位时向服务端发取消 |
| `opts.on_question` | `Callable[[QuestionRequest], Awaitable[QuestionAnswer]]` | Agent 向用户提问时触发，返回用户的回答，见[下节](#向用户提问) |
| `opts.trace_id` | `str \| None` | 本轮 trace id（32 位小写 hex，非全 0）；不传时 SDK 自生成，格式不合法抛 `ValidationError` |
| `opts.telemetry` | `TurnTelemetryOpts \| None` | 本轮上报上下文，见[§ 上报](#上报) |

**出参**：`PromptResponse`（`managed_agent_sdk.acp_types`）

| 字段 | 类型 | 说明 |
|------|------|------|
| `stop_reason` | `str` | 本轮结束原因，如 `end_turn` |
| `refusal` | `RefusalReason \| None` | 仅 `stop_reason == "refusal"` 时可能有值，见下 |
| `trace_id` | `str` | 本轮的 W3C trace id；`prompt()` 正常返回时可用于检索服务端链路。请求抛出异常时没有返回值。 |
| `usage` | `UsageInfo \| None` | 本轮 token 消耗，服务端下发时有值，见下 |

**`UsageInfo`** —— 本轮 token 消耗（wire 层实测 2026-10 起服务端下发）。字段
全部可选（服务端按需给）：`input_tokens` / `output_tokens` / `total_tokens` /
`thought_tokens` / `cached_read_tokens` / `cached_write_tokens`（缓存命中，
计费折扣依据），以及协议外扩展的 `model`（实际路由的模型，`model="auto"`
时才有意义）与 `request_id`（业务请求 ID，与 `refusal.request_id` 同序列）。

⚠️ `input_tokens` 含注入的 manifest 与系统提示词 —— 一句用户输入对应近 2 万
input token 是正常的，成本预估按这个量级算。

**`RefusalReason`** —— 被拒的结构化原因。服务端放在 ACP 的 `_meta` 扩展位
（键 `codebuddy.ai/errorMessage`），SDK 解析后透出：

| 字段 | 类型 | 说明 |
|------|------|------|
| `category` | `str \| None` | 粗分类，实测有 `rate_limit` / `internal`。服务端可能新增取值，**不要穷举匹配** |
| `details` | `str \| None` | 面向人的完整描述，可直接展示。例：`"429 企业总额度已全部用尽，请联系企业管理员购买加量包。"` |
| `request_id` | `str \| None` | 服务端请求 ID，报障时带上它 |
| `status_code` | `int \| None` | 底层 HTTP 状态码，如 `429` |
| `source` | `str \| None` | 产生拒绝的上游组件，如 `lamp_agent_pool` |

```python
res = await session.prompt("...")
if res.stop_reason == "refusal" and res.refusal:
    # 每个字段都可能是 None —— 服务端不保证一定填
    print(res.refusal.category, res.refusal.details, res.refusal.request_id)
```

> `refusal` **可能为 `None`**，即使 `stop_reason == "refusal"` —— 服务端不保证
> 一定给 `_meta`。同一种故障在两侧 SDK 上 `category` 也可能不同（实测见过
> `rate_limit` 与 `internal`），那是服务端行为，按 `details` 判断更可靠。
> SDK 同时会记一条 `warning` 日志，含分类与 `request_id`。

> **回复文本不在返回值里** —— 协议把「流式内容」与「终局结果」分离。两条路径：
> 用 `on_chunk` / `subscribe` 收增量，或在本轮结束后调 `session.messages()`
> 按 `EventType == "ASSISTANT"` 取 `Message["Content"]`。

同一会话的并发 `prompt` 会**自动排队**（协议要求同会话不能并发）。

> **没有请求超时** —— `prompt` 在服务端不响应时会一直等待。需要上限用
> `asyncio.wait_for(...)` 或 `PromptOpts(cancel_event=...)`，后者置位时 SDK 会向
> 服务端发 `session/cancel`。

```python
text = []
def on_chunk(n):
    if n.update.session_update == "agent_message_chunk":
        text.append(n.update.content.text)

res = await session.prompt("你好", PromptOpts(on_chunk=on_chunk))
print("".join(text), res.stop_reason)
```

### 向用户提问

模型调用 `AskUserQuestion` 工具时，Agent 会暂停本轮，等待用户回答。SDK 把提问交给
`opts.on_question`，用它的返回值回复 Agent。不传 `on_question` 时 SDK 一律回复跳过。

**`QuestionRequest`**

| 字段 | 类型 | 说明 |
|------|------|------|
| `tool_call_id` | `str \| None` | 与流式通知里 `AskUserQuestion` 工具调用的 `tool_call_id` 相同 |
| `questions` | `list[QuestionItem]` | 题目，通常 1～4 道 |

**`QuestionItem`**

| 字段 | 类型 | 说明 |
|------|------|------|
| `key` | `str` | 作答键：`q_0`、`q_1`……按题目顺序编号 |
| `question` | `str` | 题目文本；模型没填时依次取 `header`、`Q1` 这样的序号 |
| `header` | `str \| None` | 题目的简短标签 |
| `options` | `list[QuestionOption]` | 选项（`label` 与可选的 `description`）。为空时这道题只能由用户直接输入文字 |
| `multi_select` | `bool` | 是否允许多选 |

**`QuestionAnswer`**

| 取值 | 说明 |
|------|------|
| `QuestionAnswer(type="submit", answers=...)` | 提交回答。`answers` 以 `key` 为键，单选题给字符串，多选题给字符串列表；用户也可以直接输入文字。没有出现在 `answers` 里、或者内容为空的题，SDK 回传 `未回答` |
| `QuestionAnswer(type="skip")` | 用户不回答，Agent 用已有信息继续本轮 |

```python
from managed_agent_sdk import PromptOpts, QuestionAnswer, QuestionRequest

async def on_question(req: QuestionRequest) -> QuestionAnswer:
    # 展示表单，等用户提交
    answers = await show_question_form(req.questions)
    if answers is None:
        return QuestionAnswer(type="skip")
    return QuestionAnswer(type="submit", answers=answers)

res = await session.prompt("帮我规划一个项目", PromptOpts(on_question=on_question))
```

- 本轮结束或被停止（`cancel_event` 置位、`prompt()` 所在 task 被取消）时，回调所在的 task
  会被取消，回调里的 `await` 抛出 `asyncio.CancelledError`。
- 回调抛异常，或返回的回答不合法（不是 `QuestionAnswer`、`answers` 里有不存在的键、值类型
  不对、单选题给了多个值），SDK 向服务端发取消，`prompt()` 抛出该异常（回答不合法时是
  `ValidationError`）。
- 等待用户回答的时间不计入 `cloud_task_stream_idle` 的无响应时长。
- 提问请求丢失（下发时 SSE 流正好断开）时，SDK 按同一轮 `AskUserQuestion` 工具调用的输入
  向用户提问：收到这个工具调用约 1.5 秒后仍没收到提问请求，就用工具调用里的题目调用
  `on_question`。同一次提问只调用一次 `on_question`。协议细节见
  [ACP 文档 §4.8.1](../acp/README.md#481-_codebuddyaiquestion)。

### 多模态输入

`input` 传 block 列表即可在一轮对话里混合文本、图片与文件引用。block 可以传 `dict`，
也可以传 `acp.schema` 里的 Pydantic 模型。可用的三个类型：

| 子类 | 关键字段 |
|------|---------|
| `text` | `text: str` |
| `image` | `data: str`（base64，**不带 `data:` 前缀**）、`mime_type: str`、`uri: str \| None` |
| `resource_link` | `uri: str`（仅公网 http(s)）、`name: str`、`mime_type` / `size` / `title` 可选 |

> 传裸 `dict` 时 `mime_type` 与 `mimeType` **两种 key 都可用**
> —— 官方 `acp` 包的 Pydantic 模型字段名是 `mime_type`、别名是 `mimeType`，两者都接受。

发图片：

```python
res = await session.prompt([
    {"type": "text", "text": "这张图片是什么颜色？"},
    {"type": "image", "data": png_base64, "mime_type": "image/png"},
])

# 传 Pydantic 模型等价
from acp.schema import ImageContentBlock, TextContentBlock

res = await session.prompt([
    TextContentBlock(type="text", text="这张图片是什么颜色？"),
    ImageContentBlock(type="image", data=png_base64, mime_type="image/png"),
])
```

发文件（md / json / txt 等）有两种方式：

```python
# ① 小文件：内容内联进 text
content = Path("config.json").read_text(encoding="utf-8")
await session.prompt(
    f'告诉我 buildId 的值：\n\n<file name="config.json">\n{content}\n</file>'
)

# ② 大文件：resource_link 指向公网 URL，服务端下载后交给 Agent 读
await session.prompt([
    {"type": "text", "text": "这个 JSON 里 name 字段的值是什么？"},
    {
        "type": "resource_link",
        "uri": "https://example.com/pkg.json",
        "name": "pkg.json",
        "mimeType": "application/json",
    },
])
```

`resource_link` 的两条硬要求：

- **`uri` 必须是公网可 GET 的 http(s) URL** —— `file://` 与内网地址（SSRF 防护）都不行；
  它是**指针**语义，不是内容载体。
- **单文件上限 100 MiB。**

> 没有「向沙箱上传文件」的接口，文件内容只能走上面两种方式传。

**模型绑在版本上。** 只把 `model` 传给 `agents.create()` 不生效，沙箱仍用服务端默认模型。
要用指定模型必须在 `versions.create(CreateVersionOpts(model=...))` 上传，再用该版本建会话。

### `session.subscribe(listener)`

**入参**：`listener: Callable[[SessionNotification], None]`
**出参**：`Callable[[], None]`（退订函数）

要求**先 `connect()`**，否则抛 `ValidationError`。

Listener 收到 `SessionNotification` 原样，不聚合、不改造。

`update.session_update` 的取值：

| 取值 | 含义 |
|------|------|
| `agent_message_chunk` | Assistant 回复增量 |
| `agent_thought_chunk` | Assistant 思考过程增量 |
| `user_message_chunk` | 用户消息回显 |
| `tool_call` / `tool_call_update` | 工具调用开始 / 状态更新 |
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
| `input_tokens` / `output_tokens` | 本轮输入 / 输出（服务端扩展） |
| `cached_read_tokens` / `cached_write_tokens` | 缓存读 / 写命中（服务端扩展） |
| `model` | 实际路由的模型（服务端扩展） |

拿它做水位提示（`used / size`）是合适的；**做计费统计用 `prompt()` 返回值的
`usage`**，见 [§7.3 读 token 用量](#读-token-用量)。

> `used`（水位）与 `input_tokens`（本轮）数值一致是正常的 —— 语义不同：
> 前者是累计视角，后者是本轮视角。

> 这些扩展字段由 SDK 的 `acp/compat.py` 补进上游 pydantic 模型（否则解析时
> 会被静默丢弃），订阅回调里直接以属性访问 —— `update.input_tokens`、
> `update.model` 等，与协议字段无差别。

### `session.cancel()`

取消进行中的对话。幂等，未建连时为空操作。

行为：

| 观察点 | 实际 |
|------|------|
| 是否真的停止 | ✅ 调用后不再产生新的 `agent_message_chunk` |
| `cancel()` 自身耗时 | ~2s，**不是立即返回** |
| `prompt` 的 `stop_reason` | **`"end_turn"`**，不是 `"cancelled"` |

⚠️ **别用 `stop_reason == "cancelled"` 判断是否取消成功** —— 服务端当前回的是
`end_turn`，与正常结束无法区分。要判断只能靠调用方自己的标记（例如在调
`cancel()` 前置一个 flag），或比较 `cancel()` 前后收到的 chunk 数。

### `session.set_model(model_id)`

切换本会话模型。

> **实验性** —— 底层协议尚未稳定。

### `session.disconnect()`

断开连接，**不影响服务端会话本身**，可重新 `connect()`。

---

## 9. A2A Inbound

### 读取配置：`(await agent.info())["A2AConfig"]`

A2A 配置收在 `AgentInfo` 的 `A2AConfig` 嵌套结构里（类型 `A2AConfig`）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `A2AEnabled` | `bool` | 配置里的**声明** |
| `A2APublicRef` | `str` | 对外 handle |
| `A2AEndpoint` | `str` | 对外 card 发现地址 |
| `A2AStatus` | `str` | `DRAFT` / `REGISTERED` / `DISABLED` / `NONE` / `UNKNOWN`（大写枚举） |

`A2AEnabled` 与 `A2AStatus` **不同源**：前者是你的声明，后者是注册中心里 card 的真实状态。注册由 `a2a.update()` 的 `enabled` 开关**直接触发**，不需要发布版本 —— 开启后一次调用即 `REGISTERED` 并分配 `A2AEndpoint`。

状态流转：

| 时机 | `A2AEnabled` | `A2AStatus` |
|------|------|------|
| 从未开启 | `False` | `"NONE"` |
| `update(UpdateA2AOpts(enabled=True))` 后 | `True` | `"REGISTERED"` |
| `update(UpdateA2AOpts(enabled=False))` 后 | `False` | `"DISABLED"` |

`NONE`（从未注册）与 `DISABLED`（注册过又关掉）语义不同；`UNKNOWN` 表示注册中心查询失败。
`A2APublicRef` / `A2AEndpoint` 一旦分配即长期保留，停用后仍回显 —— **判断能否对外调用要看 `A2AStatus`，不能看 `A2AEndpoint` 是否非空**。

> 四个 `A2A*` 字段收在 **`AgentInfo["A2AConfig"]`** 嵌套结构里，
> 直读 `info["A2AEnabled"]` 会 `KeyError`。`a2a.update()` 的返回值回显完整四个字段；
> 其它写接口（`agent.update()` / `update_routing()`）的返回值里 `A2AConfig` 可能不全，
> 读取 A2A 配置用 `agent.info()`。

> 技能清单不在此返回。读 skills 需 `version.info()` 后解析 `Manifest` 里的 `a2a.skills`。

### `agent.a2a.update(opts)`

**入参** `UpdateA2AOpts`：

| 字段 | 类型 | 语义 |
|------|------|------|
| `enabled` | `bool \| None` | **`None` = 不修改**；`False` 关闭 A2A 但保留已宣告的技能 |
| `skills` | `list[A2ASkill] \| None` | **`None` = 不修改；`[]` = 清空** |

`A2ASkill(id, name, description=None, tags=None, examples=None, input_modes=None, output_modes=None)`

**出参**：`AgentInfo`

---

## 10. A2A Outbound

让自己的 Agent 调用外部 A2A Agent。**入口只有一个**：`agent.external_agents`。

> **外部 Agent 从哪来** —— 它们由 **Agent Registry** 注册与管理，SDK 不提供注册入口
> （控制台同样不提供）。SDK 负责的是「把已注册的外部 Agent 绑到自己的 Agent 上」这层。
> 因此查询列出的是**企业内已注册**的 A2A Agent；新接入的外部 Agent 若不在列表里，
> 说明它还没在 Registry 注册完成。
>
> 对应地，SDK **不暴露注销**（`UnregisterExternalAgent`）：注销是租户级破坏性操作，
> 会连带删除该租户下**所有** Agent 对它的绑定且不可逆。既然注册不归 SDK 管，
> 就不该给出一个无法自行恢复的注销。要注销请到 Agent Registry 操作。

### 10.1 `agent.external_agents`

| 方法 | 入参 | 出参 |
|------|------|------|
| `bind(a2a_agent_id, opts=None)` | `str`、`BindExternalAgentOpts \| None` | `BindResult(binding_id=..., status=...)` |
| `unbind(binding_id, opts=None)` | `str`、`UnbindExternalAgentOpts \| None` | `UnbindResult(status=...)` |
| `list(opts=None)` | `ListExternalAgentsOpts \| PageOpts \| None` | `Page[ExternalAgentInfo]`（默认 `bound="BOUND"`） |
| `get(a2a_agent_id, opts=None)` | `str`、`RequestOpts \| None` | `ExternalAgentInfo` |

#### 怎么找「可以绑定」的外部 Agent

用 `list()` 的 `UNBOUND` 视图 —— 三种视图共用同一个 `DescribeExternalAgentList`：

| `bound` | 含义 |
|---------|------|
| `"BOUND"`（默认） | 已绑定到本 Agent 的 |
| `"UNBOUND"` | **尚未绑定的 —— 从这里挑一个喂给 `bind()`** |
| `"ALL"` | 不下发 filter、走服务端缺省，实测返回两者全集 |

```python
# 找这个版本下还能绑谁
candidates = await agent.external_agents.list(
    ListExternalAgentsOpts(bound="UNBOUND", version_id=version_id, limit=20)
)

result = await agent.external_agents.bind(
    candidates.items[0]["A2AAgentId"],
    BindExternalAgentOpts(version_id=version_id),   # ← 与查询用同一个版本
)
```

⚠️ **务必带 `version_id`** —— 绑定按 `(AgentId, VersionId)` 存储，不传则服务端按
初始版本判断：已绑到**其它版本**的条目会照样出现在 `UNBOUND` 结果里（总数不变），
拿去重复 `bind()` 属于服务端未定义行为。

> 服务端会**排除 Agent 自身**（即便自己已开启 A2A 并注册过，也不出现在可选列表里）。
>
> 传普通 `PageOpts`（无 `bound` / `version_id` 字段）时按 `BOUND` 视图查询。

⚠️ **`get()` 只能查到落在初始版本的绑定** —— 服务端 `DescribeExternalAgent`
**不接受 `VersionId`**（传了报 `UnknownParameter`），固定按初始版本查。绑到其他版本的
条目调 `get()` 会抛：

```
NotFoundError: external agent not bound to this agent   # ResourceNotFound.ExternalAgent
```

这个报错**不代表绑定失败** —— 用 `list(ListExternalAgentsOpts(bound="BOUND", version_id=...))`
仍能查到。要查非初始版本的绑定详情，只能走 `list()` 后自行筛选 `A2AAgentId`。

`BindExternalAgentOpts` / `UnbindExternalAgentOpts` / `ListExternalAgentsOpts` 的
公共字段 `version_id`：指定绑定落在父 Agent 的哪个版本，**缺省落在当前编辑版本**。
绑定按 `(AgentId, VersionId)` 存储 —— 要绑到其他版本上必须显式传 `version_id`，
缺省会落进初始版本，读起来像没绑上。

⚠️ **`unbind()` 必须传与 `bind()` 相同的 `version_id`** —— 它按
`(AgentId, BindingId, VersionId)` 定位。三种情况都抛同一个
`NotFoundError`（`ResourceNotFound.ExternalAgent`，`retryable=False`），
**无法从错误区分是哪种**：

| 情况 | 结果 |
|------|------|
| 重复解绑（已解过） | `NotFoundError` —— **不幂等** |
| `binding_id` 不存在 | `NotFoundError` |
| 绑在 test-1 却省略 `version_id` | `NotFoundError` |

所以解绑前用 `list(ListExternalAgentsOpts(bound="BOUND", version_id=...))`
确认状态，别靠捕异常判断。

`ListExternalAgentsOpts` 额外支持 `bound: Literal["BOUND", "UNBOUND", "ALL"]`
（默认 `BOUND`）：`ALL` 返回全部（已绑定 + 未绑定）。

`ExternalAgentInfo`：`A2AAgentId` / `BindingId`（仅已绑定）/ `Name` / `Description` / `IconUrl` / `Endpoint` / `A2AVersion` / `A2ASkillSet` / `Bound`

`Bound` 是**真值标记**，不是恒回显的布尔开关：

| 查询方式 | 是否回显 `Bound` |
|------|------|
| `list(ListExternalAgentsOpts(bound="BOUND", version_id=...))` | ✅ 全部为 `True` |
| `list(ListExternalAgentsOpts(bound="ALL", version_id=...))` | 仅已绑定项为 `True`，未绑定项是 `None` |
| `bound="UNBOUND"` | ❌ 不回显该 key |
| **任意视图但不传 `version_id`** | ❌ 不回显 |

判断绑定状态用 `is_bound(item)`
—— 别直接取值判断，三种形态行为不一致：

```python
from managed_agent_sdk import is_bound

page = await agent.external_agents.list(
    ListExternalAgentsOpts(bound="ALL", version_id=version_id)
)
bound = [x for x in page.items if is_bound(x)]
```

它取 `Bound is True` **或** `BindingId` 非空 —— 服务端这两个字段严格同源（出自
同一次绑定查找），互为印证，而 `BindingId` 是字符串、不受三态困扰。

⚠️ 它**不能区分「未绑定」与「查询时没传 `version_id`」** —— 后者服务端两个字段
都不回显，同样返回 `False`。绑定按 `(AgentId, VersionId)` 存储，查询务必带
`version_id`，否则结果无意义。

凭证不回显。`unbind` 用 `bind` 返回的 `binding_id`。

> ⚠️ 重复 `bind` 的行为服务端未定义。

---

## 11. 目录资源查询（连接器 / 技能 / 专家）

这三类是**平台侧已存在的资源**，只能查询：查到 ID 后回填到 Agent 或版本上。
创建与管理走控制台（服务端也只暴露了只读 Action）。

### 11.0 三者的配置入口互不相同

这是最容易搞错的地方 —— **连接器不进 manifest，技能和专家只能进 manifest**：

| 资源 | 查询 | 配置入口 | 最终落点 |
|---|---|---|---|
| 连接器 | `client.connectors.list()` | `connector_ids`（Action 入参） | manifest 的 `mcp_servers`（由服务端写入） |
| 技能 | `client.skills.list()` | `ManifestBuilder.skills()` | manifest 的 `skills` |
| 专家 | `client.experts.list()` | `ManifestBuilder.experts()` | manifest 的 `experts` |

连接器只传 ID，条目由服务端写入。**自己再往 manifest 里写 `mcp_servers` 会重复**。

⚠️ **连接器凭据失效会硬阻断整个对话** —— 绑一个 `Status: "ACTIVE"` 但凭据
已失效的连接器后，`prompt()` 不再回答任何问题，只回：

```
连接器 **<slug>** 凭据校验被拒绝，请联系管理员排查。
```

`stop_reason` 仍是 `"end_turn"`，**从协议层看不出失败**。要注意两点：

1. **`ConnectorItem["Status"]` 不反映凭据可用性** —— `ACTIVE` 只表示连接器本身启用
2. 这与「skill / expert ID 不存在」完全不同 —— 后者静默降级（能力缺失但对话正常），
   连接器凭据失败是**整体阻断**

排查时先摘掉连接器建个新会话对比（`migrate()` 不重建沙箱内 MCP，必须新建会话）。

出参的 `Source`（`BUILTIN`）小写后即 manifest 里的 `type`（`builtin`）。

完整闭环：

```python
# 1. 查
skills = await client.skills.list("BUILTIN", ListSkillsOpts(limit=50))
experts = await client.experts.list("BUILTIN")
connectors = await client.connectors.list_active()

# 2. 配
agent = await client.agents.create(
    CreateAgentOpts(
        agent_name="运维助手",
        manifest=(
            ManifestBuilder()
            .system_prompt("你是运维助手")
            .skills([{"type": "builtin", "id": s["SkillId"]} for s in skills.items])
            .experts([{"type": "builtin", "id": e["ExpertId"]} for e in experts.items])
            .build()
        ),
        # 连接器走独立入参，不进 manifest
        connector_ids=[c["ConnectorId"] for c in connectors.items],
    )
)
```

### 11.1 `client.connectors.list(opts=None)`

`DescribeConnectorList`。归属由云 API 网关注入的 `Uin` 决定，**没有企业 ID 入参**。

**入参** `PageOpts`：`offset` / `limit`

**出参** `Page[ConnectorItem]`。`ConnectorItem` 的三个标识不要混用：

| 字段 | 说明 |
|---|---|
| `ConnectorId` | 主表 ID，跨版本稳定 —— **配置时用这个** |
| `ConnectorSlug` | slug，等于 manifest 里 `mcp_servers` 条目的 `name` |
| `ConnectorKey` | **版本级** key（含 `-v{N}` 后缀），由服务端反推，调用方不应自己拼 |
| `Name` / `Description` / `AvatarUrl` | |
| `Source` | `ENTERPRISE_AGENT` / `ASSISTANT` |
| `EnterpriseId` | 归属企业 ID，回显即调用方主账号 Uin |
| `Type` | `MCP_SERVER` / `A2A` / `API_SERVICE` |
| `ServiceUrl` | |
| `AuthModes` | `list[str]`，取值 `NONE` / `ONEID` / `OAUTH2_IDP` |
| `LatestVersionNo` | `int` |
| `Status` | `ACTIVE` / `DISABLED` |
| `CreatorId` / `CreatedTime` / `ModifiedTime` | |

### 11.2 `client.connectors.list_active(opts=None)`

只取状态为 `ACTIVE` 的连接器（SDK 注入 `Status` filter），入参同 `list()`。
`DISABLED` 的连接器绑上去不生效，绝大多数场景要的是这个。

### 11.3 改连接器绑定

`connector_ids` 是该版本最终要绑的完整集合，服务端按它做全量覆盖：

```python
# 当前绑了 conn-1 / conn-2，只想留 conn-1
await v.update(UpdateVersionOpts(connector_ids=["conn-1"]))

# 解绑全部
await v.update(UpdateVersionOpts(connector_ids=[]))

# 只改别的、不动连接器绑定 —— 省略即可
await v.update(UpdateVersionOpts(model="m-2"))
```

回传 manifest 时**不需要**为连接器做任何处理：

```python
v = await agent.versions.get(version_id)
mft = json.loads((await v.info()).get("Manifest") or "{}")
mft["system_prompt"] = "改点东西"
await v.update(UpdateVersionOpts(manifest=mft, connector_ids=["conn-1"]))
```

服务端只收敛网关形态的连接器条目。自己声明的直连 MCP、A2A 出站条目
`a2a-agents`、形状异常的条目一律原样保留。

想知道「当前绑了哪些」，读 manifest 的 `mcp_servers`：网关条目的 `name`
即连接器的 `ConnectorSlug`，可用 `client.connectors.list()` 反查成 `ConnectorId`。

### 11.4 `client.skills.list(source, opts=None)`

`DescribeSkillList`。

**`source` 必填**，且是**数据通路判别而非筛选条件**：

| 取值 | 数据源 | 备注 |
|---|---|---|
| `BUILTIN` | 平台预置库 | |
| `CUSTOM` | 本企业自建库 | |
| `AUTHORIZED` | 跨企业授权库 | 可配 `account_id` / `agent_id` 收窄 |

三条通路数据源不同，**一次查不全**，要各查一次再合并。

**入参** `ListSkillsOpts`：`offset` / `limit` / `account_id` / `agent_id`

草稿与已停用的技能都会返回，`AUTHORIZED` 例外（服务端强制只返回已发布且启用的）。

**出参** `SkillPage`（继承 `Page[SkillItem]`，多一个 `counts`）：

| 字段 | 说明 |
|---|---|
| `SkillId` | `skill_` 前缀 —— 回填到 `skills()` 的 `id` |
| `Source` | `BUILTIN` / `CUSTOM` |
| `Name` | slug，仅 `CUSTOM` 返回 |
| `DisplayName` / `Description` / `Icon` | |
| `SkillVersion` | `v` 前缀 + 1~3 段数字，如 `v1.0.0` |
| `DownloadUrl` | `CUSTOM` / `AUTHORIZED` 为预签名 URL |
| `Enabled` | `bool` |

`counts` 为 `SkillCounts`（`Builtin` / `Custom` / `Total`），服务端可能不返回时为 `None`。

### 11.5 `client.experts.list(source, opts=None)`

`DescribeExpertList`。

**`source` 必填，且只有 `BUILTIN` / `CUSTOM`** —— 服务端校验白名单**不含
`AUTHORIZED`**（与技能不同），传了会被拒。

**入参** `PageOpts`：`offset` / `limit`（没有 `account_id` / `agent_id`）

**出参** `ExpertPage`（继承 `Page[ExpertItem]`，多一个 `counts`）。服务端列表项
与详情**共用同一结构**，故字段比 `SkillItem` 多：

| 字段 | 说明 |
|---|---|
| `ExpertId` | `ex_` 前缀，最长 15 字符 |
| `Source` | `BUILTIN` / `CUSTOM` |
| `Name` | slug，仅 `CUSTOM` 返回 |
| `DisplayName` / `Description` / `Icon` | |
| `ExpertVersion` | **无 `v` 前缀**（默认 `1.0.0`），与技能形态不同 |
| `CategoryId` / `CategoryName` | `CategoryName` 仅 `BUILTIN` 返回 |
| `PublishStatus` | 仅 `CUSTOM` 返回 |
| `Enabled` | `bool` |
| `DisabledReason` / `DownloadUrl` / `UpdatedBy` | |
| `Status` | `ENABLED` / `DISABLED` |
| `ZipFileName` / `ZipMd5` / `ZipSha256` | |
| `ZipSizeBytes` | **字符串序列化的 int64**（服务端规避 JS 精度丢失） |
| `ModifiedTime` | |

---

## 12. ManifestBuilder

Manifest 在协议层是 JSON 字符串，本 builder 提供类型化构建。

```python
manifest = (
    ManifestBuilder()
    .system_prompt("你是日志分析专家")
    .skills(["sk-log-parse"])
    .secret("API_KEY", "${source.api_key}")
    .env_var("TZ", "Asia/Shanghai")
    .build()
)
```

所有 setter 返回 `self`，支持链式调用。

| 方法 | 入参 | 出参 | 说明 |
|------|------|------|------|
| `system_prompt(prompt)` | `str` | `self` | 覆盖式 |
| `skills(ids)` | `list[str]` | `self` | **累加** |
| `experts(ids)` | `list[str]` | `self` | **累加** |
| `secret(key, value)` | `str, str` | `self` | 值支持 `${source.api_key}` 占位符 |
| `env_var(key, value)` | `str, str` | `self` | |
| `set(key, value)` | `str, Any` | `self` | 自定义扩展，统一写入 `metadata.<key>`（保留字段如 `version` 会被拒绝） |
| `to_dict()` | — | `dict` | 未序列化 |
| `build()` | — | `str` | JSON 字符串 |

### 不由 builder 承载的两类配置

manifest 里的 `mcp_servers` 与 `a2a.skills` **由服务端写入**，builder 不提供对应方法。
client 侧自己拼这两个字段会与服务端写入重复。

| manifest 字段 | 正确入口 | 服务端行为 |
|---|---|---|
| `mcp_servers` | `CreateAgentOpts(connector_ids=...)`<br>`UpdateVersionOpts(connector_ids=...)` | 每个连接器对应一条条目 |
| `a2a.skills` | `agent.a2a.update(UpdateA2AOpts(skills=...))` | 处理 `ModifyAgentA2AConfig` 时回写 |

**校验**：`to_dict()` / `build()` 要求至少有 `system_prompt` 或一个 skill。

⚠️ **白名单外的顶层字段不报错，而是被服务端静默丢弃**（落库前做一次白名单
投影）。所以拼错字段名的表现是「能力静默失效」而不是 400 —— 这正是要用
builder 而非手拼 JSON 的原因。真正会被拒绝的只有三类：顶层不是 JSON object、
已声明字段的**类型**不匹配、超过 256 KiB。

产出结构用 snake_case（`system_prompt`），`version` 为 `MANIFEST_VERSION`（`"2.0"`）。

---

## 13. 错误处理

全部继承 `CloudAgentError`。`CapiError` 及其子类携带 `capi_code`、`request_id`、`http_status`。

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
| `NetworkError` | — | `service_unavailable` | 传输层失败，**无 `capi_code`** |
| `TimeoutError` | — | — | 请求超时 |
| `ValidationError` | — | — | 本地校验失败，**未发请求** |
| `AcpNetworkError` | — | — | ACP 建连失败或长连接中断，`session.connect()` 抛出 |
| `AcpAuthError` | 401 / 403 | — | ACP 数据面鉴权失败，**不重试**，见下 |
| `AcpProtocolError` | — | — | ACP 报文不合规、方法不支持、响应形状异常 |

`AcpNetworkError` / `AcpAuthError` / `AcpProtocolError` 继承 `CloudAgentError` 而不是
`CapiError` —— 它们是会话长连接层的错误，与「控制面请求可能未到达服务端」的
`NetworkError` 是两件事，`except NetworkError` 捕不到它们。

`retryable` 为 `True` 的仅 `rate_limit` / `server_error` / `service_unavailable`。**它只是提示，SDK 不会自动重试。**

### `AcpAuthError` 与 `AcpNetworkError` 的处置相反

同为建连失败，但方向相反：网络抖动该重连，鉴权失败重连多少次都一样。所以
连接层遇到 401 / 403 会**立即停止重试**并抛 `AcpAuthError`，而不是耗到握手超时
再报一个「网络失败」—— 那样服务端给的拒绝理由就全丢了。

异常上带着排障需要的一切：

```python
from managed_agent_sdk import AcpAuthError

try:
    await session.connect()
except AcpAuthError as e:
    print(e.http_status)  # 401
    print(e.request_id)   # 服务端 x-request-id，贴给服务端可直接定位
    print(e)              # 含服务端响应原文
    raise                 # 重试无意义，别进重连循环
```

`request_id` 取自响应头 `x-request-id`，异常消息带服务端响应体原文 —— 这两样
一起贴给服务端团队就能定位，不需要再复现。

### `NetworkError` 要特别对待

它意味着**无法判断服务端是否已执行**。重试非幂等操作（创建 Agent / 版本 / 会话）前，应先调对应查询接口确认状态。

```python
from managed_agent_sdk import ConflictError, NetworkError, NotFoundError

try:
    await session.migrate("ver-new")
except ConflictError:
    pass       # 会话正在迁移中，稍后再试
except NotFoundError:
    pass       # 版本不存在或不属于该 Agent
except NetworkError as e:
    # 不确定是否已执行 —— 先 session.info() 查状态
    # （NetworkError 没有 capi_code：请求可能根本没到服务端）
    print(e.request_id)
```

`ValidationError` 在**发请求之前**抛出，说明参数写错了，重试无意义。

### 日志

一个 `logger` 配置对象管两个出口，各自独立开关与级别。默认开启控制台日志（`warn` 及更高级别），文件日志需显式配置 `file`。设置 `LoggerOpts(enable=False)` 可关闭控制台；文件出口独立控制：

```python
from managed_agent_sdk import ClientOpts, LogFileOpts, LoggerOpts, ManagedAgentClient

client = ManagedAgentClient(ClientOpts(
    logger=LoggerOpts(
        enable=True,        # 控制台
        level="warn",
        sink=lg,            # 缺省用模块级 logging.getLogger("managed_agent_sdk")
        file=LogFileOpts(   # 落盘。传了即开启，与控制台互不影响
            level="debug",  # 文件记全量
        ),
    ),
))
```

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `enable` | `bool` | `True` | 控制台日志开关；`False` 显式关闭 |
| `level` | `LogLevel \| None` | `"warn"` | 控制台级别；`debug` 会输出**已脱敏**的请求参数。传上表以外的值抛 `ValidationError` |
| `sink` | `Logger \| None` | 模块级 logger | 输出目标，兼容 `logging.Logger`；由 SDK 配置级别过滤，再由标准库决定最终输出 |
| `file` | `LogFileOpts \| None` | — | 落盘配置，见下；传了即开启 |

`LogFileOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `dir` | `str \| None` | `cwd/.wma-log` | 落盘目录；建不起来时回退系统临时目录，开启提示给出真实路径 |
| `filename` | `str \| None` | `"sdk-debug"` | 文件名（不含扩展名） |
| `level` | `LogLevel \| None` | `"debug"` | 文件级别，独立于控制台 |
| `max_bytes` | `int \| None` | `10 MB` | 单文件上限，超过即轮转 |
| `max_files` | `int \| None` | `3` | 归档保留数（磁盘上限约 `max_bytes × (max_files + 1)`） |
| `retention_days` | `int \| None` | `7` | 归档保留天数，`0` 不按时间清理 |
| `flush_ms` | `int \| None` | `1000` | 缓冲刷盘间隔 |

文件带环境头（SDK 版本、运行时、地域、端点、超时），每行带时间戳与级别；
`AKID` / `Bearer` / `secret_key` 类凭据写盘前被遮蔽，内网地址不遮（定位根因要用）。
进程退出时自动刷干缓冲（`atexit` + 信号钩子）；也可手动 `client.close_log_file()`。
跨运行追加，头部（pid 与开始时间）即会话分界。

SDK **不调 `basicConfig`、不加任何 handler** —— 默认使用模块级 logger；最终是否输出仍受宿主的 `logging` 配置影响。

控制面与数据面（ACP）共用这一组配置：

| 级别 | 覆盖内容 |
|------|---------|
| `error` | ACP 鉴权失败（401/403，不重试）、换票返回空 `AccessToken` |
| `warn` | 重连耗尽、心跳超时、换票失败后回退旧票、丢弃非法报文、token 缓存作废、服务端未返回 `ExpiresIn` 时的兜底估算 |
| `debug` | 建连 / 断开 / 重连退避时长、SSE 流结束、控制面请求参数（已脱敏）、token 缓存命中 / 换新 / 并发合并 |

客户端默认在 SDK 层按 `"warn"` 过滤，也可配置 `level="off"` 或 `enable=False` 关闭控制台。即使宿主启用了 root logger，显式关闭仍有效。独立构造低层 ACP 对象且未配置 logger 时，继续由宿主的标准库 `logging` 控制级别。

日志按层带固定前缀，两侧一致，可用同一套关键词检索：

| 前缀 | 层 |
|------|---|
| `[capi <traceId>]` | 控制面云 API 调用。记录完整 `X-TC-TraceId`（包括调用方传入的值），请求 / 响应 / 错误三条日志共用，便于服务端定位 |
| `[session <sessionId>]` | 每轮 prompt 的开始、结束或失败日志带完整 `traceId`；失败时只记错误类型，不记录对话正文 |
| `[auth]` | OneID 换票（缓存、临期刷新、并发合并、作废） |
| `[acp-transport conn=<id>]` | 数据面传输，带连接 ID |

> **ACP 日志只记元信息**（连接 ID、字节数、重连次数、错误类型），
> **不记报文内容** —— SSE 帧里有用户对话正文，写进日志等于把用户输入落到
> 你的日志系统里。需要看报文请在自己的 `on_chunk` / `subscribe` 里处理。

### 日志脱敏

`log_level="debug"` 会打印控制面请求参数与耗时。这些字段被**递归遮蔽**为 `***`（大小写不敏感，递归 4 层）：

`secretId`、`secretKey`、`token`、`password`、`apiKey`、`secret`、`credential`、`authorization`、`chatToken`、`accessToken`、`manifest`

### 上报

SDK 内置云端任务 E2E 埋点，直接通过 HTTP 上报伽利略，无需额外注入或配置：接入 token 已内置，**默认开启并上报正式环境（`production`）**。上报在后台线程中批量进行，失败静默丢弃，不影响业务调用。

```python
from managed_agent_sdk import ClientOpts, ManagedAgentClient, PromptOpts, TelemetryOpts, TurnTelemetryOpts

client = ManagedAgentClient()  # 默认即开启上报

await session.prompt("...", PromptOpts(
    trace_id=trace_id,                                       # 可选：业务在点击发送时生成的 trace
    telemetry=TurnTelemetryOpts(click_time_ms=clicked_at),   # 可选：点击时刻，用于计算端到端耗时
))

# 显式关闭
ManagedAgentClient(ClientOpts(telemetry=TelemetryOpts(enabled=False)))
```

`TelemetryOpts`（`ClientOpts.telemetry`）：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `enabled` | `bool` | `True` | 上报开关；`False` 显式关闭 |
| `env` | `str \| None` | `"production"` | 上报环境；只有 `"production"` 进入正式环境，其余值进入测试环境。仅 SDK 自身的 e2e 联调设为 `"development"`，业务无需配置 |
| `uid` | `str \| None` | `""` | 用户标识，写入批次信息 `uid` |
| `app_version` | `str \| None` | SDK 版本 | 写入事件字段 `appVersion` 与批次信息 `version` |
| `entry_source` | `str \| None` | `"wma_sdk_python"` | 入口来源，可被单轮配置覆盖 |
| `http_post` | `Callable \| None` | urllib | 替换上报请求函数，签名 `(url, body, headers) -> None` |

`TurnTelemetryOpts`（`session.prompt()` 的 `opts.telemetry`）：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `click_time_ms` | `int \| None` | `prompt()` 调用时刻 | 用户点击发送的时刻（epoch 毫秒），用于计算 `e2e_duration_ms` |
| `entry_source` | `str \| None` | 客户端配置 | 覆盖本轮入口来源 |
| `scene` | `str \| None` | 自动判定 | 新建会话首轮为 `new`，后续轮次及恢复的会话为 `continue` |
| `model` | `str \| None` | 服务端返回的模型 | 发起本轮使用的模型；`auto` 原样上报，不被服务端返回的模型覆盖 |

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
| `trace` | 本轮完整 `trace_id`，与 `PromptResponse.trace_id` 一致 |
| `event_time_ms` | 事件发生时刻 |
| `event_schema_version` | 当前为 `1.0.0` |
| `appVersion` | 默认 SDK 版本 |
| `os` | 仅 macOS / Windows 上报，取值 `macos` / `windows` |
| `entry_source` | 默认 `wma_sdk_python`（Node SDK 为 `wma_sdk_node`） |
| `scene` | `new` / `continue`，见上 |
| `model` | 优先使用发起本轮时指定的模型；未指定时在服务端返回前省略，返回后加入后续事件 |
| `conversation_id` | 会话 ID |

批次信息另含 `uid`、`version`、`aid`、`env`、`platform`，扩展信息含 `sdk: "python"` 与 `sdk_version`。`aid` 是主机名与用户名的哈希，不上报原值。

> **不上报对话内容** —— 用户输入、模型回复、图片、异常消息、拒绝详情与响应正文
> 都不会发送。`error_code` 只发送受控类别，其他错误统一记为 `unknown`；不发送 `mode`。

事件每满 20 条或每 2 秒发送一批，单次请求 5 秒超时；网络长时间不可用时队列最多保留
1000 条，超出丢弃最旧的。`await client.aclose()` 等待队列发送完毕并关闭上报线程，进程
退出时（`atexit`）也会尝试发送剩余事件；会话数据面连接需单独关闭。

---

## 14. 类型索引

### 出参类型（`TypedDict`，PascalCase）

| 类型 | 字段 |
|------|------|
| `AgentInfo` | `AgentId` `AgentName` `Description` `AvatarUrl` `IsDebug` `RoutingSet` `ActiveSessionCount` `AccountId` `CreatedTime` `ModifiedTime` `A2AConfig`（含 `A2AEnabled` `A2APublicRef` `A2AEndpoint` `A2AStatus`） |
| `AgentListItem` | `AgentInfo` 的子集，见 §5 |
| `VersionInfo` | `VersionId` `AgentId` `VersionName` `Status` `Description` `Model` `Manifest` `SessionCount` `CreatedTime` `ModifiedTime` |
| `AgentVersionItem` | 见 §6 |
| `SessionInfo` / `SessionItem` | 见 §7 |
| `MessageEvent` / `Message` / `ToolCall` / `TokenUsage` | 见 §7.3 |
| `ExternalAgentInfo` / `A2ASkillItem` | 见 §10.1 |
| `A2AConfig` | 见 §9 |
| `BuiltinModel` | 见 §4.0 |
| `ConnectorItem` | 见 §11.1 |
| `SkillItem` / `SkillCounts` | 见 §11.3 |
| `ExpertItem` / `ExpertCounts` | 见 §11.5 |
| `RoutingItem` | `VersionId`（str）`Weight`（float） |

两个易错点：

- `ActiveSessionCount` 缺省表示**服务端未统计，不等于 0**
- `RoutingSet` 空路由时是 `[]` 而非缺省 —— 「未配置路由」与「字段缺失」语义不同

### 数据面类型（ACP）

`session.prompt()` 相关的类型从包根导出，无需 `import acp.schema`：

| 类型 | 说明 |
|------|------|
| `ContentBlock` | `TextContent` / `ImageContent` / `AudioContent` / `ResourceLink` / `EmbeddedResource` 的联合，即上游 `acp.schema` 的 `*ContentBlock`（别名对齐 Node 版导出名）。`prompt()` 传字符串时 SDK 自动包成 `[{"type": "text", "text": ...}]`，多数场景无需直接使用 |
| `PromptResponse` | `stop_reason`（`"end_turn"` / `"max_tokens"` / `"max_turn_requests"` / `"refusal"` / `"cancelled"`）`refusal` `trace_id` `usage` |
| `UsageInfo` | 本轮 token 消耗：`total_tokens` `input_tokens` `output_tokens` `thought_tokens` `cached_read_tokens` `cached_write_tokens` `model` `request_id`（全部可选，服务端按需下发） |
| `RefusalReason` | `stop_reason == "refusal"` 时的结构化原因：`category` `details` `request_id` `status_code` `source`（服务端不给时整个 `refusal` 为 `None`） |
| `SessionNotification` | `{ session_id, update, _meta? }`，订阅回调收到的通知（数据面 camelCase） |
| `AcpConnectionState` | `"INITIAL"` / `"CONNECTING"` / `"OPEN"` / `"CLOSING"` / `"CLOSED"` |
| `NotificationListener` | 订阅者签名 `Callable[[SessionNotification], None]`，`session.subscribe()` 用 |

### 枚举

| 类型 | 取值 |
|------|------|
| `VersionStatus` | `"DRAFT"` / `"ENABLED"` / `"DISABLED"`（大写枚举，CAPI 规范 1.2.2） |
| `SessionStatus` | `"CREATING"` / `"ACTIVE"` / `"IDLE"` / `"MIGRATING"` / `"FAILED"` / `"ARCHIVED"` |
| `SessionSource` | `"CLOUD"` / `"CHANNEL"` / `"SCHEDULED_TASK"` / `"A2A"`（大写枚举） |
| `A2AStatus` | `"DRAFT"` / `"REGISTERED"` / `"DISABLED"` / `"NONE"` / `"UNKNOWN"` |
| `MessageEventType` | `"USER"` / `"ASSISTANT"` / `"TOOL"` |
| `ToolCallStatus` | `"PENDING"` / `"IN_PROGRESS"` / `"SUCCEEDED"` / `"FAILED"` |
| `CapiErrorType` | 8 值，见 §12 |
| `SkillSource`（入参） | `"BUILTIN"` / `"CUSTOM"` / `"AUTHORIZED"` |
| `ExpertSource`（入参） | `"BUILTIN"` / `"CUSTOM"`（**无 `AUTHORIZED`**） |
| `PublishStatus` | `"DRAFT"` / `"PUBLISHED"` |
| `EnabledStatus` | `"ENABLED"` / `"DISABLED"` |
| `ConnectorStatus` | `"ACTIVE"` / `"DISABLED"` |
| `ConnectorSource` | `"ENTERPRISE_AGENT"` / `"ASSISTANT"` |
| `ConnectorType` | `"MCP_SERVER"` / `"A2A"` / `"API_SERVICE"` |
| `ConnectorAuthMode` | `"NONE"` / `"ONEID"` / `"OAUTH2_IDP"` |

`SessionStatus` 有两个易误解的取值：

- **`IDLE` 不代表沙箱已释放** —— 它表示「上一轮对话结束、等待下一轮输入」，
  是秒级翻转的轮次状态，沙箱照常运行。服务端还把 Runtime 级的「休眠」也映射到
  这个值上，**两者无法从 SDK 侧区分**。
- **`ARCHIVED` 无法主动进入** —— 服务端没有归档接口，该状态只在异常路径
  （初始化失败、Runtime 被删）下由服务端写入，不是「正常用完后的终态」。

### 入参类型（`dataclass`，snake_case）

`CreateAgentOpts`、`UpdateAgentOpts`、`CreateSessionOpts`、`UpdateA2AOpts`、`CreateVersionOpts`、`CreateVersionFromSourceOpts`、`UpdateVersionOpts`、`MessageListOpts`、`PromptOpts`、`A2ASkill`

向用户提问（见 [§ 向用户提问](#向用户提问)）：`QuestionRequest`、`QuestionItem`、`QuestionOption`、`QuestionAnswer`

目录资源查询：`ListSkillsOpts`、`SkillPage`、`ExpertPage`、`StripGatewayMcpResult`、`GatewayMcpEntry`

### 配置类型

`ClientOpts`、`RequestOpts`、`PageOpts`、
`Page`、`Credentials`、`OpenApiOpts`、`Logger`、`LogLevel`、`Language`、
`ChatCredentialProvider`

> `ChatCredentialProvider` 是 Protocol —— 自定义鉴权时按它实现（默认实现
> `OneIdCredentialProvider`，两者都从包根导出）。
>
> 实现它要落实两个方法：`get_token()` 自己管缓存与临期刷新（传输层每次请求都会调）；
> `invalidate()` 在收到 **401** 时被调用，必须真的清掉缓存 —— 服务端可能提前失效
> 一张本地看来还没到期的票，不清的话下次取票又拿回那张废票，401 一直复现。
> 403 不会触发它（已认证但无权限，换新票也一样）。
>
> 若 `get_token()` 内部做了并发合并，注意 `invalidate()` 还要让**在途请求**的结果
> 不进缓存 —— 否则那张刚判定为不可信的票会被在途请求写回，等于原地复活。

### 常量

| 常量 | 值 |
|------|-----|
| `DEFAULT_ENDPOINT` | `"workbuddyenterprise.ap-beijing.tencentcloudapi.com"` |
| `DEFAULT_API_VERSION` | `"2026-07-09"` |
| `DEFAULT_REGION` | `"ap-beijing"` |
| `DEFAULT_TIMEOUT_MS` | `30000` |
| `MAX_PAGE_LIMIT` | `100`，**全部列表方法统一** |
| `MANIFEST_VERSION` | `"2.0"` |
| `__version__` | 当前 SDK 版本号，如 `"0.0.1"`。提 issue 时附上它 |

### 工具函数

| 函数 | 用途 |
|------|------|
| `is_bound(item)` | 把三态 `Bound` 收敛成布尔，见 §10.1 |
