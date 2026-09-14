# Managed Agent SDK（Python）— API 参考

包名：`managed-agent-sdk`　模块：`managed_agent_sdk`
运行环境：**Python 3.10+**

控制面走腾讯云 API，数据面走 ACP 协议，两段凭证由 SDK 内部缝合。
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
- [11. 沙箱模板](#11-沙箱模板clientsandbox_templates)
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

        # version_type 必填；manifest 服务端必填（空值被 SDK 本地拦截）
        version = await agent.versions.create(CreateVersionOpts(
            version_type="test",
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
agent = await client.agents.get("agent-xxx")
agent.snapshot["AgentId"]   # ✅
agent.snapshot["agent_id"]  # ❌ 不存在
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

> ⚠️ 沙箱模板域例外 —— 它的 `CreatedTime` / `ModifiedTime` 由 Go `time.Time` 序列化且不带 `omitempty`，零值会输出看似合法的 `'0001-01-01T00:00:00Z'`，判空要检查前缀：
> ```python
> t = tpl.get("CreatedTime")
> valid = t if t and not t.startswith("0001-01-01") else None
> ```

### 分页

列表方法统一用 `PageOpts(offset=..., limit=...)`，返回 `Page`：

```python
page = await client.agents.list(PageOpts(limit=10))
page.total_count       # 满足条件的总数
page.items             # 当页数据
len(page)              # 当页条数
for a in page: ...     # 可直接迭代
```

`limit` 默认 20、上限 **200**（服务端各域 `def.MaxLimit`）。例外：
`session.messages()` 走 Tracing 域，上限是 **100**（底层 lamp-core 单次返回上限，
服务端对超限直接返回 `InvalidParameter` 而非截断）。

### 排序

`client.agents.list()` 与 `client.sessions.list()` /
`agent.sessions.list()` 支持排序，分别用 `AgentListOpts` / `SessionListOpts`
（都是 `PageOpts` 子类）：

```python
from managed_agent_sdk import AgentListOpts, SessionListOpts

await client.agents.list(AgentListOpts(sort_by="updated_at", sort_direction="ASC"))
await client.sessions.list(SessionListOpts(sort_by="LAST_ACTIVE_AT"))
```

> ⚠️ 两者的 `sort_by` 枚举**不同源**，大小写不能混用：
>
> | 接口 | 取值 | 来源 |
> |------|------|------|
> | `DescribeAgentList` | `created_at` / `updated_at` | 直传存储层列白名单（小写下划线） |
> | `DescribeAgentSessionList` | `CREATED_AT` / `UPDATED_AT` / `LAST_ACTIVE_AT` | CAPI 大写枚举 |
>
> 写错形态服务端**静默回落默认排序**，不报错。

`sort_direction` 取 `"ASC"` / `"DESC"`，不传时服务端默认 `DESC`。

### 过滤

```python
from managed_agent_sdk import Filter, PageOpts

await client.agents.list(PageOpts(filters=[Filter(name="AgentName", values=["x"])]))
```

多个 Filter 之间是 AND，同一 Filter 内多个 `values` 是 OR。

`exact_match` 控制匹配方式：缺省（`None`）走大小写不敏感的子串匹配，
`True` 走大小写敏感的完全匹配。

```python
await client.agents.list(
    PageOpts(filters=[Filter(name="Model", values=["m1"], exact_match=True)])
)
```

> 只有服务端在内存里用 `capiutil.MatchFilter` 过滤的 Action 会读 `exact_match`；
> 走 SQL 的过滤（如 `DescribeAgentList` 的 `AgentName`）匹配方式由服务端固定，
> 传了也不生效。

> ⚠️ `name` 拼错时服务端**静默返回空列表**而非报错。查不到数据先核对 filter 名。

### 逐请求选项

所有方法的 opts 都继承 `RequestOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `timeout` | `int \| None` | 覆盖本次超时（毫秒） |
| `headers` | `dict[str, str] \| None` | 追加请求头（如 `traceparent`），不覆盖签名头 |

### 不做自动重试

请求失败**直接抛异常**。因为 `create` 类接口非幂等且无 `ClientToken`，重试 `sessions.create()` 会重复拉起沙箱并**产生真实费用**。

异常上的 `retryable` 仅作信息提示，SDK 不据此行动。

例外是 **ACP 断线自动重连**（断点续传，**不重放 prompt**）—— 那是连接层恢复，与请求重试无关。

---

## 3. 与 Node 版的差异

只有这几处，都是语言惯例或依赖差异，**不影响 API 语义**：

| 项 | Node | Python | 原因 |
|----|------|--------|------|
| 命名 | `camelCase` | `snake_case` | Python 惯例 |
| 入参传递 | 对象字面量 | `dataclass` | Python 无对象字面量类型推导 |
| 取消对话 | `AbortSignal` | `asyncio.Event` | Python 异步取消惯例 |
| 日志方法 | `logger.warn` | `logger.warning` | 兼容标准库 `logging.Logger` |
| 依赖的官方 SDK | `tencentcloud-sdk-nodejs-common` | `tencentcloud-sdk-python-common` | 两端都用官方 SDK 承担签名与信封拆解 |
| 阻塞模型 | 原生异步 | 官方 SDK 同步，SDK 内部用 `asyncio.to_thread` 桥接 | 不阻塞事件循环 |
| `manifest` 读取 | `JSON.parse(...)` | `version.manifest_dict()` | 提供便利方法，省一次手写 `json.loads` |

签名、`{"Response": {...}}` 信封拆解、`Response.Error` → 异常均由官方 SDK 承担，两端一致。

Python 侧额外做了一层 ACP 上游模型兼容（`acp/compat.py`）：上游用 pydantic 严格校验，
而服务端 `usage` 不返回协议声明为必填的 `totalTokens` —— TypeScript 无运行时校验故不受影响，
Python 会硬失败。补丁**只放宽已实测确认缺失的字段**，其余仍受校验。服务端补齐后可移除。

---

## 4. ManagedAgentClient

### `ManagedAgentClient(opts=None)`

**入参** `ClientOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `credentials` | `Credentials \| None` | 读环境变量 | 省略则读 `TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY` |
| `region` | `str` | `"ap-beijing"` | 地域 |
| `endpoint` | `str` | `"workbuddyenterprise.ap-beijing.tencentcloudapi.com"` | 接入点域名（不含协议） |
| `api_version` | `str` | `"2026-07-09"` | 云 API 版本号 |
| `timeout` | `int` | `30000` | 单请求超时（毫秒） |
| `language` | `"zh-CN" \| "en-US"` | `"zh-CN"` | 服务端错误信息语言 |
| `proxy` | `str \| None` | — | HTTP 代理 |
| `logger` | `Logger \| None` | — | 兼容 `logging.Logger` |
| `log_level` | `"off"\|"error"\|"warn"\|"info"\|"debug"` | `"off"` | `debug` 输出已脱敏的请求参数 |

`Credentials(secret_id=..., secret_key=...)`。缺少凭证时构造即抛 `AuthError`。

### 属性与方法

| 成员 | 类型 | 说明 |
|------|------|------|
| `region` | `str` | 当前地域 |
| `capi` | `CapiClient` | 底层客户端，**逃生舱** |
| `agents` | — | Agent 管理，见 §5 |
| `sessions` | — | 跨 Agent 会话查询，见 §7.1 |
| `models` | — | 平台内置模型查询，见 §4.0 |
| `external_agents` | `ExternalAgentRegistry` | 外部 Agent 注册，见 §10.1 |
| `sandbox_templates` | `SandboxTemplateRegistry` | 沙箱模板管理，见 §11 |
| `aclose()` | `async` | 关闭连接池 |

### `client.capi.call(action, params=None, opts=None)`

调用 SDK 未封装的接口。

| 参数 | 类型 | 说明 |
|------|------|------|
| `action` | `str` | 接口名 |
| `params` | `dict \| None` | 业务参数，PascalCase。`None` 值会被递归剔除 |
| `opts` | `RequestOpts \| None` | |

**出参**：`dict[str, Any]`（已拆 `Response` 信封，含 `RequestId`）。

```python
raw = await client.capi.call("SomeAction", {"AgentId": "agent-xxx"})
print(raw["RequestId"])
```

---

## 4.0 `client.models` —— 平台内置模型查询

**先查可用模型，再创建 Agent，不要盲填字符串。**

`model` 字段是**自由字符串，控制面不做任何校验**。这意味着：

```python
# ❌ 危险：控制面接受，但 'deepseek-v3-typo' 根本不存在。
#    Agent 能建成、版本能发，直到对话时才报错 —— 且错误在数据面，
#    与控制面调用栈完全脱节，排查困难。
await client.agents.create(CreateAgentOpts(agent_name="x", model="deepseek-v3-typo"))
```

控制面/数据面校验分离是已知行为（见 #100478）：创建时不拦，对话时才发现模型不受支持。
**唯一的防御是先查可用列表**，从 `ModelId` 里选：

```python
# ✅ 正确：先查，过滤 ENABLED，取 ModelId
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

**入参** `PageOpts`（`offset` / `limit` / `filters`）；**出参** `Page[BuiltinModel]`。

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
| `DescriptionZh` / `DescriptionEn` | `str` | 描述 |

内置模型数量很少（平台级），一页即可取完，故只提供 `list()`。

---

## 5. Agent 管理

### `client.agents.create(opts)`

**入参** `CreateAgentOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `agent_name` | `str` | ✅ | 长度 2~32 字符（中文按 1 计） |
| `model` | `str \| None` | | 模型标识。**控制面不校验合法性**，建议取 `client.models.list()` 的 `ModelId`，见 §4.0 |
| `manifest` | `dict \| str \| None` | | dict 会自动序列化 |
| `description` | `str \| None` | | |
| `avatar_url` | `str \| None` | | |
| `connector_ids` | `list[str] \| None` | | 绑定的连接器 ID。服务端把每个连接器物化成一条 `mcp_servers` 网关条目写进 `default` 版本的 manifest，因此 `manifest` 里**不应**自带这些条目。空列表与省略等价 |
| `account_id` | `str \| None` | | 绑定的 OneID 企业账号 ID。**创建时确定、之后不可变**（服务端无换绑接口）；必须是当前 Uin 在企业授权表中已授权的租户 |

**出参**：`Agent`

服务端会自动创建唯一的 `default` 版本承载 manifest。

> ⚠️ 非幂等：重复调用会创建多个同名 Agent。

> ⚠️ **沙箱模板只能在版本级绑定**。服务端 `CreateAgent` 虽然接收
> `SandboxTemplateId`，但建号链路不消费它（`default` 版本的模板恒为空），
> 所以 SDK 不暴露该入参，避免「以为绑上了实际没有」。改 `default` 版本或建
> `test`/`prod` 版本时指定。

### `client.agents.get(agent_id, opts=None)`

**入参**：`agent_id: str`、`opts: RequestOpts | None`
**出参**：`Agent`，快照含完整 `AgentInfo`（`RoutingSet` / `A2A*` 齐全）。

### `client.agents.list(opts=None)`

**入参**：`PageOpts`
**出参**：`Page[AgentListItem]`

`AgentListItem` 对齐服务端列表出参 `AgentItem`（不含 `RoutingSet` / `A2AConfig` /
`ActiveSessionCount`，需要这些字段用 `get()`）：`AgentId` / `AgentName` /
`Description` / `AvatarUrl` / `CreatedTime` / `ModifiedTime` / `A2AEnabled` /
`A2AEndpoint` / `A2AStatus` / `PublicApiEnabled` / `PublicApiUrl` / `CreatorUin` /
`SessionCount` / `Model` / `LatestVersionId` / `LatestVersionName`。其中最新版本
摘要三项让列表场景无需对每个 Agent 再调 `get()`。

手动翻页时用导出的 `MAX_PAGE_LIMIT`（200）收敛 `limit` —— 超过上限服务端会静默截断，与预期的翻页步长不一致会导致重复或漏读：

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

两个例外域的上限是 **100** 且由 SDK 本地拦截（超限直接抛 `ValidationError`）：
`session.messages()`（Tracing 域）与 `models.list()`（builtin 域，服务端会静默
截断到 100，按原步长翻页会漏读）。

### Agent 属性

| 属性 | 类型 | 说明 |
|------|------|------|
| `agent_id` | `str` | |
| `agent_name` | `str` | |
| `snapshot` | `AgentInfo` | 完整快照，不发请求 |
| `routing` | `list[RoutingItem]` | 未配置时为 `[]` |
| `versions` | `AgentVersions` | §6 |
| `sessions` | `AgentSessions` | §7.2 |
| `a2a` | `AgentA2A` | §9 |
| `external_agents` | `AgentExternalAgents` | §10.2 |

`snapshot` 在 `update` / `update_routing` / `a2a.update` 成功后自动刷新。

### `agent.update(opts)`

**入参** `UpdateAgentOpts`：`agent_name` / `description` / `avatar_url`（均可选，只传要改的）
**出参**：`AgentInfo`

三个字段全为 `None` 时 SDK **本地**抛 `ValidationError`（服务端
`InvalidParameter.NoUpdatableField`），不发请求。

### `agent.update_routing(routing, opts=None)`

覆盖式设置流量分发。

**入参**：`routing: list[RoutingItem]`，`RoutingItem` 是 `{"VersionId": str, "Weight": float}`

SDK 本地前置校验（与服务端规则一致）：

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

### 三态模型

出参的 `VersionType` 为**大写枚举**（`DEFAULT` / `TEST` / `PROD`，CAPI 规范 1.2.2）：

| 出参值 | 产生方式 | 可编辑 | 可废弃 |
|------|---------|--------|--------|
| `DEFAULT` | 创建 Agent 时自动生成，唯一 | ✅ | ❌ |
| `TEST` | `versions.create(version_type="test")` | ✅ | ✅ |
| `PROD` | `versions.create(version_type="prod")` | ❌ 冻结 | ✅ |

> 入参 `version_type` 用小写（`"test" / "prod"`），SDK 转为 `IsTest` 下发；
> 读回来的 `VersionType` 是大写枚举。过滤版本列表时 `Filter` 值也用大写（`TEST`/`PROD`）。

> ⚠️ **创建 prod 版本不等于对外生效** —— 还要调 `agent.update_routing()` 切流。

### `agent.versions.create(opts)`

**入参** `CreateVersionOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `version_type` | `"test" \| "prod"` | ✅ | 必须显式指定 |
| `model` | `str \| None` | | 同 §4.0，建议取 `client.models.list()` 的 `ModelId` |
| `manifest` | `dict \| str \| None` | ✅ | **服务端必填**（空串即 `InvalidParameterManifestRequired`），SDK 本地拦截空值 |
| `description` | `str \| None` | | |
| `sandbox_template_id` | `str \| None` | | 沙箱模板 ID（`tpl-xxx`），见 §11 |

**出参**：`Version`

> `version_type` 强制必填是刻意设计：服务端入参是 `IsTest: bool`，漏传即**静默发布 prod**。
> `manifest` 服务端必填；要从源版本派生用 `create_from_source()`，那里 manifest 可选
> （不传沿用源版本）。`versions.create()` 传空 manifest 被 SDK 本地 `ValidationError` 拦截。

### `agent.versions.create_from_source(opts)`

**入参** `CreateVersionFromSourceOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `source_version_id` | `str` | ✅ | 任意未废弃版本 |
| `version_type` | `"test" \| "prod"` | ✅ | |
| `model` / `manifest` / `description` | | | 覆盖源版本；未传则沿用。`model` 同 §4.0 取 `ModelId` |
| `sandbox_template_id` | `str \| None` | | 覆盖源版本的沙箱模板；未传则沿用 |

**出参**：`Version`

### `agent.versions.list(opts=None)`

**入参**：`PageOpts`，支持 `Filter(name="VersionType", values=["PROD"])`（Filter 值为大写枚举）
**出参**：`Page[VersionBrief]`

`AgentVersionItem`（服务端集合字段名为 **`AgentVersionSet`**，非 `VersionSet`）：
`VersionId` / `VersionName` / `VersionType` / `Model` / `SandboxTemplateId` / `Status`（`DRAFT` / `ENABLED` / `DISABLED`）/ `SessionCount` / `CreatedTime` / `ModifiedTime`

### `agent.versions.get(version_id, opts=None)`

**出参**：`Version`，快照含 `Manifest`。

### Version 属性与方法

| 成员 | 类型 | 说明 |
|------|------|------|
| `version_id` | `str` | |
| `agent_id` | `str` | |
| `version_name` | `str` | 形如 `default` / `test-3` |
| `version_type` | `str \| None` | |
| `status` | `int \| None` | 见下表 |
| `snapshot` | `VersionInfo` | |
| `manifest_dict()` | `dict` | 解析 `Manifest` JSON 字符串 |

**版本状态取值**

| 值 | 含义 |
|----|------|
| `"DRAFT"` | 草稿 |
| `"ENABLED"` | 已启用 |
| `"DISABLED"` | 已停用 |

> 历史上是 int（`0`/`1`/`2`），云 API 规范整改后已统一为**大写字符串枚举**
> （CAPI 规范 1.2.2）。服务端出参不带 omitempty，恒回显。

### `version.update(opts)`

**入参** `UpdateVersionOpts`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `model` | `str \| None` | |
| `manifest` | `dict \| str \| None` | |
| `description` | `str \| None` | |
| `sandbox_template_id` | `str \| None` | |
| `connector_ids` | `list[str] \| None` | 绑定的连接器 ID。服务端物化成 `mcp_servers` 网关条目写进 manifest，故 `manifest` 里**不应**自带这些条目。空列表与省略等价 |

**出参**：`VersionInfo`

全部字段为 `None` 时 SDK **本地**抛 `ValidationError`（服务端
`InvalidParameter.NoUpdatableField`）—— `connector_ids` 计入可更新字段，
只改连接器是合法诉求。

`PROD` 版本已冻结 —— SDK 依据快照里的 `VersionType` **本地**抛
`ValidationError`，不发请求；快照未带该字段时不拦，交由服务端裁决。

> **`DeprecateAgentVersion` 已下线** —— 服务端在云 API 规范整改中删除了该接口，
> 版本停用改为通过 `ModifyAgentVersion` 调整状态。

### 读取 manifest

```python
v = await agent.versions.get("ver-xxx")
manifest = v.manifest_dict()   # 等价于 json.loads(v.snapshot["Manifest"])
```

`Manifest` 协议层是 JSON 字符串 —— 这样 manifest 结构演进无需重新登记云 API。

---

## 7. 会话管理

### 7.1 跨 Agent

#### `client.sessions.get(session_id, opts=None)`

**出参**：`Session`，**可直接用于数据面**（出参含 `EndpointSet` 接入点数组）。

#### `client.sessions.list(opts=None)`

**入参**：`PageOpts`。服务端支持的 filter `name`：`SessionId` / `Status` / `AgentId` / `UserId`
**出参**：`Page[SessionBrief]`

`SessionBrief`：`SessionId` / `AgentId` / `AgentName` / `AgentVersion` / `Status` / `Creator` / `Source` / `CreatedTime`

`Source` 取值：`cloud` / `channel` / `scheduledTask` / `a2a`

### 7.2 本 Agent

#### `agent.sessions.create(opts=None)`

**入参** `CreateSessionOpts`：`version_id`（可选，不传则按 routing 分流）
**出参**：`Session`

服务端出参为窄响应（`SessionId` / `EndpointSet`），SDK 会用已知的 `AgentId` / `version_id` 补齐快照。

> ⚠️ **非幂等且产生真实费用** —— 每次调用都会拉起一个沙箱。网络超时后重试前，先用 `list()` 确认是否已创建成功。

#### `agent.sessions.list(opts=None)`

**出参**：`Page[SessionBrief]`，SDK 自动注入 `AgentId` filter。

### 7.3 Session 属性

| 属性 | 类型 | 说明 |
|------|------|------|
| `session_id` | `str` | |
| `agent_id` | `str` | |
| `snapshot` | `SessionInfo` | 不发请求 |
| `connection_state` | `str` | ACP 状态，未建连时 `"CLOSED"` |

### `session.info(opts=None)`

拉取最新元数据并**合并**进快照（合并而非覆盖，避免窄响应清空 `EndpointSet`）。

**出参**：`SessionInfo` —— `SessionId` / `SessionName` / `Status` / `AgentId` / `AgentName` / `VersionId` / `VersionName` / `Creator` / `Source` / `EndpointSet` / `CreatedTime` / `ModifiedTime`

> **`ChatEndpoint` 单字符串字段已被服务端移除**，改为 `EndpointSet` 数组
> （元素含 `EndpointType` = `PUBLIC` / `PRIVATE` 与 `Url`）。

### `session.messages(opts=None)`

查询对话消息（含 token 用量）。

**入参** `MessageListOpts`：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `offset` | `int \| None` | `0` | |
| `limit` | `int \| None` | `20` | **上限 100**（Tracing 域独有，比通用的 200 小），超出本地抛 `ValidationError` |
| `event_types` | `list[str]` | `[]` | 如 `["USER", "ASSISTANT"]` |

SDK 自动附上 `AgentId`（服务端列为必填）。

**出参**：`Page[MessageEvent]`

`MessageEvent` 按 `EventType` 收窄：

| 字段 | 类型 | 说明 |
|------|------|------|
| `Sequence` | `int` | 会话内序号 |
| `EventType` | `"USER" \| "ASSISTANT" \| "TOOL"` | |
| `OccurredAt` | `str` | RFC3339 |
| `Message` | `Message` | 仅 `USER` / `ASSISTANT` |
| `ToolCall` | `ToolCall` | 仅 `TOOL` |

`Message`：`Content`（已服务端脱敏，仍应按不可信文本渲染）/ `TokenUsage`（仅 `ASSISTANT`）

`ToolCall`：`ToolCallId` / `ToolName` / `Status`（`PENDING`/`IN_PROGRESS`/`SUCCEEDED`/`FAILED`）/ `Input` / `Output`（JSON 字符串）/ `EndedAt` / `DurationMs`

`TokenUsage`：`InputTokens` / `OutputTokens` / `TotalTokens` / `Scope`（`TURN` = 整轮口径，**不可归因到单个工具调用**）

```python
page = await session.messages(MessageListOpts(event_types=["TOOL"]))
for e in page.items:
    if e["EventType"] == "TOOL":
        print(e["ToolCall"]["ToolName"], e["ToolCall"]["Status"])
    else:
        print(e["Message"]["Content"])
```

### `session.migrate(version_id, opts=None)`

把会话迁移到指定版本，**原沙箱热更新配置** —— `session_id`、沙箱、已建立的 ACP 连接都不变，用户无感。典型场景是「改完 Agent 配置，让运行中的测试会话立即生效」，不必重建会话丢上下文。

**出参**：`SessionInfo`

服务端约束：

- 目标版本必须属于**同一 Agent**
- 目标版本不能已废弃
- 仅 `ACTIVE` / `IDLE` / `FAILED` 可迁移；`MIGRATING` 抛 `ConflictError`

> `FAILED` 也允许迁移 —— 配置写错导致启动失败时，改完可直接救回原会话。

---

## 8. 对话（数据面）

### 凭证与寻址（SDK 内部处理）

```
创建会话（云 API）→ {SessionId, EndpointSet: [{EndpointType, Url}]}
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

1. **Host 模式寻址** —— `agentId` 编码在接入点 `Url` 的域名子域里，路径固定为 `/v1/agents/acp`。客户端**不得自行拼接域名**
2. **`session_id` 走 `X-Agent-Session-Id` 头** —— token 是用户级的，claims 里没有 sessionId
3. **断线自动重连**（断点续传，不重放 prompt）

Token 由 SDK 缓存、到期前 5 分钟主动刷新、并发换票合并为一次请求。

### `session.connect(opts=None)`

**幂等** —— 已连接时直接返回。`prompt` 会自动确保连接就绪，一般无需手工调用；显式调用适合「先建连再订阅」。

**入参**：`RuntimeConnectOptions`（复用 ACP 层）

| 字段 | 默认 | 说明 |
|------|------|------|
| `headers` | — | 追加请求头 |
| `last_event_id` | — | 断线续传起点，SDK 自动维护 |
| `reconnect_backoff_ms` | `300` | 重连初始退避 |
| `reconnect_max_backoff_ms` | `30000` | 重连最大退避 |
| `reconnect_max_attempts` | `inf` | 最大重连次数 |
| `heartbeat_timeout_ms` | `45000` | 心跳超时 |

快照无可用接入点（`EndpointSet` 为空）时抛 `ValidationError`（不要手工拼 URL）。

### `session.prompt(input, opts=None)`

**入参**

| 参数 | 类型 | 说明 |
|------|------|------|
| `input` | `str \| list` | 传字符串时 SDK 包成 `[{"type": "text", "text": ...}]`；传 list 支持多模态，见[下节](#多模态输入) |
| `opts.on_chunk` | `Callable` | 流式增量回调 |
| `opts.cancel_event` | `asyncio.Event` | 置位时向服务端发取消 |

**出参**：`PromptResponse`（来自 `acp.schema`），字段 `stop_reason`。

> **回复文本不在返回值里** —— 协议把「流式内容」与「终局结果」分离，要拼接文本请用 `on_chunk` 或 `subscribe`。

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

### 多模态输入

`input` 传 block 列表即可在一轮对话里混合文本与图片。block 是 ACP 协议原生的判别联合，可以传 `dict`，也可以传 `acp.schema` 里的 Pydantic 模型：

| 子类 | 关键字段 |
|------|---------|
| `text` | `text: str` |
| `image` | `data: str`（base64，**不带 `data:` 前缀**）、`mime_type: str`、`uri: str \| None` |
| `audio` | `data: str`（base64）、`mime_type: str` |
| `resource_link` | `uri: str`、`name: str`、`mime_type` / `size` / `title` 可选 |
| `resource` | `uri: str`、`resource`（含内容本体） |

图片识别示例：

```python
res = await session.prompt(
    [
        {"type": "text", "text": "这张图片是什么颜色？请只回答颜色名。"},
        {"type": "image", "data": png_base64, "mime_type": "image/png"},
    ],
    PromptOpts(on_chunk=on_chunk),
)
```

传 Pydantic 模型等价（`acp.schema` 开了 `populate_by_name`，`mime_type` 与 `mimeType` 都接受）：

```python
from acp.schema import ImageContentBlock, TextContentBlock

res = await session.prompt([
    TextContentBlock(type="text", text="这张图片是什么颜色？"),
    ImageContentBlock(type="image", data=png_base64, mime_type="image/png"),
])
```

三个必须知道的约束：

**① 模型要挑真正会读图的。** `BuiltinModel["SupportsImages"]` 只是服务端的声明，不代表模型真的读得到图片。2026-09 在测试环境对同一张纯红图逐个实测：

| 模型 | `stop_reason` | 回复 |
|---|---|---|
| `glm-5v-turbo` | `end_turn` | 红色 |
| `kimi-k2.6` | `end_turn` | 红色 |
| `deepseek-v4-flash` | `end_turn` | 我没有看到您上传的图片 |
| `minimax-m3` | `end_turn` | 目前没有看到附带的图片 |

后两个模型 `SupportsImages` 同样是 `True`，但拿到 image block 后读不到图，且 `stop_reason` 仍是 `end_turn` —— **只看 `stop_reason` 判断不出图片是否生效**，必须校验回复内容。

**② 模型绑在版本上。** 只把 `model` 传给 `agents.create()` 不生效，沙箱仍用服务端默认模型。要用指定模型必须在 `versions.create(CreateVersionOpts(model=...))` 上传，再用该版本建会话。

**③ base64 必须是完整有效的图片。** 服务端把 `data` 原样透传给模型 provider，残缺图片（例如 chunk 长度声明越界、缺 `IEND`）会被 provider 以 `400 the request parameters were rejected by the model provider` 拒掉，表现为 `stop_reason == "refusal"`。这类失败看着像多模态链路不通，实际是素材坏了。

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
| `usage_update` | token 用量更新 |

### `session.cancel()`

取消进行中的对话。幂等，未建连时为空操作。

### `session.set_model(model_id)`

切换本会话模型。

> **实验性** —— 底层协议尚未稳定。

### `session.disconnect()`

断开连接，**不影响服务端会话本身**，可重新 `connect()`。

---

## 9. A2A Inbound

### `agent.a2a.get()`

**同步方法，不发请求** —— 从 Agent 快照读取。

**出参** `A2AConfig`：

| 字段 | 类型 | 说明 |
|------|------|------|
| `A2AEnabled` | `bool` | 配置里的**声明** |
| `A2APublicRef` | `str` | 对外 handle |
| `A2AEndpoint` | `str` | 对外 card 发现地址 |
| `A2AStatus` | `str` | `DRAFT` / `REGISTERED` / `DISABLED` / `NONE` / `UNKNOWN`（大写枚举） |

`A2AEnabled` 与 `A2AStatus` **不同源，必须分开看**：前者是你的声明，后者是注册中心里 card 的真实状态。card 注册由**发布 prod 版本**触发，所以「开关已开但未发布 prod」时 `A2AEnabled=True` 而 `A2AStatus="NONE"` —— **此时对外调不通**。

> 服务端已把四个 `A2A*` 字段收进 **`AgentInfo["A2AConfig"]`** 嵌套结构，
> 直读 `info["A2AEnabled"]` 会 `KeyError`；`agent.a2a.get()` 已内部适配。

> 技能清单不在此返回。读 skills 需 `agent.versions.get(id).manifest_dict()["a2a"]["skills"]`。

### `agent.a2a.update(opts)`

**入参** `UpdateA2AOpts`：

| 字段 | 类型 | 语义 |
|------|------|------|
| `enabled` | `bool \| None` | **`None` = 不修改** |
| `skills` | `list[A2ASkill] \| None` | **`None` = 不修改；`[]` = 清空** |

`A2ASkill(id, name, description=None, tags=None, examples=None, input_modes=None, output_modes=None)`

**出参**：`AgentInfo`

### `agent.a2a.enable(skills=None, opts=None)` / `agent.a2a.disable(opts=None)`

语法糖。`disable` 保留已宣告的技能声明。

---

## 10. A2A Outbound

### 10.1 租户级：`client.external_agents`

#### `register(opts)`

**入参** `RegisterExternalAgentOpts`：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | `str` | ✅ | 展示名 |
| `endpoint` | `str` | ✅ | http(s) 绝对 URL |
| `description` | `str \| None` | | |
| `skills` | `list[A2ASkill]` | | 只取 `id` / `name` / `description` |
| `credential` | `dict[str, str] \| None` | | 如 `{"Authorization": "Bearer xxx"}`，出参不回显 |

SDK 本地校验 `endpoint`：非法 URL、非 http(s)、或内网地址（`localhost`、`127.*`、`10.*`、`192.168.*`、`172.16-31.*`、`169.254.*`、`0.*`、`::1`、`fe80:`、`fc00:`、`.internal`、`.local`）抛 `ValidationError`。

**出参**：`RegisterResult(a2a_agent_id=...)`

> ⚠️ 非幂等：重复调用会注册出多个外部 Agent。
>
> ⚠️ 服务端当前会把请求体全量写入 Info 日志，`credential` 明文落盘。生产环境慎用长期有效凭证。

#### `unregister(a2a_agent_id, opts=None)`

> ⚠️ **会连带删除该 Agent 的所有绑定关系**。重复注销抛 `NotFoundError`。

#### `list_available(agent_id, opts=None)`

发现企业内可绑定的 A2A Agent。`agent_id` 用于排除自身并标记已绑定项。

**出参**：`Page[ExternalAgentInfo]`

### 10.2 Agent 级：`agent.external_agents`

| 方法 | 入参 | 出参 |
|------|------|------|
| `bind(a2a_agent_id, opts=None)` | `str`、`BindExternalAgentOpts \| None` | `BindResult(binding_id=..., status=...)` |
| `unbind(binding_id, opts=None)` | `str`、`UnbindExternalAgentOpts \| None` | `UnbindResult(status=...)` |
| `list(opts=None)` | `ListExternalAgentsOpts \| None` | `Page[ExternalAgentInfo]`（默认 `bound="BOUND"`） |
| `get(a2a_agent_id, opts=None)` | `str`、`RequestOpts \| None` | `ExternalAgentInfo` |

`BindExternalAgentOpts` / `UnbindExternalAgentOpts` / `ListExternalAgentsOpts` 的
公共字段 `version_id`：指定绑定落在父 Agent 的哪个版本，**缺省落在当前编辑版本
（default）**。绑定按 `(AgentId, VersionId)` 存储 —— 在 test 版本上绑定必须显式
传 `version_id`，缺省会落进 default，读起来像没绑上。注意指定**已发布**版本会直接
改变该版本的运行时行为（prod 本是发版时刻的冻结快照）。

`ListExternalAgentsOpts` 额外支持 `bound: Literal["BOUND", "UNBOUND", "ALL"]`
（默认 `BOUND`）：`ALL` 不下发 filter，走服务端缺省返回合并全集（含通配行）。

`ExternalAgentInfo`：`A2AAgentId` / `BindingId`（仅已绑定）/ `Name` / `Description` / `IconUrl` / `Endpoint` / `A2AVersion` / `A2ASkillSet` / `Bound`

> 技能集合字段是 **`A2ASkillSet`**、标识字段是 **`A2ASkillId`**，不再是 `Skills` / `Id`。
> 另：`DescribeAvailableExternalAgentList` 已合并进 `DescribeExternalAgentList`，
> 由 `Filters[Bound]`（`BOUND` / `UNBOUND` / 缺省=全部）区分视图。

凭证不回显。`unbind` 用 `bind` 返回的 `binding_id`。

> ⚠️ 重复 `bind` 的行为服务端未定义。

---

## 11. 沙箱模板（client.sandbox_templates）

沙箱模板是**租户级**基础设施，对应 AGS 侧的 SandboxTool（计费资源），决定 Agent 版本
建箱时的网络形态（公网 / 接入客户 VPC）。**CRD，无 Update、无单查。**

```python
# 创建（异步：返回 CREATING，不等待就绪）
tpl = await client.sandbox_templates.create(CreateSandboxTemplateOpts(
    display_name='生产 VPC 沙箱',
    network_mode='VPC',
    vpc_id='vpc-xxx',
    subnet_ids=['subnet-xxx'],
    security_group_ids=['sg-xxx'],
))

# 之后建版本时引用（此时模板通常已 ACTIVE）
await agent.versions.create(CreateVersionOpts(
    version_type='test',
    sandbox_template_id=tpl['TemplateId'],
))

# 删除
result = await client.sandbox_templates.delete(tpl['TemplateId'])
print(result.referenced_version_count)
```

### 三个服务端行为决定 SDK 形态

1. **创建是异步两阶段**。`create()` 只保证「AGS 已受理」，返回 `CREATING`，**不等待就绪**。
   服务端后台轮询收敛为 `ACTIVE`/`FAILED`（约 5s）。只有 `ACTIVE` 模板才能被版本引用。
2. **无 Update**。AGS 不支持修改，模板不可变 —— 改配置需新建模板。
3. **无单查**。只有 `DescribeSandboxTemplateList`，列表项即完整详情。不提供 `get()`。

### `client.sandbox_templates.create(opts)`

**入参** `CreateSandboxTemplateOpts`（dataclass，亦继承 `RequestOpts`）：

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `display_name` | `str` | ✅ | 规格名称，≤128 **字节**（UTF-8，约 42 个中文），可重复 |
| `description` | `str` | | ≤512 **字节**（UTF-8，约 170 个中文） |
| `ags_region` | `str` | | 缺省取 client region；AGS 是地域级资源，不可迁移 |
| `network_mode` | `'PUBLIC' \| 'VPC'` | | 默认 `PUBLIC` |
| `vpc_id` | `str` | VPC 必填 | 客户 VPC |
| `subnet_ids` | `list[str]` | VPC 必填 | **最多 1 个**（先去空白、去重再计数） |
| `security_group_ids` | `list[str]` | VPC 必填 | **最多 3 个**（先去空白、去重再计数） |

**出参**：`CreateSandboxTemplateResult` —— **窄出参**，只有五个字段：

| 字段 | 说明 |
|------|------|
| `TemplateId` | 新建模板的业务 ID（`tpl-xxxxxxxxxxxx`） |
| `Status` | 受理结果：`CREATING` 已受理待就绪 / `FAILED` 受理失败。**不会是 `ACTIVE`** |
| `ErrorMessage` | 失败原因（`Status=FAILED` 时有值） |
| `AGSStatus` | AGS 原始状态，排障用 |
| `AGSStatusReason` | AGS 状态原因原文。比归纳后的 `ErrorMessage` 更有诊断价值（如某地域 AGS 后端不可用会返回 `ResourceUnavailable.Provider`），展示失败原因时优先取它 |

不含 `DisplayName` / `NetworkMode` / 时间戳等 —— 创建接口只回「受理结果」。
需要完整模板信息请用 `list()`。

> ⚠️ AGS 受理失败时**不抛异常**，返回 `Status='FAILED'` 的记录（服务端有意设计）。

**本地校验**（不发请求，抛 `ValidationError`）：`display_name` 必填且 ≤128 **字节**
（UTF-8，服务端 Go `len()` 数字节）；VPC 模式三样必填；`subnet_ids` /
`security_group_ids` 先去空白、去重再计数（与服务端 `dedupNonEmpty` 同口径），
超过 1 / 3 拒绝；**PUBLIC 模式传 VPC 参数显式拒绝**（服务端会静默丢弃，易造成误解）。

### `client.sandbox_templates.list(opts=None, *, network_mode=None, status=None)`

**唯一查询入口**（无单查）。建版本选模板时传 `status='ACTIVE'` 过滤 ——
`CREATING` 尚无 AGSToolId、`FAILED` 无法建箱、`DELETING` 正在回收，三者都不能
被版本引用。
**出参** `Page[SandboxTemplate]`。

> VPC 模板还需 `RouteStatus == 'ACTIVE'` 且 `RouteEffective is True` 才真正
> 可绑定，仅看 `Status` 不够。

### `client.sandbox_templates.delete(template_id, opts=None)`

同步回收，失败可安全重试。**允许删除仍被引用的模板**；返回
`DeleteSandboxTemplateResult.referenced_version_count` 提示仍在引用的版本数。
仍有运行中实例时抛 `ConflictError`（`FailedOperation.SandboxTemplateInUse`）。

### 在 Agent/Version 中引用模板

模板只能在**版本级**绑定，3 处 opts 支持 `sandbox_template_id`：
`versions.create` / `versions.create_from_source`（覆盖源版本）/
`version.update`（仅 `DEFAULT`/`TEST`）。

> `agents.create` **不支持** —— 服务端虽接收 `SandboxTemplateId`，但建号链路
> 不消费它，`default` 版本的模板恒为空。

---

## 12. ManifestBuilder

Manifest 在协议层是 JSON 字符串，本 builder 提供类型化构建与本地校验。

```python
manifest = (
    ManifestBuilder()
    .system_prompt("你是日志分析专家")
    .skills(["sk-log-parse"])
    .mcp_server({"name": "fs", "command": "npx", "args": ["-y", "@mcp/fs"]})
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
| `mcp_server(server)` | `ManifestMcpServer` | `self` | 累加 |
| `secret(key, value)` | `str, str` | `self` | 值支持 `${source.api_key}` 占位符 |
| `env_var(key, value)` | `str, str` | `self` | |
| `a2a_skills(skills)` | `list[ManifestA2ASkill]` | `self` | 覆盖式。只写技能清单，**开关走 `agent.a2a.enable()`** |
| `set(key, value)` | `str, Any` | `self` | 任意自定义字段 |
| `to_dict()` | — | `dict` | 未序列化 |
| `build()` | — | `str` | JSON 字符串 |

`ManifestMcpServer`：`name` / `command` / `args` / `env` / `url`。`command` 与 `url` **二选一**，都不传抛 `ValidationError`。

**校验**：`to_dict()` / `build()` 要求至少有 `system_prompt` 或一个 skill。

产出结构用 snake_case（`system_prompt` / `mcp_servers`），`version` 为 `MANIFEST_VERSION`（`"2.0"`）。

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
| `TimeoutError` | — | — | SDK 内部超时 |
| `ValidationError` | — | — | 本地校验失败，**未发请求** |

`retryable` 为 `True` 的仅 `rate_limit` / `server_error` / `service_unavailable`。**它只是提示，SDK 不会自动重试。**

### `NetworkError` 要特别对待

它意味着**无法判断服务端是否已执行**。重试非幂等操作（创建 Agent / 版本 / 会话、注册外部 Agent）前，应先调对应查询接口确认状态。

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
    print(e.capi_code, e.request_id)
```

`ValidationError` 在**发请求之前**抛出，说明参数写错了，重试无意义。

### 日志脱敏

```python
import logging
from managed_agent_sdk import ClientOpts, ManagedAgentClient

client = ManagedAgentClient(ClientOpts(
    logger=logging.getLogger("ma"),
    log_level="debug",
))
```

会打印请求参数与耗时。这些字段被**递归遮蔽**为 `***`（大小写不敏感，递归 4 层）：

`secretId`、`secretKey`、`token`、`password`、`apiKey`、`secret`、`credential`、`authorization`、`chatToken`、`accessToken`、`manifest`

---

## 14. 类型索引

### 出参类型（`TypedDict`，PascalCase）

| 类型 | 字段 |
|------|------|
| `AgentInfo` | `AgentId` `AgentName` `Description` `AvatarUrl` `IsDebug` `RoutingSet` `ActiveSessionCount` `CreatedTime` `ModifiedTime` `A2AConfig`（含 `A2AEnabled` `A2APublicRef` `A2AEndpoint` `A2AStatus`） |
| `AgentListItem` | `AgentInfo` 的子集，见 §5 |
| `VersionInfo` | `VersionId` `AgentId` `VersionName` `VersionType` `Status` `Description` `Model` `Manifest` `CreatedTime` `ModifiedTime` |
| `VersionBrief` | 见 §6 |
| `SessionInfo` / `SessionBrief` | 见 §7 |
| `MessageEvent` / `Message` / `ToolCall` / `TokenUsage` | 见 §7.3 |
| `ExternalAgentInfo` / `A2ASkillItem` | 见 §10.2 |
| `A2AConfig` | 见 §9 |
| `BuiltinModel` | 见 §4.0 |
| `SandboxTemplate` | 见 §11 |
| `CreateSandboxTemplateResult` | 窄出参，仅 `TemplateId` `Status` `ErrorMessage` `AGSStatus` `AGSStatusReason`，见 §11 |
| `RoutingItem` | `VersionId`（str）`Weight`（float） |

两个易错点：

- `ActiveSessionCount` 缺省表示**服务端未统计，不等于 0**
- `RoutingSet` 空路由时是 `[]` 而非缺省 —— 「未配置路由」与「字段缺失」语义不同

### 枚举

| 类型 | 取值 |
|------|------|
| `VersionType`（出参） | `"DEFAULT"` / `"TEST"` / `"PROD"`（大写枚举，CAPI 规范 1.2.2） |
| `CreatableVersionType`（入参） | `"test"` / `"prod"`（小写，SDK 转 `IsTest`） |
| `VersionStatus` | `"DRAFT"` / `"ENABLED"` / `"DISABLED"`（大写枚举，CAPI 规范 1.2.2） |
| `SessionStatus` | `"CREATING"` / `"ACTIVE"` / `"IDLE"` / `"MIGRATING"` / `"FAILED"` / `"ARCHIVED"` |
| `SessionSource` | `"cloud"` / `"channel"` / `"scheduledTask"` / `"a2a"` |
| `A2AStatus` | `"DRAFT"` / `"REGISTERED"` / `"DISABLED"` / `"NONE"` / `"UNKNOWN"` |
| `MessageEventType` | `"USER"` / `"ASSISTANT"` / `"TOOL"` |
| `ToolCallStatus` | `"PENDING"` / `"IN_PROGRESS"` / `"SUCCEEDED"` / `"FAILED"` |
| `CapiErrorType` | 8 值，见 §13 |
| `SandboxTemplateStatus` | `"CREATING"` / `"ACTIVE"` / `"FAILED"` / `"DELETING"` |
| `SandboxTemplateRouteStatus` | `"NOT_APPLICABLE"` / `"WAITING"` / `"PENDING"` / `"ACTIVE"` / `"DETACHING"` / `"FAILED"` / `"CLEANED"` |
| `SandboxNetworkMode` | `"PUBLIC"` / `"VPC"` |
| `AgentSortBy` | `"created_at"` / `"updated_at"`（**小写**，直传存储层列白名单） |
| `SessionSortBy` | `"CREATED_AT"` / `"UPDATED_AT"` / `"LAST_ACTIVE_AT"`（**大写**，CAPI 枚举） |
| `SortDirection` | `"ASC"` / `"DESC"` |

### 入参类型（`dataclass`，snake_case）

`CreateAgentOpts`、`UpdateAgentOpts`、`CreateSessionOpts`、`UpdateA2AOpts`、`CreateVersionOpts`、`CreateVersionFromSourceOpts`、`UpdateVersionOpts`、`RegisterExternalAgentOpts`、`CreateSandboxTemplateOpts`、`MessageListOpts`、`PromptOpts`、`A2ASkill`、`ManifestMcpServer`、`ManifestA2ASkill`

### 配置类型

`ClientOpts`、`RequestOpts`、`PageOpts`、`AgentListOpts`、`SessionListOpts`、
`Page`、`Credentials`、`Filter`、`Logger`、`LogLevel`、`Language`

### 常量

| 常量 | 值 |
|------|-----|
| `DEFAULT_ENDPOINT` | `"workbuddyenterprise.ap-beijing.tencentcloudapi.com"` |
| `DEFAULT_API_VERSION` | `"2026-07-09"` |
| `DEFAULT_REGION` | `"ap-beijing"` |
| `DEFAULT_TIMEOUT_MS` | `30000` |
| `MAX_PAGE_LIMIT` | `200` |
| `MODEL_LIST_MAX_PAGE_LIMIT` | `100` |
| `MAX_MESSAGE_LIMIT` | `100` |
| `MANIFEST_VERSION` | `"2.0"` |
