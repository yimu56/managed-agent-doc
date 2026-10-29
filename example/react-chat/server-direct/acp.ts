/**
 * ACP 连接（Streamable HTTP）。
 *
 * - GET：SSE 长连接，响应头给出 `Acp-Connection-Id`；通知、Agent 发来的请求、部分
 *   响应从这里推送。断开后带 `Last-Event-ID` 重连，不重发 prompt。
 * - POST：发一条 JSON-RPC 消息，带 `Acp-Connection-Id`。响应可能是 JSON 响应体、
 *   SSE 流或空响应体。
 * - DELETE：关闭连接。
 *
 * 三条来源收到的 JSON-RPC 消息都交给 `_dispatch`：带 `method` 和 `id` 的是 Agent 发来的
 * 请求，只带 `method` 的是通知，只带 `id` 的是我们所发请求的响应。
 */
import { createParser } from 'eventsource-parser';
import { AcpHttpError, AcpProtocolError, ApiError, RpcError } from './errors.ts';

const PROTOCOL_VERSION = 1;
/** 沙箱内的工作目录，由平台固定 */
const SANDBOX_CWD = '/workspace';
/** 接入点地址之后的固定路径；agentId 已编码在接入点域名里 */
const ACP_PATH = '/v1/agents/acp';
const CONNECT_TIMEOUT_MS = 30_000;
const INITIALIZE_TIMEOUT_MS = 30_000;
/** POST 等待响应头的上限；SSE 响应体的读取不受它限制 */
const POST_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 5_000;
/** 这么久没有收到任何事件或注释行，判定连接失效并重连 */
const HEARTBEAT_TIMEOUT_MS = 60_000;
const HEARTBEAT_CHECK_MS = 10_000;
const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const USER_AGENT = 'managed-agent-react-chat-direct/1.0.0';

export type JsonRpcId = number | string;
export type Log = (level: 'debug' | 'warn', message: string) => void;

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (err: unknown) => void;
    settled: boolean;
}

function deferred<T>(): Deferred<T> {
    const d = { settled: false } as Deferred<T>;
    d.promise = new Promise<T>((resolve, reject) => {
        d.resolve = (value) => {
            d.settled = true;
            resolve(value);
        };
        d.reject = (err) => {
            d.settled = true;
            reject(err);
        };
    });
    // 没有等待者时被拒绝也不算未处理的拒绝；等待者照常收到错误
    d.promise.catch(() => {});
    return d;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, operation: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ApiError(504, `ACP ${operation}超过 ${ms}ms`)), ms);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/** 等待 `ms` 毫秒，`signal` 中止时提前结束 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done, { once: true });
    });
}

/** 第 `attempt` 次重连前的等待时间：逐次翻倍，随机浮动 ±25% */
function backoff(attempt: number): number {
    const base = Math.min(RECONNECT_INITIAL_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS);
    return Math.round(base * (1 + 0.25 * (Math.random() * 2 - 1)));
}

/**
 * 网络层的瞬时失败可以重连：fetch 失败与读流中断都是 TypeError，心跳超时与建连
 * 超时是 AbortError。其余错误（协议错误、鉴权失败、代码错误）重连也不会好转。
 */
function isRetryable(err: unknown): boolean {
    if (err instanceof AcpHttpError) {
        return err.retryable;
    }
    return err instanceof TypeError || (err instanceof Error && err.name === 'AbortError');
}

function parseMessage(text: string): Record<string, unknown> {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        throw new AcpProtocolError(`收到非 JSON 消息（${text.length} 字节）`);
    }
    if (
        value === null ||
        typeof value !== 'object' ||
        (value as { jsonrpc?: unknown }).jsonrpc !== '2.0'
    ) {
        throw new AcpProtocolError(`收到非 JSON-RPC 消息（${text.length} 字节）`);
    }
    return value as Record<string, unknown>;
}

/** 从 `EndpointSet` 选接入点：优先 PUBLIC，其次第一个带 Url 的项。地址由服务端下发，不自行拼接域名 */
export function acpUrl(endpoints: { Url?: string; EndpointType?: string }[] | undefined): string {
    const items = endpoints ?? [];
    const picked =
        items.find((e) => e.EndpointType === 'PUBLIC' && e.Url) ?? items.find((e) => e.Url);
    const url = picked?.Url;
    if (!url) {
        throw new ApiError(
            502,
            '会话没有可用的 ACP 接入点（DescribeAgentSession 的 EndpointSet 为空）',
        );
    }
    if (new URL(url).protocol !== 'https:') {
        throw new ApiError(502, `ACP 接入点不是 https 地址：${url}`);
    }
    return `${url.replace(/\/+$/, '')}${ACP_PATH}`;
}

