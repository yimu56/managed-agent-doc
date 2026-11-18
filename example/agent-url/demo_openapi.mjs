// 已有 Agent 访问地址的接入 —— WorkBuddy OpenAPI 版 demo。
//
// 控制面走 WorkBuddy OpenAPI（REST，X-Api-Key / Bearer 鉴权），数据面用
// acp.mjs 直连，全程不依赖腾讯云密钥。
//
// 运行前设置：
//   AGENT_URL=https://<AgentId>.ma.workbuddy.cn
//   WORKBUDDY_ENTERPRISE_ID=<企业 ID>
//   WORKBUDDY_API_KEY=ck_...（开放平台 key）或 pt_...（幻影令牌）
// 可选：WORKBUDDY_ENDPOINT（默认 https://www.workbuddy.cn）

import { AcpConnection, traceHeaders } from './acp.mjs';

const PROMPT_TEXT = '用一句话介绍你自己';
// 毫秒级上限，均为客户端自己的计时
const INIT_TIMEOUT_MS = 30_000;
const PROMPT_TIMEOUT_MS = 180_000;

function requireEnv() {
    const agentUrl = process.env.AGENT_URL ?? '';
    const enterpriseId = process.env.WORKBUDDY_ENTERPRISE_ID ?? '';
    const apiKey = process.env.WORKBUDDY_API_KEY ?? '';
    const endpoint = process.env.WORKBUDDY_ENDPOINT ?? 'https://www.workbuddy.cn';
    const missing = [
        ['AGENT_URL', agentUrl],
        ['WORKBUDDY_ENTERPRISE_ID', enterpriseId],
        ['WORKBUDDY_API_KEY', apiKey],
    ]
        .filter(([, value]) => !value)
        .map(([name]) => name);
    if (missing.length) {
        throw new Error(`缺少环境变量: ${missing.join(', ')}`);
    }
    if (!agentUrl.startsWith('https://') || !agentUrl.includes('.ma.workbuddy.cn')) {
        throw new Error(`AGENT_URL 应形如 https://<AgentId>.ma.workbuddy.cn，当前: ${agentUrl}`);
    }
    return { agentUrl, enterpriseId, apiKey, endpoint };
}

/** WorkBuddy OpenAPI 控制面。响应统一为 {code, data, msg, requestId} */
class OpenApi {
    constructor(endpoint, enterpriseId, apiKey) {
        // ck_ 开头的开放平台 key 放 X-Api-Key；pt_ 开头的幻影令牌放 Bearer
        const headers = apiKey.startsWith('pt_')
            ? { Authorization: `Bearer ${apiKey}` }
            : { 'X-Api-Key': apiKey };
        this._base = `${endpoint}/v2/enterprises/${enterpriseId}/managedagent`;
        this._headers = headers;
    }

    async _call(method, path, params, body) {
        const url = new URL(this._base + path);
        for (const [key, value] of Object.entries(params ?? {})) {
            url.searchParams.set(key, String(value));
        }
        const res = await fetch(url, {
            method,
            headers: { ...this._headers, 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (Math.floor(res.status / 100) !== 2) {
            const text = await res.text();
            throw new Error(`OpenAPI ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
        }
        const envelope = await res.json();
        if (envelope.code !== 0) {
            throw new Error(
                `OpenAPI ${path} 失败 code=${envelope.code} msg=${envelope.msg} requestId=${envelope.requestId}`,
            );
        }
        return envelope.data;
    }

    listSessions(agentId) {
        return this._call('GET', '/sessions', { AgentId: agentId, pageSize: 100, offset: 0 }, undefined)
            .then((data) => data.sessionSet ?? []);
    }

    createSession(agentId) {
        return this._call('POST', `/agents/${agentId}/sessions`, undefined, { AgentId: agentId });
    }

    userAccessToken() {
        return this._call('POST', '/user-access-token', undefined, {}).then((data) => data.accessToken);
    }
}

async function main() {
    const { agentUrl, enterpriseId, apiKey, endpoint } = requireEnv();
    const agentId = new URL(agentUrl).hostname.split('.')[0];

    // ── 控制面：OpenAPI ──
    const openapi = new OpenApi(endpoint, enterpriseId, apiKey);
    const items = await openapi.listSessions(agentId);
    let sessionId;
    if (items.length) {
        const latest = items.reduce((a, b) => ((a.createdTime ?? '') >= (b.createdTime ?? '') ? a : b));
        sessionId = latest.sessionId;
        console.log(`复用已有会话: ${sessionId}（状态 ${latest.status}）`);
    } else {
        const created = await openapi.createSession(agentId);
        sessionId = created.sessionId;
        console.log(`新建会话: ${sessionId}（拉起沙箱，沙箱计费仅云 API 链路）`);
        for (const ep of created.endpointSet ?? []) {
            const mark = ep.url === agentUrl ? '← 即给定访问地址' : '';
            console.log(`  接入点 ${ep.endpointType}: ${ep.url}/v1/agents/acp ${mark}`);
        }
    }
    const token = await openapi.userAccessToken();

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
