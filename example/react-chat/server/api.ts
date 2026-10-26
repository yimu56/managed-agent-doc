/**
 * 示例的全部 SDK 调用都在这个文件里。
 *
 * SDK 依赖 Node 运行时（云 API 要签名），不能在浏览器里直接用，所以由本地 Vite
 * 开发服务器中转：页面把凭证放在请求头里发过来，这里用它创建 `ManagedAgentClient`，
 * 支持两种接入方式（云 API 的 SecretId / SecretKey，OpenAPI 的企业 ID + API key）。
 * 服务只监听 127.0.0.1，凭证不出本机，也不写日志。
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
    AuthError,
    CloudAgentError,
    ManagedAgentClient,
    type QuestionAnswer,
    type QuestionRequest,
    readUsageUpdate,
    type Session,
    type SessionNotification,
} from '@tencent-ai/managed-agent-sdk';
import {
    applyEvent,
    type ChatMessage,
    interruptRunningTools,
    type StreamEvent,
    type ToolInfo,
    type ToolStatus,
} from '../src/types.ts';

/** 等待页面作答的提问 */
interface PendingAnswer {
    sessionId: string;
    resolve: (answer: QuestionAnswer) => void;
}

interface ClientEntry {
    /** 缓存命中时比对的凭证：确认请求来自同一组凭证 */
    secret: string;
    client: ManagedAgentClient;
    /** 会话对象带着数据面连接，缓存起来复用，避免每轮重新建连 */
    sessions: Map<string, Promise<Session>>;
    /** 按 requestId 登记的待答提问，只能由同一组凭证作答 */
    questions: Map<string, PendingAnswer>;
}

interface Ctx {
    req: IncomingMessage;
    res: ServerResponse;
    params: string[];
    entry: ClientEntry;
}

class HttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

const clients = new Map<string, ClientEntry>();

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
    let client: ManagedAgentClient;
    if (enterpriseId && apiKey) {
        cacheKey = `openapi:${enterpriseId}`;
        secret = apiKey;
        client = new ManagedAgentClient({ openapi: { enterpriseId, apiKey } });
    } else if (secretId && secretKey) {
        cacheKey = `capi:${secretId}`;
        secret = secretKey;
        client = new ManagedAgentClient({ capi: { credentials: { secretId, secretKey } } });
    } else {
        throw new HttpError(
            401,
            '请先在顶部选择接入方式并填写凭证（云 API 的 SecretId / SecretKey，或 OpenAPI 的企业 ID 与 API key）',
        );
    }

    const hit = clients.get(cacheKey);
    if (hit && hit.secret === secret) {
        return hit;
    }
    const entry: ClientEntry = {
        secret,
        client,
        sessions: new Map(),
        questions: new Map(),
    };
    clients.set(cacheKey, entry);
    return entry;
}

function header(req: IncomingMessage, name: string): string | undefined {
    const value = req.headers[name];
    return typeof value === 'string' && value ? value : undefined;
}

