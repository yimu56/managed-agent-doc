// 直连 ACP 的最小实现，供 demo_capi.mjs / demo_openapi.mjs 共用。
//
// 传输方式是 Streamable HTTP：GET 建立长连接接收全部推送，POST 发 JSON-RPC
// 消息，DELETE 关闭连接。SSE 帧由 eventsource-parser 解析。

import { createParser } from 'eventsource-parser';

export class RpcError extends Error {}

export class RpcTimeout extends Error {}

export class AcpConnection {
    /** @param {{ url: string, sessionId: string, token: string }} opts */
    constructor(opts) {
        this._url = opts.url;
        this._sessionId = opts.sessionId;
        this._token = opts.token;
        this._connId = '';
        this._nextId = 0;
        /** @type {Map<number, {resolve: (v: any) => void, reject: (e: unknown) => void}>} */
        this._pending = new Map();
        this._getAbort = null;
        this._getDone = null;
        this._collecting = false;
        /** 本轮回复文本的增量，按顺序拼接 */
        this.replyChunks = [];
        /** 本轮 usage_update 的字段 */
        this.usage = {};
    }

    _headers() {
        const h = {
            Authorization: `Bearer ${this._token}`,
            // token 是用户级凭证，服务端靠这个头找到会话
            'X-Agent-Session-Id': this._sessionId,
        };
        if (this._connId) {
            h['Acp-Connection-Id'] = this._connId;
        }
        return h;
    }

    // ── GET 长连接 ────────────────────────────────
    /** 建立 GET 连接，拿到 Acp-Connection-Id 后返回 */
    connect(timeoutMs = 30_000) {
        if (this._getDone) {
            return this._getDone.then(() => {});
        }
        let connected;
        const connectedPromise = new Promise((resolve, reject) => {
            connected = { resolve, reject };
        });
        this._getAbort = new AbortController();
        this._getDone = this._runGetStream(connected).catch((err) => {
            connected.reject(err);
            throw err;
        });
        return Promise.race([
            connectedPromise,
            rejectAfter(timeoutMs, 'GET 建连'),
        ]);
    }

    async _runGetStream(connected) {
        const res = await fetch(this._url, {
            method: 'GET',
            headers: { ...this._headers(), Accept: 'text/event-stream' },
            signal: this._getAbort.signal,
        });
        if (!res.ok) {
            const body = (await res.text()).slice(0, 300);
            throw new RpcError(`GET 失败: HTTP ${res.status} ${body}`);
        }
        this._connId = res.headers.get('acp-connection-id') ?? '';
        connected.resolve();
        if (!this._connId) {
            throw new RpcError('GET 响应头没有 Acp-Connection-Id，建连失败');
        }
        await this._readSse(res.body);
    }

    // ── POST ────────────────────────────────
    /** @param {Record<string, unknown>} message @param {Record<string, string>} [extra] */
    async _send(message, extra) {
        const headers = this._headers();
        headers['Content-Type'] = 'application/json';
        headers.Accept = 'application/json, text/event-stream';
        if (extra) {
            Object.assign(headers, extra);
        }
        return fetch(this._url, {
            method: 'POST',
            headers,
            body: JSON.stringify(message),
        });
    }

    /**
     * 发一个请求并等待响应的 result。
     * @param {string} method @param {Record<string, unknown>} params
     * @param {number} timeoutMs @param {Record<string, string>} [extra]
     */
    async rpc(method, params, timeoutMs, extra) {
        const id = this._nextId++;
        /** @type {{promise: Promise<any>, resolve: (v: any) => void, reject: (e: unknown) => void}} */
        const waiter = deferred();
        this._pending.set(id, waiter);
        const res = await this._send({ jsonrpc: '2.0', id, method, params }, extra);
        const type = res.headers.get('content-type') ?? '';
        if (res.status === 200 && type.includes('application/json')) {
            const text = await res.text();
            if (text) {
                this._onMessage(JSON.parse(text));
            }
        } else if (res.status === 200 && type.includes('text/event-stream')) {
            // POST 自己的流里也可能带结果，与 GET 流同构处理
            void this._readSse(res.body).catch(() => {});
        } else if (res.status !== 202) {
            const body = (await res.text()).slice(0, 500);
            throw new RpcError(`${method} POST 失败: HTTP ${res.status} ${body}`);
        }
        try {
            return await withTimeout(waiter.promise, timeoutMs, `${method} 超时`);
        } catch (err) {
            if (err instanceof RpcTimeout && method === 'session/prompt') {
                // 客户端计时到上限，取消本轮
                await this.notify('session/cancel');
            }
            throw err;
        }
    }

    /** 发一条通知（没有 id，不等响应） */
    async notify(method) {
        const res = await this._send({
            jsonrpc: '2.0',
            method,
            params: { sessionId: this._sessionId },
        });
        if (res.status !== 200 && res.status !== 202) {
            throw new RpcError(`${method} 通知失败: HTTP ${res.status}`);
        }
        await res.body?.cancel();
    }