export interface AcpConnectionOpts {
    url: string;
    sessionId: string;
    getToken: () => Promise<string>;
    invalidateToken: () => void;
    /** Agent 发来的请求，返回值作为 result 应答；抛 `RpcError` 时以 error 应答 */
    onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    onNotification: (method: string, params: Record<string, unknown>) => void;
    /** 建连发生在某一轮 prompt 里时，本轮的 trace 头从第一个 GET 就带上 */
    turnHeaders?: Record<string, string>;
    log: Log;
}

export class AcpConnection {
    private _connectionId?: string;
    private _lastEventId?: string;
    /** GET 连接就绪；断开重连期间换成新的未完成对象，POST 等它 */
    private _ready = deferred<void>();
    private _closed = false;
    private _failure?: Error;
    /** 中止全部进行中的 fetch 与读流 */
    private readonly _lifetime = new AbortController();
    private _nextId = 0;
    private readonly _pending = new Map<JsonRpcId, Deferred<unknown>>();
    /** 正在发送的应答（Agent 请求的 result） */
    private readonly _replies = new Set<Promise<void>>();
    private _turnHeaders?: Record<string, string>;
    private _lastToken?: string;
    private _lastActivity = Date.now();

    private constructor(private readonly _opts: AcpConnectionOpts) {
        this._turnHeaders = _opts.turnHeaders;
    }

    /** 建立 GET 连接，完成 `initialize` 与 `session/load` */
    static async open(opts: AcpConnectionOpts): Promise<AcpConnection> {
        const conn = new AcpConnection(opts);
        void conn._runStream();
        try {
            await withTimeout(conn._ready.promise, CONNECT_TIMEOUT_MS, '建连');
            const init = (await withTimeout(
                conn.request('initialize', {
                    protocolVersion: PROTOCOL_VERSION,
                    // 没有本地文件系统与终端
                    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
                }),
                INITIALIZE_TIMEOUT_MS,
                'initialize ',
            )) as { agentCapabilities?: { loadSession?: unknown } } | null;
            if (init?.agentCapabilities?.loadSession !== true) {
                throw new AcpProtocolError('Agent 不支持 session/load');
            }
            await conn.request('session/load', {
                sessionId: opts.sessionId,
                cwd: SANDBOX_CWD,
                mcpServers: [],
            });
            return conn;
        } catch (err) {
            await conn.close();
            throw err;
        }
    }

    get closed(): boolean {
        return this._closed;
    }

    /** 本轮的 trace 头，随后续所有 GET / POST 发出；`undefined` 清除 */
    setTurnHeaders(headers: Record<string, string> | undefined): void {
        this._turnHeaders = headers;
    }

    /** 发一个请求，等待响应的 result；对端返回 error 时以 `RpcError` 拒绝 */
    async request(method: string, params: Record<string, unknown>): Promise<unknown> {
        this._assertOpen();
        const id = this._nextId++;
        const waiter = deferred<unknown>();
        this._pending.set(id, waiter);
        try {
            await this._post({ jsonrpc: '2.0', id, method, params });
        } catch (err) {
            this._pending.delete(id);
            throw err;
        }
        return waiter.promise;
    }

    /** 发一条通知（没有 id，不等响应） */
    async notify(method: string, params: Record<string, unknown>): Promise<void> {
        this._assertOpen();
        await this._post({ jsonrpc: '2.0', method, params });
    }

    /** 以指定 id 应答。用于提问请求丢失时，以 toolCallId 作为 id 应答 */
    respond(id: JsonRpcId, result: unknown): Promise<void> {
        return this._trackReply(this._post({ jsonrpc: '2.0', id, result }));
    }

    /** 等待正在发送的应答发完 */
    async drain(): Promise<void> {
        await Promise.allSettled([...this._replies]);
    }

    /** 关闭连接：向服务端发 DELETE，然后中止全部请求 */
    async close(): Promise<void> {
        if (this._closed) {
            return;
        }
        this._markClosed(new AcpProtocolError('ACP 连接已关闭'));
        const connectionId = this._connectionId;
        if (connectionId && this._lastToken) {
            try {
                await fetch(this._opts.url, {
                    method: 'DELETE',
                    headers: {
                        ...this._baseHeaders(this._lastToken),
                        'Acp-Connection-Id': connectionId,
                    },
                    signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
                });
            } catch (err) {
                // 关闭失败时服务端会超时回收这个连接
                this._log('warn', `DELETE 失败：${(err as Error).message}`);
            }
        }
        this._lifetime.abort();
        this._log('debug', 'closed');
    }

