# managed-agent-sdk（Python）

Managed Agent SDK 的 Python 实现。控制面支持腾讯云 API（TC3 签名）与 WorkBuddy OpenAPI（API key 鉴权）两种后端，数据面使用 ACP 协议；SDK 自动获取并缓存数据面凭证。

Node 版见 [Node.js SDK](../node/README.md)，两侧 API 语义一致。

## 安装

```bash
pip install managed-agent-sdk
```

要求 Python 3.10 ~ 3.14。

想先看能跑的完整代码：[**入门示例**](../example/README.md)（`example/python/main.py`）。

## 凭证

### 腾讯云 API

默认使用腾讯云 API。从环境变量读取凭证，或通过 `ClientOpts.credentials` 显式传入：

```bash
export TENCENTCLOUD_SECRET_ID=你的SecretId
export TENCENTCLOUD_SECRET_KEY=你的SecretKey
```

### WorkBuddy OpenAPI

设置开放平台应用凭证（API key 与企业 ID）：

```bash
export WORKBUDDY_ENTERPRISE_ID=你的企业ID
export WORKBUDDY_API_KEY=你的APIKey
```

通过 `ClientOpts(openapi=OpenApiOpts())` 选择 OpenAPI；省略的字段从上述环境变量读取：

```python
import asyncio

from managed_agent_sdk import ClientOpts, ManagedAgentClient, OpenApiOpts


async def main() -> None:
    async with ManagedAgentClient(ClientOpts(openapi=OpenApiOpts())) as client:
        models = await client.models.list()
        print(models.items)


asyncio.run(main())
```

服务地址固定在 SDK 内，不支持配置。API key 支持两种：`ck_` 前缀的开放平台 key
（`X-Api-Key` 头）与 `pt_` 前缀的幻影令牌（`Authorization: Bearer` 头），
SDK 按前缀自动选择鉴权方式，也可用 `auth_scheme` 显式指定；`enterprise_id` 与
`api_key` 可显式传入，省略时读上述环境变量，缺任何一项都在构造客户端时抛错。

OpenAPI 使用相同的 Agent、Version、Session 和目录方法，出参保持 PascalCase。
传入 `openapi` 后，`credentials`、`region`、`endpoint`、`api_version`、`language` 不参与控制面请求；同时传入 `proxy` 会抛出 `ValidationError`。`transport` 可配置 OpenAPI 与 ACP 的 HTTP 传输层。

## 快速开始

```python
import asyncio

from managed_agent_sdk import (
    CreateAgentOpts,
    CreateSessionOpts,
    CreateVersionOpts,
    ManagedAgentClient,
    ManifestBuilder,
)


async def main() -> None:
    async with ManagedAgentClient() as client:
        # 1. 创建 Agent
        agent = await client.agents.create(
            CreateAgentOpts(
                agent_name="日志分析助手",
                model="deepseek-v3",
                manifest=ManifestBuilder().system_prompt("你是日志分析专家").build(),
            )
        )

        # 2. 创建版本（manifest 服务端必填）
        version = await agent.versions.create(
            CreateVersionOpts(
                manifest=ManifestBuilder().system_prompt("你是日志分析专家").build(),
            )
        )

        # 3. 创建会话（拉起真实沙箱，不会自动回收 —— 尽量复用）
        session = await agent.sessions.create(
            CreateSessionOpts(version_id=version.version_id)
        )

        # 4. 对话
        res = await session.prompt("分析这份日志")
        print(res.stop_reason)

        await session.disconnect()


asyncio.run(main())
```

## 流式输出

`prompt()` 的返回值只携带 `stop_reason`，回复文本从 `on_chunk` 取：

```python
text = ""


def on_chunk(n):
    global text
    if n.update.sessionUpdate == "agent_message_chunk" and n.update.content.type == "text":
        text += n.update.content.text


res = await session.prompt("你好", PromptOpts(on_chunk=on_chunk))
print(text)
```

流式内容与终局结果分两条通道，这是 ACP 的协议设计。