    /** 读一个 SSE 流；事件交给 _onMessage */
    async _readSse(body) {
        /** @type {Record<string, unknown>[]} */
        const batch = [];
        const parser = createParser({
            onEvent: (event) => {
                if (event.event && event.event !== 'message') {
                    return;
                }
                batch.push(JSON.parse(event.data));
            },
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
                for (const message of batch.splice(0)) {
                    this._onMessage(message);
                }
            }
        } finally {
            reader.releaseLock();
        }
    }

    // ── 消息分发 ────────────────────────────────
    /** @param {Record<string, unknown>} message */
    _onMessage(message) {
        const { id, method } = message;
        const hasId = id !== undefined && id !== null;
        if (typeof method === 'string') {
            if (hasId) {
                // Agent 反向发起的请求，必须回同 id 的响应
                void this._answer(message);
            } else {
                this._onNotification(method, (message.params ?? {}));
            }
            return;
        }
        if (!hasId) {
            return;
        }
        const waiter = this._pending.get(id);
        if (!waiter || waiter.settled) {
            return;
        }
        this._pending.delete(id);
        if (message.error) {
            waiter.reject(new RpcError(JSON.stringify(message.error)));
        } else {
            waiter.resolve(message.result ?? {});
        }
    }

    /** @param {Record<string, unknown>} request */
    async _answer(request) {
        const method = request.method;
        let result;
        if (method === 'session/request_permission') {
            // 无人值守：按「用户取消」回复，本轮继续
            result = { outcome: { outcome: 'cancelled' } };
        } else if (method === '_codebuddy.ai/question') {
            // 无人值守：跳过提问，Agent 用已有信息继续
            result = {
                outcome: { outcome: 'submitted', data: { answers: { _action: 'skip_question' } } },
            };
        } else {
            const res = await this._send({
                jsonrpc: '2.0',
                id: request.id,
                error: { code: -32601, message: 'Method not found' },
            });
            await res.body?.cancel();
            return;
        }
        const res = await this._send({ jsonrpc: '2.0', id: request.id, result });
        await res.body?.cancel();
    }

    // ── 本轮增量收集 ────────────────────────────────
    /**
     * 开始收集本轮增量。
     * session/load 阶段服务端会回放历史消息（同样以 agent_message_chunk 下发），
     * 只统计 session/prompt 发出之后的增量。
     */
    beginTurn() {
        this._collecting = true;
        this.replyChunks = [];
        this.usage = {};
    }

    /** @param {string} method @param {Record<string, unknown>} params */
    _onNotification(method, params) {
        if (method !== 'session/update') {
            return; // 扩展通知（_codebuddy.ai/* 等）直接忽略
        }
        if (!this._collecting) {
            return; // 本轮之外的更新（历史回显等）不计入
        }
        const update = params.update ?? {};
        const kind = update.sessionUpdate;
        if (kind === 'agent_message_chunk') {
            const content = update.content ?? {};
            if (content.type === 'text') {
                const text = content.text ?? '';
                this.replyChunks.push(text);
                process.stdout.write(text);
            }
        } else if (kind === 'usage_update') {
            this.usage = {
                input_tokens: update.inputTokens,
                output_tokens: update.outputTokens,
                cached_read_tokens: update.cachedReadTokens,
                model: update.model,
                used: update.used,
                size: update.size,
            };
        }
    }

    // ── 关闭 ────────────────────────────────
    /** DELETE 关闭连接（会话保留）；GET 连接随后中止 */
    async close() {
        if (this._getAbort) {
            this._getAbort.abort();
        }
        // GET 流会因 abort 拒绝；先挂上处理器再等 DELETE，
        // 否则拒绝发生在 await DELETE 期间，会成为未处理的拒绝
        const getDone = this._getDone?.then(() => {}, () => {});
        const res = await fetch(this._url, { method: 'DELETE', headers: this._headers() });
        if (res.status !== 204) {
            throw new RpcError(`DELETE 失败: HTTP ${res.status}`);
        }
        await res.body?.cancel();
        if (getDone) {
            await getDone;
        }
    }
}

function deferred() {
    const d = { settled: false };
    d.promise = new Promise((resolve, reject) => {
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

function rejectAfter(ms, what) {
    return new Promise((_, reject) => {
        setTimeout(() => reject(new RpcTimeout(`${what}超过 ${ms}ms`)), ms);
    });
}

function withTimeout(promise, ms, what) {
    return Promise.race([promise, rejectAfter(ms, what)]);
}

/** W3C trace 头，每轮对话换新的 */
export function traceHeaders() {
    const crypto = globalThis.crypto;
    const traceId = crypto.getRandomValues(new Uint8Array(16)).reduce(
        (acc, b) => acc + b.toString(16).padStart(2, '0'),
        '',
    );
    const spanId = crypto.getRandomValues(new Uint8Array(8)).reduce(
        (acc, b) => acc + b.toString(16).padStart(2, '0'),
        '',
    );
    return { traceparent: `00-${traceId}-${spanId}-01`, 'X-Trace-Id': traceId };
}
