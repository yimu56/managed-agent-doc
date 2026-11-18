/**
 * 直连服务：不经 SDK，直接调用控制面（云 API 或 OpenAPI）与 ACP 接口。路由、请求头与
 * SSE 事件格式和 `server/api.ts` 相同，页面不用改。
 *
 * 两种控制面后端只在 `ControlPlaneTransport` 上不同（`capi.ts` / `openapi.ts`），
 * 数据面与其余代码共用。服务只监听 127.0.0.1，凭证不出本机，也不写日志。
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
    describeInput,
    eventsToMessages,
    outputText,
    STREAM_TOOL_STATUS,
} from '../server/display.ts';
import type { StreamEvent } from '../src/types.ts';
import type { Log } from './acp.ts';
import { CapiTransport } from './capi.ts';
import { ControlPlane, type ControlPlaneTransport } from './control-plane.ts';
import { AcpProtocolError, ApiError } from './errors.ts';
import { OpenApiTransport } from './openapi.ts';
import type { QuestionAnswer, QuestionRequest } from './question.ts';
import { ChatSession } from './session.ts';
import { TokenCache } from './token.ts';

/** `DIRECT_DEBUG=1` 时输出连接、重连等调试日志（只有元信息，没有对话内容） */
const DEBUG = process.env.DIRECT_DEBUG === '1';

const log: Log = (level, message) => {
    if (level === 'warn') {
        console.warn(`[server-direct] ${message}`);
    } else if (DEBUG) {
        console.debug(`[server-direct] ${message}`);
    }
};

/** 等待页面作答的提问 */
interface PendingAnswer {
    sessionId: string;
    resolve: (answer: QuestionAnswer) => void;
}

interface ClientEntry {
    /** 缓存命中时比对的凭证：确认请求来自同一组凭证 */
    secret: string;
    controlPlane: ControlPlane;
    tokens: TokenCache;
    /** 会话带着 ACP 连接，缓存起来复用，避免每轮重新建立连接 */
    sessions: Map<string, ChatSession>;
    /** 按 requestId 登记的待答提问，只能由同一组凭证作答 */
    questions: Map<string, PendingAnswer>;
}

interface Ctx {
    req: IncomingMessage;
    res: ServerResponse;
    params: string[];
    entry: ClientEntry;
}

const clients = new Map<string, ClientEntry>();

function header(req: IncomingMessage, name: string): string | undefined {
    const value = req.headers[name];
    return typeof value === 'string' && value ? value : undefined;
}

/**
 * 按请求头里的凭证取客户端：OpenAPI（企业 ID + API key）或云 API（SecretId +
 * SecretKey）。两种凭证的头名不同，先看 OpenAPI 的头是否齐全。
 */
function entryFor(req: IncomingMessage): ClientEntry {
    const enterpriseId = header(req, 'x-enterprise-id');
    const apiKey = header(req, 'x-api-key');
    const secretId = header(req, 'x-secret-id');
    const secretKey = header(req, 'x-secret-key');

    let cacheKey: string;
    let secret: string;
    let transport: () => ControlPlaneTransport;
    if (enterpriseId && apiKey) {
        cacheKey = `openapi:${enterpriseId}`;
        secret = apiKey;
        transport = () => new OpenApiTransport(enterpriseId, apiKey);
    } else if (secretId && secretKey) {
        cacheKey = `capi:${secretId}`;
        secret = secretKey;
        transport = () => new CapiTransport(secretId, secretKey);
    } else {
        throw new ApiError(
            401,
            '请先在顶部选择接入方式并填写凭证（云 API 的 SecretId / SecretKey，或 OpenAPI 的企业 ID 与 API key）',
        );
    }

    const hit = clients.get(cacheKey);
    if (hit && hit.secret === secret) {
        return hit;
    }
    const controlPlane = new ControlPlane(transport());
    const entry: ClientEntry = {
        secret,
        controlPlane,
        tokens: new TokenCache(() => controlPlane.exchangeAccessToken()),
        sessions: new Map(),
        questions: new Map(),
    };
    clients.set(cacheKey, entry);
    return entry;
}

function getSession(entry: ClientEntry, sessionId: string): ChatSession {
    let session = entry.sessions.get(sessionId);
    if (!session) {
        session = new ChatSession({
            sessionId,
            controlPlane: entry.controlPlane,
            tokens: entry.tokens,
            log,
        });
        entry.sessions.set(sessionId, session);
    }
    return session;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    let raw = '';
    for await (const chunk of req) {
        raw += chunk;
    }
    return raw ? JSON.parse(raw) : {};
}

// ── 接口 ────────────────────────────────────────────────

/** Agent 下拉框：只列已有 Agent，示例不负责创建 */
async function listAgents({ entry }: Ctx) {
    const items = await entry.controlPlane.listAgents();
    return items
        .filter((a) => a.AgentId)
        .map((a) => ({ id: a.AgentId, name: a.AgentName || a.AgentId }));
}

