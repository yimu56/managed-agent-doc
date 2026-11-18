#!/usr/bin/env python3
"""腾讯云托管 Agent SDK —— 入门示例（Python）.

一条完整链路，覆盖约 20 个 API：

    ① 探索平台资源（只读，零成本）
    ② 创建 Agent
    ③ 版本管理
    ④ 建会话并对话  ← 唯一会计费的一步（沙箱计费仅云 API 链路）
    ⑤ 运维类接口
    ⑥ 清理

运行（两种后端二选一）::

    # 腾讯云 API
    export TENCENTCLOUD_SECRET_ID=AKID...
    export TENCENTCLOUD_SECRET_KEY=...
    # WorkBuddy OpenAPI（设置了 WORKBUDDY_API_KEY 时使用）
    export WORKBUDDY_ENTERPRISE_ID=...
    export WORKBUDDY_API_KEY=ck_...

    pip install -r requirements.txt && python main.py

⚠️ 第 ④ 步拉起真实沙箱并消耗 token。结尾的 ``agent.delete()`` 会一并删除
   版本与会话，但中途 Ctrl-C 会留下计费资源（云 API 链路）—— 那时要手动删掉打印出的
   AgentId。会话本身没有单独的销毁接口，只能靠删除 Agent 回收。
"""

import asyncio
import json
import os
import sys
import time
from typing import Any

from managed_agent_sdk import (
    Agent,
    ClientOpts,
    CreateAgentOpts,
    CreateVersionFromSourceOpts,
    CreateVersionOpts,
    ListSkillsOpts,
    ManagedAgentClient,
    ManifestBuilder,
    MessageListOpts,
    OpenApiOpts,
    PageOpts,
    PromptOpts,
    UpdateAgentOpts,
)

# "auto" 让平台自动选模型。要指定具体模型就填第 ① 步列出的 ModelId。
# 控制面不校验这个值，填错要到第 ④ 步 prompt 时才会暴露。
MODEL = "auto"

# ════════════════════════════════════════════════════════════
# ① 探索平台资源 —— 全部只读，不产生任何费用
# ════════════════════════════════════════════════════════════


async def explore_catalog(client: ManagedAgentClient) -> None:
    """这几个列表接口是排查「模型/技能不可用」类问题的第一站.

    报错说模型没开通时，先来这里看企业下实际有什么。
    """
    print("【1/6】探索平台资源")

    # 内置模型：只有 Status == "ENABLED" 的能用
    models = await client.models.list(PageOpts(limit=100))
    enabled = [m for m in models.items if m.get("Status") == "ENABLED"]
    print(f"  可用模型 {len(enabled)}/{models.total_count} 个")
    for m in enabled[:3]:
        caps = "、".join(
            c
            for c in (
                "工具调用" if m.get("SupportsToolCall") else "",
                "图片输入" if m.get("SupportsImages") else "",
            )
            if c
        )
        print(f"    · {m.get('ModelId')}（{m.get('Vendor')}）{caps or '纯文本'}")

    # 技能与专家：source 必填。"BUILTIN" 是平台内置，另有 "CUSTOM" / "AUTHORIZED"
    # （专家不接受 "AUTHORIZED"）
    skills = await client.skills.list("BUILTIN", ListSkillsOpts(limit=5))
    print(f"  内置技能 {skills.total_count} 个")

    experts = await client.experts.list("BUILTIN", PageOpts(limit=5))
    print(f"  内置专家 {experts.total_count} 个")

    # 连接器（MCP）：list_active 只返回状态可用的，list 返回全部
    connectors = await client.connectors.list_active(PageOpts(limit=5))
    print(f"  可用连接器 {connectors.total_count} 个")

    # 已有 Agent。分页用 offset/limit，limit 上限 100（MAX_PAGE_LIMIT）
    agents = await client.agents.list(PageOpts(limit=5))
    print(f"  已有 Agent {agents.total_count} 个")


# ════════════════════════════════════════════════════════════
# ② 创建 Agent
# ════════════════════════════════════════════════════════════


