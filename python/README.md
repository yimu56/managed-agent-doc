# managed-agent-sdk（Python）

Managed Agent SDK 的 Python 实现。控制面走腾讯云 API，数据面走 ACP 协议，两段凭证由 SDK 内部缝合。

Node 版见 [Node.js SDK](../node/README.md)，两侧 API 语义一致。

## 安装

```bash
pip install managed-agent-sdk
```

要求 Python 3.10 ~ 3.14。

## 凭证

从环境变量读取，或在构造时显式传入：

```bash
export TENCENTCLOUD_SECRET_ID=你的SecretId
export TENCENTCLOUD_SECRET_KEY=你的SecretKey
```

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

        # 2. 创建测试版本
        version = await agent.versions.create(CreateVersionOpts(version_type="test"))

        # 3. 创建会话（会拉起沙箱，产生真实费用）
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

## 核心对象

| 对象 | 职责 |
| --- | --- |
| `ManagedAgentClient` | 入口，持有 `agents` / `sessions` / `sandbox_templates` / `external_agents` |
| `Agent` | 单个 Agent，持有 `versions` / `sessions` / `a2a` / `external_agents` |
| `Version` | 版本（不可变配置快照），三态 `default` / `test` / `prod` |
| `Session` | 会话，控制面元信息 + ACP 数据面对话 |
| `ManifestBuilder` | 流式构造 Agent 配置清单 |

## 版本三态

| 类型 | 产生方式 | 可编辑 |
| --- | --- | --- |
| `default` | `agents.create()` 时自动创建，唯一 | 是 |
| `test` | `versions.create(version_type="test")` | 是 |
| `prod` | `versions.create(version_type="prod")` | 否（冻结） |

创建 prod 版本不等于对外生效，需再调 `agent.update_routing()` 切流。

## 两条约定

**入参 snake_case，出参 PascalCase。** 出参原样透传云 API 字段名，便于对照官方文档排查：

```python
agent.snapshot.AgentId      # 出参保持云 API 形态
```

**不做控制面自动重试。** `Create*` 类接口非幂等且服务端不提供 `ClientToken`，重试 `sessions.create()` 会重复拉起沙箱并产生真实费用。异常上的 `retryable` 字段仅作信息提示。

唯一例外是 ACP 断线重连（`Last-Event-ID` 断点续传，不重放 prompt），那是连接层状态恢复。

## 错误处理

```python
from managed_agent_sdk import CapiError, ConflictError, NotFoundError

try:
    await agent.versions.create(CreateVersionOpts(version_type="prod"))
except ConflictError as e:
    print(e.capi_code, e.request_id)
except CapiError as e:
    print(e.type, e.retryable)
```

排障请带上 `request_id`，它对定位服务端问题很关键。

## 已知问题

以下是**服务端契约缺陷**，SDK 按设计原则不做兜底（客户端各自兜底会漏，且让同一份数据在多处呈现不同形状）。已登记待服务端修复，与 Node 版同源。

### 沙箱模板的时间零值不是 `None`

Agent / Version / Session 域的时间字段无值即缺省，判空用 `if not t` 即可。**沙箱模板域例外** —— 它的 `CreatedTime` / `ModifiedTime` 由 Go `time.Time` 序列化且不带 `omitempty`，而 Go 的 `omitempty` 对 struct 不生效，零值会输出成看似合法的 `"0001-01-01T00:00:00Z"`：

```python
# ⚠️ 这两种写法都拦不住
t = tpl.get("CreatedTime") or ""   # "0001-01-01T00:00:00Z" 非空
if not tpl.get("CreatedTime"):     # 非空字符串，判断为 False
    ...

# ✅ 检查前缀
created = tpl.get("CreatedTime")
valid = created if created and not created.startswith("0001-01-01") else None
```

### A2A skills 读不回来

`agent.a2a.get()` **不返回 skills** —— 服务端 `AgentInfo` 出参受白名单限制，且缺独立的读接口。当前只能绕道：

```python
v = await agent.versions.get(default_version_id)
skills = v.manifest_dict().get("a2a", {}).get("skills")
```

### 外部 A2A 凭证无法轮换

服务端缺 `ModifyExternalAgentCredential`，只能「注销 + 重注册」，而**注销会连带删除所有绑定关系**。生产环境请谨慎。

### `ActiveSessionCount` 缺省不等于 0

服务端带 `omitempty` 且用指针区分「未统计」与「统计为 0」，且只有 `DescribeAgent` 读路径填充。字段缺省时应回退占位展示，不能当 0。

## 完整 API 参考

每个接口的入参、出参字段与协议细节见 [API 参考](./api.md)。