/** 左侧会话列表，服务端按更新时间倒序返回 */
async function listSessions({ entry, params: [agentId] }: Ctx) {
    const items = await entry.controlPlane.listSessions(agentId);
    return items
        .filter((s) => s.SessionId)
        .map((s) => ({ id: s.SessionId, name: s.SessionName || s.CreatedTime || s.SessionId }));
}

/** 新对话：会启动一个真实沙箱并开始计费（沙箱计费仅云 API 链路），服务端没有单独删除会话的接口 */
async function createSession({ entry, params: [agentId] }: Ctx) {
    const sessionId = await entry.controlPlane.createSession(agentId);
    const { CreatedTime } = await entry.controlPlane.describeSession(sessionId);
    return { id: sessionId, name: CreatedTime || '新会话' };
}

/** 切换到已有会话时加载最近 100 条历史，合并规则见 `display.ts` 的 `eventsToMessages` */
async function listMessages({ entry, params: [sessionId] }: Ctx) {
    const [events, artifacts] = await Promise.all([
        entry.controlPlane.listRecentMessages(sessionId),
        entry.controlPlane.artifactList(sessionId),
    ]);
    return eventsToMessages(events, artifacts);
}

function num(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
}

/**
 * 把 `session/update` 的 `update` 转成页面需要的事件，其余类型（计划、模式切换等）
 * 不展示。`toolStarts` 记录每个工具调用首次出现的时间，结束时算出耗时（通知里不带耗时）。
 */
function toStreamEvent(
    update: Record<string, unknown>,
    toolStarts: Map<string, number>,
): StreamEvent | undefined {
    switch (update.sessionUpdate) {
        case 'agent_message_chunk':
        case 'agent_thought_chunk': {
            const content = update.content as { type?: unknown; text?: unknown } | undefined;
            if (content?.type !== 'text' || typeof content.text !== 'string') {
                return undefined;
            }
            return {
                type: update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thought',
                text: content.text,
            };
        }
        case 'usage_update':
            // used / size 是协议字段（上下文水位），其余是服务端扩展字段
            return {
                type: 'usage',
                used: num(update.used),
                size: num(update.size),
                inputTokens: num(update.inputTokens),
                outputTokens: num(update.outputTokens),
                cachedReadTokens: num(update.cachedReadTokens),
                cachedWriteTokens: num(update.cachedWriteTokens),
                model: typeof update.model === 'string' ? update.model : undefined,
            };
        case 'tool_call':
        case 'tool_call_update': {
            const id = update.toolCallId;
            if (typeof id !== 'string' || !id) {
                throw new AcpProtocolError(`${update.sessionUpdate} 缺少 toolCallId`);
            }
            const status =
                typeof update.status === 'string' ? STREAM_TOOL_STATUS[update.status] : undefined;
            if (!toolStarts.has(id)) {
                toolStarts.set(id, Date.now());
            }
            const finished = status === 'done' || status === 'failed';
            return {
                type: 'tool',
                id,
                title: typeof update.title === 'string' ? update.title : undefined,
                status,
                ...describeInput(update.rawInput),
                // 优先用原始输出；没有时用协议的 content 块
                output: outputText(update.rawOutput) ?? outputText(update.content),
                durationMs: finished ? Date.now() - (toolStarts.get(id) ?? Date.now()) : undefined,
            };
        }
        default:
            return undefined;
    }
}

/**
 * Agent 调用 AskUserQuestion 时：把提问推给页面，等页面经
 * `POST /sessions/:id/questions/:requestId` 作答。`signal` 中止表示本轮已结束或
 * 被停止，这时收起页面上的表单。
 */
function askPage(
    entry: ClientEntry,
    sessionId: string,
    send: (event: StreamEvent) => void,
    request: QuestionRequest,
    signal: AbortSignal,
): Promise<QuestionAnswer> {
    return new Promise((resolve, reject) => {
        const requestId = randomUUID();
        const finish = () => {
            entry.questions.delete(requestId);
            signal.removeEventListener('abort', onAbort);
            send({ type: 'question_end', requestId });
        };
        const onAbort = () => {
            finish();
            reject(signal.reason);
        };
        entry.questions.set(requestId, {
            sessionId,
            resolve: (answer) => {
                finish();
                resolve(answer);
            },
        });
        signal.addEventListener('abort', onAbort, { once: true });
        send({
            type: 'question',
            requestId,
            toolCallId: request.toolCallId,
            questions: request.questions,
        });
    });
}

/**
 * 发送消息，以 SSE 流式返回 `StreamEvent`（见 src/types.ts）：
 * 回复文本、思考过程、工具调用、提问，最后是一条 done 或 error。
 */