async def create_agent(client: ManagedAgentClient) -> Agent:
    """manifest 描述 Agent 的能力：提示词、技能、专家、密钥、环境变量.

    创建时服务端会自动附带一个 ``default`` 版本，承载这份 manifest 与 model。

    注意 ``agents.create()`` **同名不去重**，重复跑会建出多个 Agent，
    所以这里名字带了时间戳。
    """
    print("\n【2/6】创建 Agent")

    manifest = (
        ManifestBuilder()
        .system_prompt("你是一个简洁的助手，回答不超过两句话。")
        .env_var("DEMO_ENV", "hello")  # 沙箱内可见的环境变量
        .set("createdBy", "sdk-example")  # 自定义元数据；key 不能叫 version
        .build()
    )

    agent = await client.agents.create(
        CreateAgentOpts(
            agent_name=f"示例-{int(time.time()) % 100000}",  # 2~20 字符
            model=MODEL,  # 写到 default 版本；不传时 default 版本没有模型，对话会被拒绝
            manifest=manifest,
            description="SDK 入门示例创建，可安全删除",
        )
    )

    # agent 是实例，只带 agent_id；读取数据用 info()，每次都请求接口拿最新值
    info = await agent.info()
    print(f"  AgentId={agent.agent_id}")
    print(f"  名称={info.get('AgentName')}")
    return agent


# ════════════════════════════════════════════════════════════
# ③ 版本管理
# ════════════════════════════════════════════════════════════


async def inspect_versions(agent: Agent) -> None:
    """版本是 manifest + model 的快照.

    ``default`` 版本随 Agent 自动生成；额外建的版本是 TEST 类型，要靠
    ``agent.update_routing()`` 才会接到流量（本示例不改流量，那会影响线上）。
    """
    print("\n【3/6】版本管理")

    versions = await agent.versions.list(PageOpts(limit=10))
    print(f"  共 {versions.total_count} 个版本")
    for v in versions.items:
        print(f"    · {v.get('VersionName')}（{v.get('VersionType')}）{v.get('Status')}")

    # 建新版本：manifest 必填；model 不继承 default 版本，要用它对话就必须传
    tested = await agent.versions.create(
        CreateVersionOpts(
            model=MODEL,
            manifest=ManifestBuilder().system_prompt("你是一个只用一个词回答的助手。").build(),
            description="示例：更严格的提示词",
        )
    )
    print(f"  新建 {tested.version_id}")

    # 从已有版本派生：没传的字段沿用源版本
    derived = await agent.versions.create_from_source(
        CreateVersionFromSourceOpts(
            source_version_id=tested.version_id,
            description="示例：从上一个版本派生",
        )
    )
    print(f"  派生 {derived.version_id}")

    # 单个版本详情：get() 拿实例，info() 读数据；Manifest 是 JSON 字符串
    detail = await (await agent.versions.get(tested.version_id)).info()
    print(f"  回读 {detail.get('VersionName')} 状态={detail.get('Status')}")
    manifest = json.loads(detail.get("Manifest") or "{}")
    print(f"  提示词={manifest.get('system_prompt')!r}")

    # 当前分流配置在 Agent 详情里
    print(f"  当前分流 {(await agent.info()).get('RoutingSet')}")


# ════════════════════════════════════════════════════════════
# ④ 建会话并对话 —— 这一步真实计费（沙箱计费仅云 API 链路）
# ════════════════════════════════════════════════════════════