    // ── 内部 ────────────────────────────────────────────

    private _log(level: 'debug' | 'warn', message: string): void {
        const conn = this._connectionId ? this._connectionId.slice(0, 8) : '-';
        this._opts.log(level, `[acp conn=${conn} session=${this._opts.sessionId}] ${message}`);
    }

    private _assertOpen(): void {
        if (this._closed) {
            throw this._failure ?? new AcpProtocolError('ACP 连接已关闭');
        }
    }

    private _baseHeaders(token: string): Record<string, string> {
        return {
            'User-Agent': USER_AGENT,
            Authorization: `Bearer ${token}`,
            // token 是用户级凭证，服务端靠这个头找到会话
            'X-Agent-Session-Id': this._opts.sessionId,
            ...this._turnHeaders,
        };
    }

    private async _headers(): Promise<Record<string, string>> {
        this._lastToken = await this._opts.getToken();
        return this._baseHeaders(this._lastToken);
    }

    private async _httpError(res: Response): Promise<AcpHttpError> {
        const body = await res.text();
        if (res.status === 401) {
            // 服务端可能提前作废了本地看来还没到期的 token
            this._opts.invalidateToken();
        }
        return new AcpHttpError(res.status, body, res.headers.get('x-request-id') ?? undefined);
    }

    private _touch(): void {
        this._lastActivity = Date.now();
    }

    /** GET 连接断开：之后的 POST 等待重连完成 */
    private _resetReady(): void {
        if (this._ready.settled) {
            this._ready = deferred<void>();
        }
    }

    private _markClosed(err: Error): void {
        this._closed = true;
        this._failure = err;
        this._ready.reject(err);
        for (const waiter of this._pending.values()) {
            waiter.reject(err);
        }
        this._pending.clear();
    }