模型调用 `AskUserQuestion` 工具向用户提问时，SDK 把提问交给 `PromptOpts(on_question=...)`，用它返回的回答（提交或跳过）回复 Agent；不传时 SDK 回复跳过。详见 [API 参考 · 向用户提问](./api.md#向用户提问)。

## 核心对象

| 对象 | 职责 |
| --- | --- |
| `ManagedAgentClient` | 入口，持有 `agents` / `sessions` / `models` / `connectors` / `skills` / `experts` |
| `Agent` | 单个 Agent，持有 `versions` / `sessions` / `a2a` / `external_agents`；`info()` 读取最新数据 |
| `Version` | 版本；`info()` 读取最新数据 |
| `Session` | 会话，控制面查询 + ACP 数据面对话；`info()` 读取最新数据 |
| `ManifestBuilder` | 流式构造 Agent 配置清单 |

## 目录资源（连接器 / 技能 / 专家）

三类资源的**配置入口不统一**，这是最容易配错的地方：

| 资源 | 查询 | 配置入口 | 最终落点 |
| --- | --- | --- | --- |
| 连接器（MCP） | `client.connectors.list()` | `connector_ids`（Action 入参） | 服务端物化成 manifest 的 `mcp_servers` |
| 技能 | `client.skills.list()` | `ManifestBuilder.skills()` | manifest 的 `skills` |
| 专家 | `client.experts.list()` | `ManifestBuilder.experts()` | manifest 的 `experts` |

技能与专家进 manifest，连接器**不进** —— 只把 ID 交给服务端，由它查网关地址后物化。

```python
# 1. 查
skills = await client.skills.list("BUILTIN", ListSkillsOpts(limit=50))
experts = await client.experts.list("BUILTIN")
connectors = await client.connectors.list_active()

# 2. 配（三者可同时传，服务端各步操作的 manifest 字段互不相交）
agent = await client.agents.create(
    CreateAgentOpts(
        agent_name="运维助手",
        manifest=(
            ManifestBuilder()
            .system_prompt("你是运维专家")
            .skills([{"type": "builtin", "id": s["SkillId"]} for s in skills.items])
            .experts([{"type": "builtin", "id": e["ExpertId"]} for e in experts.items])
            .build()
        ),
        connector_ids=[c["ConnectorId"] for c in connectors.items],  # 独立入参
    )
)
```

`source` 入参是**数据通路判别而非筛选条件**，必填。注意专家侧只认
`BUILTIN` / `CUSTOM`，**没有 `AUTHORIZED`**（与技能不同），传了会被服务端拒。

**改绑定直接传最终集合**，服务端按它做全量覆盖：

```python
mft = json.loads((await version.info()).get("Manifest") or "{}")
mft["system_prompt"] = "改点东西"
await version.update(
    UpdateVersionOpts(manifest=mft, connector_ids=["conn-1"])
)   # 其余连接器自动解绑
await version.update(UpdateVersionOpts(connector_ids=[]))   # 解绑全部
```

回传 manifest 时不需要为连接器做任何处理 —— 服务端只收敛网关形态的连接器条目，
自己声明的直连 MCP 与 A2A 出站条目 `a2a-agents` 原样保留。

⚠️ 服务端**不校验** skill / expert ID 的存在性。填了不存在的 ID 依然创建成功，
但该能力运行期静默缺失，只能在对话时发现 —— ID 建议直接取自 `list()` 的返回。

## 版本

创建 Agent 时服务端自动生成一个初始版本，之后可以用 `versions.create()` /
`versions.create_from_source()` 追加。

创建版本不等于对外生效，需再调 `agent.update_routing()` 切流。

## 实例与数据

`client.agents.get()` / `agent.versions.get()` / `client.sessions.get()` 返回实例，用来执行操作；
实例不缓存数据。读取最新数据用 `info()`，每次调用都请求接口：

```python
agent = await client.agents.get(agent_id)        # Agent 实例
info = await agent.info()                         # AgentInfo，最新数据

version = await agent.versions.get(version_id)   # Version 实例
detail = await version.info()                     # VersionInfo，含 Manifest
```

写操作（`update` / `update_routing` / `a2a.update` / `migrate`）返回服务端出参。

## 两条约定

**入参 snake_case，出参 PascalCase。** 出参原样透传云 API 字段名，便于对照官方文档排查：

```python
info["AgentId"]            # 出参保持云 API 形态
detail.get("Manifest")     # 可选字段用 get()，出参是 TypedDict
```

**控制面重试。** 控制面失败直接抛出异常，不做自动重试。`Create*` 类接口非幂等且服务端不提供 `ClientToken`，重试 `sessions.create()` 会重复拉起沙箱并产生真实费用。异常上的 `retryable` 字段仅作信息提示。

唯一例外是 ACP 断线重连（`Last-Event-ID` 断点续传，不重放 prompt），那是连接层状态恢复。

## 错误处理

```python
from managed_agent_sdk import CapiError, ConflictError, NotFoundError, UpdateVersionOpts

try:
    await version.update(UpdateVersionOpts(model="deepseek-v3"))
except ConflictError as e:
    print(e.capi_code, e.request_id)
except NotFoundError as e:
    print(e.capi_code, e.request_id)
except CapiError as e:
    print(e.type, e.retryable)
```

排障请带上 `request_id`，它对定位服务端问题很关键。

## 注意事项

以下是使用中容易踩的行为细节，SDK 对这些不做兜底，按下面的方式处理：

### A2A skills 要从 Manifest 读

`agent.info()` 返回的 `A2AConfig` **不含 skills**，读技能清单需要读取版本的 Manifest：

```python
v = await agent.versions.get(default_version_id)
manifest = json.loads((await v.info()).get("Manifest") or "{}")
skills = manifest.get("a2a", {}).get("skills")
```

### 外部 A2A 凭证无法轮换

外部 Agent 的凭证暂不支持修改，只能「注销 + 重注册」，而**注销会连带删除所有绑定关系**。生产环境请谨慎。

### `ActiveSessionCount` 缺省不等于 0

`ActiveSessionCount` 字段缺省表示「未统计」，与「统计为 0」不同——字段缺省时应回退占位展示，不能当 0。

## 完整 API 参考

每个接口的入参、出参字段与协议细节见 [API 参考](./api.md)。
