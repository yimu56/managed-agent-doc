#!/usr/bin/env node
// @ts-check
/**
 * 腾讯云托管 Agent SDK —— 入门示例（Node）
 *
 * 一条完整链路，覆盖约 20 个 API：
 *
 *   ① 探索平台资源（只读，零成本）
 *   ② 创建 Agent
 *   ③ 版本管理
 *   ④ 建会话并对话  ← 唯一会计费的一步（沙箱计费仅云 API 链路）
 *   ⑤ 运维类接口
 *   ⑥ 清理
 *
 * 运行（两种后端二选一）：
 *   # 腾讯云 API
 *   export TENCENTCLOUD_SECRET_ID=AKID...
 *   export TENCENTCLOUD_SECRET_KEY=...
 *   # WorkBuddy OpenAPI（设置了 WORKBUDDY_API_KEY 时使用）
 *   export WORKBUDDY_ENTERPRISE_ID=...
 *   export WORKBUDDY_API_KEY=ck_...
 *
 *   npm install && node main.mjs
 *
 * ⚠️ 第 ④ 步拉起真实沙箱并消耗 token。结尾的 `agent.delete()` 会一并删除
 *    版本与会话，但中途 Ctrl-C 会留下计费资源（云 API 链路）—— 那时要手动删掉打印出的
 *    AgentId。会话本身没有单独的销毁接口，只能靠删除 Agent 回收。
 */
import { Agent, ManagedAgentClient, ManifestBuilder } from '@tencent-ai/managed-agent-sdk';

/**
 * 设置了 `WORKBUDDY_API_KEY` 时使用 OpenAPI，企业 ID 与 API key 从环境变量读取；
 * 否则使用腾讯云 API，密钥从 `TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY` 读取。
 * 两者都可以显式传入：`{ openapi: { enterpriseId, apiKey } }` 或
 * `{ credentials: { secretId, secretKey } }`。
 *
 * 想看 SDK 内部日志（换票、建连、重连）就加上 logger：
 *   new ManagedAgentClient({ logger: { level: 'debug' } })
 */
const useOpenApi = Boolean(process.env.WORKBUDDY_API_KEY);
const client = new ManagedAgentClient(useOpenApi ? { openapi: {} } : {});

/**
 * 'auto' 让平台自动选模型。要指定具体模型就填第 ① 步列出的 ModelId。
 * 控制面不校验这个值，填错要到第 ④ 步 prompt 时才会暴露。
 */
const MODEL = 'auto';

// ════════════════════════════════════════════════════════════
// ① 探索平台资源 —— 全部只读，不产生任何费用
// ════════════════════════════════════════════════════════════

/**
 * 这几个列表接口是排查「模型/技能不可用」类问题的第一站：
 * 报错说模型没开通时，先来这里看企业下实际有什么。
 */
async function exploreCatalog() {
    console.log('【1/6】探索平台资源');

    // 内置模型：只有 Status === 'ENABLED' 的能用
    const models = await client.models.list({ limit: 100 });
    const enabled = models.items.filter((m) => m.Status === 'ENABLED');
    console.log(`  可用模型 ${enabled.length}/${models.totalCount} 个`);
    for (const m of enabled.slice(0, 3)) {
        const caps = [m.SupportsToolCall && '工具调用', m.SupportsImages && '图片输入']
            .filter(Boolean)
            .join('、');
        console.log(`    · ${m.ModelId}（${m.Vendor}）${caps || '纯文本'}`);
    }

    // 技能与专家：source 必填。'BUILTIN' 是平台内置，另有 'CUSTOM' / 'AUTHORIZED'
    // （专家不接受 'AUTHORIZED'）
    const skills = await client.skills.list('BUILTIN', { limit: 5 });
    console.log(`  内置技能 ${skills.totalCount} 个`);

    const experts = await client.experts.list('BUILTIN', { limit: 5 });
    console.log(`  内置专家 ${experts.totalCount} 个`);

    // 连接器（MCP）：listActive 只返回状态可用的，list 返回全部
    const connectors = await client.connectors.listActive({ limit: 5 });
    console.log(`  可用连接器 ${connectors.totalCount} 个`);

    // 已有 Agent。分页用 offset/limit，limit 上限 100（MAX_PAGE_LIMIT）
    const agents = await client.agents.list({ limit: 5 });
    console.log(`  已有 Agent ${agents.totalCount} 个`);
}