async def run_conversation(agent: Agent) -> None:
    """会话即沙箱.

    服务端没有单独的会话销毁接口，删除 Agent 时会话一并删除，
    所以这里只建一个会话并全程复用。
    """
    print("\n【4/6】对话（拉起沙箱 + 消耗 token）")

    # 不传 version_id 时按 routing 分流，落到 default 版本
    session = await agent.sessions.create()
    print(f"  SessionId={session.session_id}")

    try:
        # prompt 会自动建连，这里显式调只为单独观察连接状态
        await session.connect()
        print(f"  连接状态={session.connection_state}")

        # subscribe 与 on_chunk 并存：前者适合长期消费，后者只覆盖单轮
        notifications = 0

        def count(_n: Any) -> None:
            nonlocal notifications
            notifications += 1

        unsubscribe = session.subscribe(count)

        # 回复文本只在 on_chunk 里，**不在返回值里**
        reply: list[str] = []

        def on_chunk(n: Any) -> None:
            update = getattr(n, "update", None)
            if getattr(update, "session_update", None) != "agent_message_chunk":
                return
            content = getattr(update, "content", None)
            if getattr(content, "type", None) == "text":
                text = getattr(content, "text", "")
                reply.append(text)
                sys.stdout.write(text)
                sys.stdout.flush()

        sys.stdout.write("  回复: ")
        res = await session.prompt("用一句话介绍你自己", PromptOpts(on_chunk=on_chunk))
        sys.stdout.write("\n")
        unsubscribe()

        print(f"  收到 {notifications} 条通知，{len(''.join(reply))} 字")

        # stop_reason 不是 end_turn 时，上面收到的「回复」可能是服务端的错误
        # 信息而非模型输出（实测企业未激活会下发「429 企业尚未激活」）
        if res.stop_reason == "end_turn":
            print("  ✓ 正常结束")
        else:
            print(f"  ⚠ stop_reason={res.stop_reason}")
            if res.refusal:
                # 这几个字段是排障关键，报障时带上 request_id
                print(f"    类别={res.refusal.category} 状态码={res.refusal.status_code}")
                print(f"    详情={res.refusal.details}")
                print(f"    request_id={res.refusal.request_id}")
            else:
                print("    服务端没给结构化原因；常见成因：企业未激活/欠费、模型未开通")

        # 会话元数据
        info = await session.info()
        print(f"  会话状态={info.get('Status')}")

        # token 用量只能从这里读（prompt 的返回值里没有）。
        # 注意层级：TokenUsage 挂在事件的 Message 下，不在事件本身
        messages = await session.messages(MessageListOpts(limit=10))
        print(f"  消息事件 {messages.total_count} 条")
        used = next(
            (m for m in messages.items if (m.get("Message") or {}).get("TokenUsage")),
            None,
        )
        if used:
            print(f"  token 用量 {(used.get('Message') or {}).get('TokenUsage')}")
    finally:
        # 只断连接，沙箱仍在，靠 ⑥ 步的 agent.delete() 回收
        await session.disconnect()
        print("  已断开连接")


# ════════════════════════════════════════════════════════════
# ⑤ 运维类接口
# ════════════════════════════════════════════════════════════


async def show_maintenance(agent: Agent) -> None:
    print("\n【5/6】运维接口")

    # 改元信息，不影响版本与 manifest
    await agent.update(UpdateAgentOpts(description="已被示例脚本更新"))
    print("  描述已更新")

    # info() 比 agents.list() 的列表项多出 RoutingSet / A2AConfig / ActiveSessionCount
    info = await agent.info()
    a2a = info.get("A2AConfig") or {}
    print(f"  A2A 入站={a2a.get('A2AEnabled', False)}")
    print(f"  活跃会话数={info.get('ActiveSessionCount', '未统计')}")

    # 外部 Agent（A2A 出站）绑定列表
    external = await agent.external_agents.list(PageOpts(limit=5))
    print(f"  已绑定外部 Agent {external.total_count} 个")

    # 本 Agent 的会话（SDK 自动按 AgentId 收窄）；全租户的会话用 client.sessions.list()
    sessions = await agent.sessions.list(PageOpts(limit=5))
    print(f"  名下会话 {sessions.total_count} 个")


# ════════════════════════════════════════════════════════════
# 主流程
# ════════════════════════════════════════════════════════════


async def main() -> None:
    # 设置了应用凭证（WORKBUDDY_API_KEY）时使用 OpenAPI；
    # 服务地址默认用 SDK 内置值（OpenApiOpts.endpoint 可覆盖），
    # 企业 ID 与 API key 从环境变量读取。
    openapi = OpenApiOpts() if os.environ.get("WORKBUDDY_API_KEY") else None
    async with ManagedAgentClient(ClientOpts(openapi=openapi)) as client:
        print("WorkBuddy OpenAPI\n" if openapi else f"地域 {client.region}\n")

        await explore_catalog(client)
        agent = await create_agent(client)

        try:
            await inspect_versions(agent)
            await run_conversation(agent)
            await show_maintenance(agent)
        finally:
            # 放在 finally：上面任何一步抛错都不会留下计费资源（云 API 链路）
            print("\n【6/6】清理")
            await agent.delete()  # 版本与会话一并删除
            print(f"  已删除 {agent.agent_id}")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        print(f"\n执行失败: {exc}", file=sys.stderr)
        # SDK 的错误都带 request_id，报障时带上它服务端才能定位
        request_id = getattr(exc, "request_id", None)
        if request_id:
            print(f"request_id: {request_id}", file=sys.stderr)
        sys.exit(1)
