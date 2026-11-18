// 已有 Agent 访问地址的接入 —— 云 API 版 demo。
//
// 控制面用腾讯云官方通用客户端（tencentcloud-sdk-nodejs-common，只负责 TC3
// 签名、拆 Response 外层、把 Response.Error 转成异常）；数据面用 acp.mjs 直连。
//
// 运行前设置：
//   AGENT_URL=https://<AgentId>.ma.workbuddy.cn
//   TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY（子账号密钥，需绑定企业身份）
// 可选：CAPI_REGION（默认 ap-beijing）

import { CommonClient } from 'tencentcloud-sdk-nodejs-common';
import { AcpConnection, traceHeaders } from './acp.mjs';

const PROMPT_TEXT = '用一句话介绍你自己';
// 毫秒级上限，均为客户端自己的计时
const INIT_TIMEOUT_MS = 30_000;
const PROMPT_TIMEOUT_MS = 180_000;

function requireEnv() {
    const agentUrl = process.env.AGENT_URL ?? '';
    const secretId = process.env.TENCENTCLOUD_SECRET_ID ?? '';
    const secretKey = process.env.TENCENTCLOUD_SECRET_KEY ?? '';
    const missing = [
        ['AGENT_URL', agentUrl],
        ['TENCENTCLOUD_SECRET_ID', secretId],
        ['TENCENTCLOUD_SECRET_KEY', secretKey],
    ]
        .filter(([, value]) => !value)
        .map(([name]) => name);
    if (missing.length) {
        throw new Error(`缺少环境变量: ${missing.join(', ')}`);
    }
    if (!agentUrl.startsWith('https://') || !agentUrl.includes('.ma.workbuddy.cn')) {
        throw new Error(`AGENT_URL 应形如 https://<AgentId>.ma.workbuddy.cn，当前: ${agentUrl}`);
    }
    return { agentUrl, secretId, secretKey };
}

async function main() {
    const { agentUrl, secretId, secretKey } = requireEnv();
    const agentId = new URL(agentUrl).hostname.split('.')[0];
    const region = process.env.CAPI_REGION ?? 'ap-beijing';

    // ── 控制面：云 API ──
    const endpoint = `workbuddyenterprise.${region}.tencentcloudapi.com`;
    const capi = new CommonClient(endpoint, '2026-07-09', {
        credential: { secretId, secretKey },
        region,
        profile: { httpProfile: { endpoint, reqTimeout: 30 } },
    });
    const call = (action, params) => capi.request(action, params);

    const listed = await call('DescribeAgentSessionList', {
        Filters: [{ Name: 'AgentId', Values: [agentId] }],
        Offset: 0,
        Limit: 10,
    });
    const items = listed.SessionSet ?? [];
    let sessionId;
    if (items.length) {
        const latest = items.reduce((a, b) => ((a.CreatedTime ?? '') >= (b.CreatedTime ?? '') ? a : b));
        sessionId = latest.SessionId;
        console.log(`复用已有会话: ${sessionId}（状态 ${latest.Status}）`);
    } else {
        const created = await call('CreateAgentSession', { AgentId: agentId });
        sessionId = created.SessionId;
        console.log(`新建会话: ${sessionId}（拉起沙箱，云 API 链路产生费用）`);
        for (const ep of created.EndpointSet ?? []) {
            const mark = ep.Url === agentUrl ? '← 即给定访问地址' : '';
            console.log(`  接入点 ${ep.EndpointType}: ${ep.Url}/v1/agents/acp ${mark}`);
        }
    }
    const token = (await call('DescribeUserAccessToken', {})).AccessToken;

    // ── 数据面：直连 ACP ──
    const conn = new AcpConnection({ url: `${agentUrl}/v1/agents/acp`, sessionId, token });
    await conn.connect();
    console.log(`ACP 已连接，提问: ${PROMPT_TEXT}`);
    try {
        await conn.rpc(
            'initialize',
            {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            },
            INIT_TIMEOUT_MS,
        );
        await conn.rpc(
            'session/load',
            { sessionId, cwd: '/workspace', mcpServers: [] },
            INIT_TIMEOUT_MS,
        );

        conn.beginTurn();
        process.stdout.write('回复: ');
        const result = await conn.rpc(
            'session/prompt',
            { sessionId, prompt: [{ type: 'text', text: PROMPT_TEXT }] },
            PROMPT_TIMEOUT_MS,
            traceHeaders(),
        );
        process.stdout.write('\n');
        console.log(`  共 ${conn.replyChunks.join('').length} 字`);

        if (result.stopReason === 'end_turn') {
            console.log('  ✓ 本轮正常结束');
        } else {
            const meta = result._meta ?? {};
            console.log(`  ⚠ stopReason=${result.stopReason} meta=${JSON.stringify(meta).slice(0, 300)}`);
            process.exitCode = 1;
        }
        if (Object.keys(conn.usage).length) {
            console.log(`  本轮用量: ${JSON.stringify(conn.usage)}`);
        }
    } finally {
        await conn.close();
        console.log('已断开 ACP 连接（会话保留，可继续复用）');
    }
}

main().catch((err) => {
    console.error(err?.stack ?? String(err));
    process.exit(1);
});