// ════════════════════════════════════════════════════════════
// ② 创建 Agent
// ════════════════════════════════════════════════════════════

/**
 * manifest 描述 Agent 的能力：提示词、技能、专家、密钥、环境变量。
 * 创建时服务端会自动附带一个 `default` 版本，承载这份 manifest 与 model。
 *
 * 注意 `agents.create()` **同名不去重**，重复跑会建出多个 Agent，
 * 所以这里名字带了时间戳。
 */
async function createAgent() {
    console.log('\n【2/6】创建 Agent');

    const manifest = new ManifestBuilder()
        .systemPrompt('你是一个简洁的助手，回答不超过两句话。')
        .envVar('DEMO_ENV', 'hello') // 沙箱内可见的环境变量
        .set('createdBy', 'sdk-example') // 自定义元数据；key 不能叫 version
        .build();

    const agent = await client.agents.create({
        agentName: `示例-${Date.now().toString(36)}`, // 2~20 字符
        model: MODEL, // 写到 default 版本；不传时 default 版本没有模型，对话会被拒绝
        manifest,
        description: 'SDK 入门示例创建，可安全删除',
    });

    // agent 是实例，只带 agentId；读取数据用 info()，每次都请求接口拿最新值
    const info = await agent.info();
    console.log(`  AgentId=${agent.agentId}`);
    console.log(`  名称=${info.AgentName}`);
    return agent;
}

// ════════════════════════════════════════════════════════════
// ③ 版本管理
// ════════════════════════════════════════════════════════════

/**
 * 版本是 manifest + model 的快照。`default` 版本随 Agent 自动生成；
 * 额外建的版本是 TEST 类型，要靠 `agent.updateRouting()` 才会接到流量
 * （本示例不改流量，那会影响线上）。
 *
 * @param {Agent} agent
 */
async function inspectVersions(agent) {
    console.log('\n【3/6】版本管理');

    const versions = await agent.versions.list({ limit: 10 });
    console.log(`  共 ${versions.totalCount} 个版本`);
    for (const v of versions.items) {
        console.log(`    · ${v.VersionName}（${v.VersionType}）${v.Status}`);
    }

    // 建新版本：manifest 必填；model 不继承 default 版本，要用它对话就必须传
    const tested = await agent.versions.create({
        model: MODEL,
        manifest: new ManifestBuilder().systemPrompt('你是一个只用一个词回答的助手。').build(),
        description: '示例：更严格的提示词',
    });
    console.log(`  新建 ${tested.versionId}`);

    // 从已有版本派生：没传的字段沿用源版本
    const derived = await agent.versions.createFromSource({
        sourceVersionId: tested.versionId,
        description: '示例：从上一个版本派生',
    });
    console.log(`  派生 ${derived.versionId}`);

    // 单个版本详情：get() 拿实例，info() 读数据
    const detail = await (await agent.versions.get(tested.versionId)).info();
    console.log(`  回读 ${detail.VersionName} 状态=${detail.Status}`);
    console.log(`  提示词=${JSON.stringify(JSON.parse(detail.Manifest ?? '{}').system_prompt)}`);

    // 当前分流配置在 Agent 详情里
    const { RoutingSet } = await agent.info();
    console.log(`  当前分流 ${JSON.stringify(RoutingSet)}`);
}

// ════════════════════════════════════════════════════════════
// ④ 建会话并对话 —— 这一步真实计费（沙箱计费仅云 API 链路）
// ════════════════════════════════════════════════════════════

/**
 * 会话即沙箱。服务端没有单独的会话销毁接口，删除 Agent 时会话一并删除，
 * 所以这里只建一个会话并全程复用。
 *
 * @param {Agent} agent
 */