function getSession(entry: ClientEntry, sessionId: string): Promise<Session> {
    let session = entry.sessions.get(sessionId);
    if (!session) {
        session = entry.client.sessions.get(sessionId);
        session.catch(() => entry.sessions.delete(sessionId));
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
    const page = await entry.client.agents.list({ limit: 100 });
    return page.items
        .filter((a) => a.AgentId)
        .map((a) => ({ id: a.AgentId, name: a.AgentName || a.AgentId }));
}

/** 左侧会话列表，服务端按更新时间倒序返回 */
async function listSessions({ entry, params: [agentId] }: Ctx) {
    const agent = await entry.client.agents.get(agentId);
    const page = await agent.sessions.list({ limit: 100 });
    return page.items
        .filter((s) => s.SessionId)
        .map((s) => ({ id: s.SessionId, name: s.SessionName || s.CreatedTime || s.SessionId }));
}

/** 新对话：会拉起一个真实沙箱并开始计费，服务端没有单独删除会话的接口 */
async function createSession({ entry, params: [agentId] }: Ctx) {
    const agent = await entry.client.agents.get(agentId);
    const session = await agent.sessions.create();
    entry.sessions.set(session.sessionId, Promise.resolve(session));
    const { CreatedTime } = await session.info();
    return { id: session.sessionId, name: CreatedTime || '新会话' };
}

/** 历史消息里的工具状态是大写枚举，流式通知里是小写，统一成页面的三种状态 */
const HISTORY_TOOL_STATUS: Record<string, ToolStatus> = {
    PENDING: 'running',
    IN_PROGRESS: 'running',
    SUCCEEDED: 'done',
    FAILED: 'failed',
};
const STREAM_TOOL_STATUS: Record<string, ToolStatus> = {
    pending: 'running',
    in_progress: 'running',
    completed: 'done',
    failed: 'failed',
};

// ── 工具调用的展示信息 ──────────────────────────────────

/** 单个字段最多推给页面的字符数，避免读大文件时一次推几 MB */
const MAX_TOOL_TEXT = 4000;
/** 依次尝试作为一句话简述的输入字段 */
const DETAIL_KEYS = [
    'description',
    'command',
    'file_path',
    'path',
    'pattern',
    'query',
    'url',
    'skill',
];

function clip(text: string, max = MAX_TOOL_TEXT): string {
    return text.length > max ? `${text.slice(0, max)}\n…（共 ${text.length} 字，已截断）` : text;
}

/** 历史里的输入输出是 JSON 字符串，能解析就解析，便于格式化 */
function parseJson(value: unknown): unknown {
    if (typeof value !== 'string') {
        return value;
    }
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

/** 输入参数：格式化为缩进 JSON，同时挑一个字段作为简述 */
function describeInput(raw: unknown): Pick<ToolInfo, 'input' | 'detail'> {
    const value = parseJson(raw);
    if (value === undefined || value === null || value === '') {
        return {};
    }
    if (typeof value !== 'object') {
        return { input: clip(String(value)) };
    }
    const record = value as Record<string, unknown>;
    const key = DETAIL_KEYS.find((k) => typeof record[k] === 'string' && record[k]);
    const detail = key
        ? (record[key] as string).split('\n')[0].slice(0, 80)
        : questionsDetail(record.questions);
    return { input: clip(JSON.stringify(value, null, 2)), detail };
}

/** AskUserQuestion 的输入：用各题题面作简述 */
function questionsDetail(questions: unknown): string | undefined {
    if (!Array.isArray(questions)) {
        return undefined;
    }
    const texts = questions
        .map((q) => (q && typeof q === 'object' ? (q as Record<string, unknown>) : {}))
        .map((q) => (typeof q.question === 'string' ? q.question : q.header))
        .filter((t): t is string => typeof t === 'string' && t.length > 0);
    return texts.length > 0 ? texts.join('；').slice(0, 80) : undefined;
}

/**
 * 输出文本。服务端常把输出包成 `{ text }` 或 `[{ text }]`，ACP 通知里还可能是
 * content 块数组（文本或文件 diff），这里统一取出可读文本。
 */
function outputText(raw: unknown): string | undefined {
    const value = parseJson(raw);
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    if (typeof value === 'string') {
        return clip(value);
    }
    const items = Array.isArray(value) ? value : [value];
    const texts = items.map((item) => {
        if (item && typeof item === 'object') {
            const o = item as Record<string, unknown>;
            if (o.type === 'diff' && typeof o.path === 'string') {
                return `修改 ${o.path}\n${typeof o.newText === 'string' ? o.newText : ''}`;
            }
            const inner = (o.type === 'content' ? o.content : o) as Record<string, unknown>;
            if (typeof inner?.text === 'string') {
                return inner.text;
            }
        }
        return JSON.stringify(item, null, 2);
    });
    return clip(texts.join('\n\n'));
}

/**
 * 切换到已有会话时加载历史。一轮回复可能分成多段 ASSISTANT 事件，中间穿插 TOOL
 * 事件，这里把它们合并成一条助手消息。历史里没有思考过程。
 */
async function listMessages({ entry, params: [sessionId] }: Ctx) {
    const session = await getSession(entry, sessionId);
    let page = await session.messages({ limit: 100 });
    if (page.totalCount > page.items.length) {
        // 只显示最近 100 条
        page = await session.messages({ limit: 100, offset: page.totalCount - 100 });
    }
    const events = [...page.items].sort((a, b) => (a.Sequence ?? 0) - (b.Sequence ?? 0));
    const out: ChatMessage[] = [];
    const assistant = () => {
        const last = out.at(-1);
        if (last?.role === 'assistant') {
            return last;
        }
        const created: ChatMessage = { role: 'assistant', parts: [] };
        out.push(created);
        return created;
    };
    for (const e of events) {
        if (e.EventType === 'USER') {
            if (e.Message?.Content) {
                out.push({ role: 'user', parts: [{ kind: 'text', text: e.Message.Content }] });
            }
        } else if (e.EventType === 'ASSISTANT') {
            // 只有一轮收尾的 ASSISTANT 事件带 TokenUsage，数值是整轮累计
            const tokens = e.Message?.TokenUsage;
            if (tokens) {
                assistant().usage = {
                    inputTokens: tokens.InputTokens,
                    outputTokens: tokens.OutputTokens,
                    totalTokens: tokens.TotalTokens,
                };
            }
            if (e.Message?.Content) {
                const msg = assistant();
                // 分段之间补空行，避免两段 Markdown 粘连
                const text =
                    msg.parts.at(-1)?.kind === 'text'
                        ? `\n\n${e.Message.Content}`
                        : e.Message.Content;
                msg.parts = applyEvent(msg.parts, { type: 'text', text });
            }
        } else if (e.ToolCall) {
            const call = e.ToolCall;
            const msg = assistant();
            msg.parts = applyEvent(msg.parts, {
                type: 'tool',
                id: call.ToolCallId ?? String(e.Sequence),
                title: call.ToolName,
                status: HISTORY_TOOL_STATUS[call.Status ?? ''],
                ...describeInput(call.Input),
                output: outputText(call.Output),
                durationMs: call.DurationMs,
            });
        }
    }
    // 页面只在本页没有进行中的一轮时加载历史，历史里的每一轮都已结束。
    // 同一会话正在别的页面运行的情况示例不处理
    for (const m of out) {
        m.parts = interruptRunningTools(m.parts);
    }
    return out;
}

/**
 * 把 ACP 通知转成页面需要的事件，其余通知类型（计划、模式切换等）示例不展示。
 * `toolStarts` 记录每个工具调用首次出现的时间，结束时算出耗时（通知里不带耗时）。
 */
function toStreamEvent(
    notification: SessionNotification,
    toolStarts: Map<string, number>,
): StreamEvent | undefined {
    const { update } = notification;
    switch (update.sessionUpdate) {
        case 'agent_message_chunk':
            return update.content.type === 'text'
                ? { type: 'text', text: update.content.text }
                : undefined;
        case 'agent_thought_chunk':
            return update.content.type === 'text'
                ? { type: 'thought', text: update.content.text }
                : undefined;
        case 'usage_update': {
            // 本轮输入/输出、缓存、模型是服务端扩展字段，上游类型没有声明，要经 SDK 的
            // readUsageUpdate() 读取；used/size 是协议字段，表示上下文水位
            const u = readUsageUpdate(notification);
            return u
                ? {
                      type: 'usage',
                      used: u.used,
                      size: u.size,
                      inputTokens: u.inputTokens,
                      outputTokens: u.outputTokens,
                      cachedReadTokens: u.cachedReadTokens,
                      cachedWriteTokens: u.cachedWriteTokens,
                      model: u.model,
                  }
                : undefined;
        }
        case 'tool_call':
        case 'tool_call_update': {
            const id = update.toolCallId;
            const status = update.status ? STREAM_TOOL_STATUS[update.status] : undefined;
            if (!toolStarts.has(id)) {
                toolStarts.set(id, Date.now());
            }
            const finished = status === 'done' || status === 'failed';
            return {
                type: 'tool',
                id,
                title: update.title ?? undefined,
                status,
                ...describeInput(update.rawInput),
                // 优先用原始输出；没有时退回协议的 content 块
                output: outputText(update.rawOutput) ?? outputText(update.content),
                durationMs: finished ? Date.now() - (toolStarts.get(id) ?? Date.now()) : undefined,
            };
        }
        default:
            return undefined;
    }
}

/**
 * Agent 调用 AskUserQuestion 工具时 SDK 调用这里：把提问推给页面，等页面经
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
        throw new HttpError(400, '消息不能为空');
    }
    if (
        mcpKey !== undefined &&
        (typeof mcpKey !== 'object' || mcpKey === null || Array.isArray(mcpKey))
    ) {
        throw new HttpError(400, 'mcpKey 必须是 JSON 对象');
    }
    const session = await getSession(entry, sessionId);

    // 浏览器断开（关页面、刷新）时中止本轮，SDK 会通知服务端取消
    const abort = new AbortController();
    res.on('close', () => {
        if (!res.writableEnded) {
            abort.abort();
        }
    });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (event: StreamEvent) => {
        // 浏览器断开后不再写
        if (!res.writableEnded && !res.destroyed) {
            res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
    };
    const toolStarts = new Map<string, number>();

    try {
        const result = await session.prompt(text, {
            signal: abort.signal,
            // 连接器的动态 API Key，只对本轮生效，页面填了才传
            mcpKey: mcpKey as Record<string, unknown> | undefined,
            // 回复文本只在流式回调里，不在返回值里
            onChunk: (notification) => {
                const event = toStreamEvent(notification, toolStarts);
                if (event) {
                    send(event);
                }
            },
            onQuestion: (request, signal) => askPage(entry, sessionId, send, request, signal),
        });
        send({
            type: 'done',
            stopReason: result.stopReason,
            refusal: result.refusal,
            usage: result.usage,
            traceId: result.traceId,
        });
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
        throw new HttpError(404, '这个提问已经结束');
    }
    const body = await readJson(req);
    if (body.type === 'skip') {
        pending.resolve({ type: 'skip' });
    } else if (body.type === 'submit' && isAnswers(body.answers)) {
        // 作答键与单选、多选是否匹配由 SDK 校验，不匹配时本轮以 ValidationError 结束
        pending.resolve({ type: 'submit', answers: body.answers });
    } else {
        throw new HttpError(400, '回答的格式不对');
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
    const session = await getSession(entry, sessionId);
    await session.cancel();
    return { ok: true };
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
];

function describe(err: unknown) {
    return {
        message: err instanceof Error ? err.message : String(err),
        // SDK 的错误都带 requestId，报障时带上它
        requestId: err instanceof CloudAgentError ? err.requestId : undefined,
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
        const status = err instanceof HttpError ? err.status : err instanceof AuthError ? 401 : 500;
        json(res, status, describe(err));
    }
}