    /** 连接因错误终止：等待中的请求全部以该错误拒绝 */
    private _fail(err: unknown): void {
        if (this._closed) {
            return;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        this._log('warn', `failed: ${error.message}`);
        this._markClosed(error);
        this._lifetime.abort();
    }

    private async _runStream(): Promise<void> {
        let attempt = 0;
        while (!this._closed) {
            const attemptAbort = new AbortController();
            const signal = AbortSignal.any([this._lifetime.signal, attemptAbort.signal]);
            let heartbeat: ReturnType<typeof setInterval> | undefined;
            try {
                const headers = await this._headers();
                headers.Accept = 'text/event-stream';
                if (this._connectionId) {
                    headers['Acp-Connection-Id'] = this._connectionId;
                }
                if (this._lastEventId) {
                    headers['Last-Event-ID'] = this._lastEventId;
                }
                const connectTimer = setTimeout(() => attemptAbort.abort(), CONNECT_TIMEOUT_MS);
                let res: Response;
                try {
                    res = await fetch(this._opts.url, { method: 'GET', headers, signal });
                } finally {
                    clearTimeout(connectTimer);
                }
                if (!res.ok) {
                    throw await this._httpError(res);
                }
                const connectionId = res.headers.get('acp-connection-id');
                if (!connectionId) {
                    throw new AcpProtocolError('GET 响应缺少 Acp-Connection-Id');
                }
                if (!res.body) {
                    throw new AcpProtocolError('GET 响应没有响应体');
                }
                this._connectionId = connectionId;
                attempt = 0;
                this._touch();
                this._log('debug', `connected (full id: ${connectionId})`);
                this._ready.resolve();
                heartbeat = setInterval(() => {
                    const idle = Date.now() - this._lastActivity;
                    if (idle > HEARTBEAT_TIMEOUT_MS) {
                        this._log('warn', `${Math.round(idle / 1000)}s 没有收到数据，重连`);
                        attemptAbort.abort();
                    }
                }, HEARTBEAT_CHECK_MS);
                await this._readSse(res.body);
                // 服务端结束了这个流，连接 ID 随之作废
                this._log('debug', 'SSE stream ended');
                this._connectionId = undefined;
                this._resetReady();
                await sleep(backoff(1), this._lifetime.signal);
            } catch (err) {
                if (this._closed) {
                    return;
                }
                if (!isRetryable(err)) {
                    this._fail(err);
                    return;
                }
                attempt++;
                this._resetReady();
                const delay = backoff(attempt);
                const reason = (err as Error).message;
                this._log('debug', `GET 断开（${reason}），${delay}ms 后第 ${attempt} 次重连`);
                await sleep(delay, this._lifetime.signal);
            } finally {
                clearInterval(heartbeat);
            }
        }
    }

    /** 读一个 SSE 流，直到流结束或被中止 */
    private async _readSse(body: ReadableStream<Uint8Array>): Promise<void> {
        const messages: Record<string, unknown>[] = [];
        const parser = createParser({
            onEvent: (event) => {
                this._touch();
                if (event.id) {
                    this._lastEventId = event.id;
                }
                if (event.event && event.event !== 'message') {
                    return;
                }
                messages.push(parseMessage(event.data));
            },
            onComment: () => this._touch(),
        });
        const decoder = new TextDecoder();
        const reader = body.getReader();
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    return;
                }
                parser.feed(decoder.decode(value, { stream: true }));
                for (const message of messages.splice(0)) {
                    this._dispatch(message);
                }
            }
        } finally {
            reader.releaseLock();
        }
    }

    private async _waitReady(): Promise<string> {
        this._assertOpen();
        await withTimeout(this._ready.promise, CONNECT_TIMEOUT_MS, '重连');
        this._assertOpen();
        if (!this._connectionId) {
            throw new AcpProtocolError('GET 连接就绪但没有连接 ID');
        }
        return this._connectionId;
    }

    private async _post(message: Record<string, unknown>): Promise<void> {
        const connectionId = await this._waitReady();
        const headers = await this._headers();
        headers['Content-Type'] = 'application/json';
        headers.Accept = 'application/json, text/event-stream';
        headers['Acp-Connection-Id'] = connectionId;
        const headerTimeout = new AbortController();
        const timer = setTimeout(() => headerTimeout.abort(), POST_TIMEOUT_MS);
        let res: Response;
        try {
            res = await fetch(this._opts.url, {
                method: 'POST',
                headers,
                body: JSON.stringify(message),
                signal: AbortSignal.any([this._lifetime.signal, headerTimeout.signal]),
            });
        } finally {
            clearTimeout(timer);
        }
        if (!res.ok) {
            throw await this._httpError(res);
        }
        const type = res.headers.get('content-type') ?? '';
        if (type.includes('text/event-stream')) {
            if (!res.body) {
                throw new AcpProtocolError('POST 的 SSE 响应没有响应体');
            }
            // 流式响应可能持续整轮对话，后台读取；读取出错时整个连接作废
            this._readSse(res.body).catch((err: unknown) => this._fail(err));
        } else if (type.includes('application/json')) {
            const text = await res.text();
            if (text) {
                this._dispatch(parseMessage(text));
            }
        } else {
            await res.body?.cancel();
        }
    }

    private _dispatch(message: Record<string, unknown>): void {
        const { id, method } = message;
        const hasId = id !== undefined && id !== null;
        if (typeof method === 'string') {
            const params = (message.params ?? {}) as Record<string, unknown>;
            if (hasId) {
                this._reply(id as JsonRpcId, method, params);
            } else {
                this._opts.onNotification(method, params);
            }
            return;
        }
        if (!hasId) {
            throw new AcpProtocolError('收到的消息既没有 method 也没有 id');
        }
        const waiter = this._pending.get(id as JsonRpcId);
        if (!waiter) {
            // 重连后按 Last-Event-ID 回放，可能再次收到已处理过的响应
            this._log('debug', `ignore response with unknown id ${String(id)}`);
            return;
        }
        this._pending.delete(id as JsonRpcId);
        const error = message.error as
            | { code?: unknown; message?: unknown; data?: unknown }
            | undefined;
        if (error) {
            waiter.reject(
                new RpcError(
                    typeof error.code === 'number' ? error.code : -32603,
                    typeof error.message === 'string' ? error.message : JSON.stringify(error),
                    error.data,
                ),
            );
        } else {
            waiter.resolve(message.result);
        }
    }

    /** 处理 Agent 发来的请求并发送应答；发送失败时整个连接作废 */
    private _reply(id: JsonRpcId, method: string, params: Record<string, unknown>): void {
        const work = (async () => {
            let reply: Record<string, unknown>;
            try {
                reply = { jsonrpc: '2.0', id, result: await this._opts.onRequest(method, params) };
            } catch (err) {
                if (!(err instanceof RpcError)) {
                    throw err;
                }
                reply = { jsonrpc: '2.0', id, error: { code: err.code, message: err.message } };
            }
            await this._post(reply);
        })();
        void this._trackReply(work).catch((err: unknown) => this._fail(err));
    }

    private async _trackReply(work: Promise<void>): Promise<void> {
        this._replies.add(work);
        try {
            await work;
        } finally {
            this._replies.delete(work);
        }
    }
}