async function runConversation(agent) {
    console.log('\n【4/6】对话（拉起沙箱 + 消耗 token）');

    // 不传 versionId 时按 routing 分流，落到 default 版本
    const session = await agent.sessions.create();
    console.log(`  SessionId=${session.sessionId}`);

    try {
        // prompt 会自动建连，这里显式调只为单独观察连接状态
        await session.connect();
        console.log(`  连接状态=${session.connectionState}`);

        // subscribe 与 onChunk 并存：前者适合长期消费，后者只覆盖单轮
        let notifications = 0;
        const unsubscribe = session.subscribe(() => {
            notifications += 1;
        });

        // 回复文本只在 onChunk 里，**不在返回值里**
        let reply = '';
        process.stdout.write('  回复: ');
        const res = await session.prompt('用一句话介绍你自己', {
            onChunk: (n) => {
                const u = n.update;
                if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
                    reply += u.content.text;
                    process.stdout.write(u.content.text);
                }
            },
        });
        process.stdout.write('\n');
        unsubscribe();

        console.log(`  收到 ${notifications} 条通知，${reply.length} 字`);

        // stopReason 不是 end_turn 时，上面收到的「回复」可能是服务端的错误
        // 信息而非模型输出（实测企业未激活会下发「429 企业尚未激活」）
        if (res.stopReason === 'end_turn') {
            console.log('  ✓ 正常结束');
        } else {
            console.log(`  ⚠ stopReason=${res.stopReason}`);
            if (res.refusal) {
                // 这几个字段是排障关键，报障时带上 requestId
                console.log(`    类别=${res.refusal.category} 状态码=${res.refusal.statusCode}`);
                console.log(`    详情=${res.refusal.details}`);
                console.log(`    requestId=${res.refusal.requestId}`);
            } else {
                console.log('    服务端没给结构化原因；常见成因：企业未激活/欠费、模型未开通');
            }
        }

        // 会话元数据
        const info = await session.info();
        console.log(`  会话状态=${info.Status}`);

        // token 用量只能从这里读（prompt 的返回值里没有）。
        // 注意层级：TokenUsage 挂在事件的 Message 下，不在事件本身
        const messages = await session.messages({ limit: 10 });
        console.log(`  消息事件 ${messages.totalCount} 条`);
        const used = messages.items.find((m) => m.Message?.TokenUsage);
        if (used) {
            console.log(`  token 用量 ${JSON.stringify(used.Message?.TokenUsage)}`);
        }
    } finally {
        // 只断连接，沙箱仍在，靠 ⑥ 步的 agent.delete() 回收
        await session.disconnect();
        console.log('  已断开连接');
    }
}

// ════════════════════════════════════════════════════════════
// ⑤ 运维类接口
// ════════════════════════════════════════════════════════════

/** @param {Agent} agent */
async function showMaintenance(agent) {
    console.log('\n【5/6】运维接口');

    // 改元信息，不影响版本与 manifest
    await agent.update({ description: '已被示例脚本更新' });
    console.log('  描述已更新');

    // info() 比 agents.list() 的列表项多出 RoutingSet / A2AConfig / ActiveSessionCount
    const info = await agent.info();
    console.log(`  A2A 入站=${info.A2AConfig?.A2AEnabled ?? false}`);
    console.log(`  活跃会话数=${info.ActiveSessionCount ?? '未统计'}`);

    // 外部 Agent（A2A 出站）绑定列表
    const external = await agent.externalAgents.list({ limit: 5 });
    console.log(`  已绑定外部 Agent ${external.totalCount} 个`);

    // 本 Agent 的会话（SDK 自动按 AgentId 收窄）；全租户的会话用 client.sessions.list()
    const sessions = await agent.sessions.list({ limit: 5 });
    console.log(`  名下会话 ${sessions.totalCount} 个`);
}

// ════════════════════════════════════════════════════════════
// 主流程
// ════════════════════════════════════════════════════════════

async function main() {
    console.log(useOpenApi ? 'WorkBuddy OpenAPI\n' : `地域 ${client.region}\n`);

    await exploreCatalog();
    const agent = await createAgent();

    try {
        await inspectVersions(agent);
        await runConversation(agent);
        await showMaintenance(agent);
    } finally {
        // 放在 finally：上面任何一步抛错都不会留下计费资源（云 API 链路）
        console.log('\n【6/6】清理');
        await agent.delete(); // 版本与会话一并删除
        console.log(`  已删除 ${agent.agentId}`);
        await client.close();
    }
}

main().catch((err) => {
    console.error('\n执行失败:', err);
    // SDK 的错误都带 requestId，报障时带上它服务端才能定位
    if (err?.requestId) {
        console.error('requestId:', err.requestId);
    }
    process.exit(1);
});