async function prompt({ req, res, entry, params: [sessionId] }: Ctx) {
    const { text, mcpKey } = await readJson(req);
    if (typeof text !== 'string' || !text.trim()) {
        throw new ApiError(400, '消息不能为空');
    }
    if (
        mcpKey !== undefined &&
        (typeof mcpKey !== 'object' || mcpKey === null || Array.isArray(mcpKey))
    ) {
        throw new ApiError(400, 'mcpKey 必须是 JSON 对象');
    }
    const session = getSession(entry, sessionId);

    // 浏览器断开（关页面、刷新）时中止本轮，并通知服务端取消
    const abort = new AbortController();
    res.on('close', () => {
        if (!res.writableEnded) {
            abort.abort();
        }
    });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (event: StreamEvent) => {
        if (!res.writableEnded && !res.destroyed) {
            res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
    };
    const toolStarts = new Map<string, number>();

    try {
        const result = await session.prompt(text, {
            signal: abort.signal,
            mcpKey: mcpKey as Record<string, unknown> | undefined,
            onUpdate: ({ update }) => {
                const event = toStreamEvent(update, toolStarts);
                if (event) {
                    send(event);
                }
            },
            onArtifact: (notice) => send({ type: 'artifact', ...notice }),
            onQuestion: (request, signal) => askPage(entry, sessionId, send, request, signal),
        });
        send({ type: 'done', ...result });
    } catch (err) {
        if (!abort.signal.aborted) {
            send({ type: 'error', ...describe(err) });
        }
    }
    res.end();
}

/** 回答 Agent 的提问：提交（answers 以 q_0、q_1 为键）或跳过 */
async function answerQuestion({ req, entry, params: [sessionId, requestId] }: Ctx) {
    const pending = entry.questions.get(requestId);
    if (!pending || pending.sessionId !== sessionId) {
        throw new ApiError(404, '这个提问已经结束');
    }
    const body = await readJson(req);
    if (body.type === 'skip') {
        pending.resolve({ type: 'skip' });
    } else if (body.type === 'submit' && isAnswers(body.answers)) {
        // 作答键与单选、多选是否匹配在 question.ts 校验，不匹配时本轮以错误结束
        pending.resolve({ type: 'submit', answers: body.answers });
    } else {
        throw new ApiError(400, '回答的格式不对');
    }
    return { ok: true };
}

function isAnswers(value: unknown): value is Record<string, string | string[]> {
    return (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        Object.values(value).every(
            (v) =>
                typeof v === 'string' ||
                (Array.isArray(v) && v.every((item) => typeof item === 'string')),
        )
    );
}

/** 停止生成。取消后服务端回的 stopReason 可能是 cancelled 也可能是 end_turn，页面以自己的标记为准 */
async function cancel({ entry, params: [sessionId] }: Ctx) {
    await getSession(entry, sessionId).cancel();
    return { ok: true };
}

/** 产物下载地址。地址短期有效，页面点击下载时实时换取；sessionId 只用于路由归类 */
async function artifactDownloadUrl({ entry, params: [, artifactId] }: Ctx) {
    const { url, fileName } = await entry.controlPlane.artifactDownloadUrl(artifactId);
    return { url, fileName };
}

// ── 路由 ────────────────────────────────────────────────

const routes: [string, RegExp, (ctx: Ctx) => Promise<unknown>][] = [
    ['GET', /^\/agents$/, listAgents],
    ['GET', /^\/agents\/([^/]+)\/sessions$/, listSessions],
    ['POST', /^\/agents\/([^/]+)\/sessions$/, createSession],
    ['GET', /^\/sessions\/([^/]+)\/messages$/, listMessages],
    ['POST', /^\/sessions\/([^/]+)\/prompt$/, prompt],
    ['POST', /^\/sessions\/([^/]+)\/cancel$/, cancel],
    ['POST', /^\/sessions\/([^/]+)\/questions\/([^/]+)$/, answerQuestion],
    ['GET', /^\/sessions\/([^/]+)\/artifacts\/([^/]+)\/download-url$/, artifactDownloadUrl],
];

function describe(err: unknown) {
    return {
        message: err instanceof Error ? err.message : String(err),
        // 服务端的错误都带 requestId，报障时带上它
        requestId: err instanceof ApiError ? err.requestId : undefined,
    };
}

function json(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}

/** 挂在 Vite 开发服务器的 `/api` 下，req.url 已去掉 `/api` 前缀 */
export async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    try {
        for (const [method, pattern, handle] of routes) {
            const match = req.method === method ? pattern.exec(pathname) : null;
            if (match) {
                const params = match.slice(1).map(decodeURIComponent);
                const result = await handle({ req, res, params, entry: entryFor(req) });
                if (!res.headersSent) {
                    json(res, 200, result);
                }
                return;
            }
        }
        json(res, 404, { message: `未知接口 ${req.method} ${pathname}` });
    } catch (err) {
        if (res.headersSent) {
            res.end();
            return;
        }
        json(res, err instanceof ApiError ? err.status : 500, describe(err));
    }
}
