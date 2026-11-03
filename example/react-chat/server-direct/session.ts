/**
 * 会话的数据面：管理 ACP 连接，按顺序执行每一轮 prompt，处理 Agent 的提问。
 * 与控制面后端无关，云 API 与 OpenAPI 共用。
 */
import { randomBytes } from 'node:crypto';
import type { TurnInfo, Usage } from '../src/types.ts';
import { AcpConnection, acpUrl, type Log } from './acp.ts';
import { ARTIFACT_METHOD, type ArtifactNotice, parseArtifactNotification } from './artifact.ts';
import type { ControlPlane } from './control-plane.ts';
import { AbortError, AcpProtocolError, RpcError } from './errors.ts';
import {
    buildQuestionResult,
    CANCELLED_RESULT,
    parseQuestionRequest,
    QUESTION_METHOD,
    type QuestionAnswer,
    type QuestionRequest,
    type QuestionResult,
    readQuestionToolCall,
    SKIP_RESULT,
} from './question.ts';
import type { TokenCache } from './token.ts';

/** 收到 AskUserQuestion 的 tool_call 后，等提问请求的时间；超时按请求丢失处理 */
const QUESTION_FALLBACK_DELAY_MS = 1500;
/** 服务端放拒绝原因的 `_meta` 键 */
const REFUSAL_META_KEY = 'codebuddy.ai/errorMessage';

/** `session/update` 通知的 params */
export interface SessionUpdateParams {
    sessionId: string;
    update: Record<string, unknown>;
    _meta?: Record<string, unknown>;
}

export interface PromptOpts {
    /** 连接器的动态 API Key，放进 `session/prompt` 的 `_meta["X-MCP-Key"]` */
    mcpKey?: Record<string, unknown>;
    /** 中止时向服务端发 `session/cancel`，本轮以 `AbortError` 结束，连接随之关闭 */
    signal: AbortSignal;
    onUpdate: (params: SessionUpdateParams) => void;
    /** 产物登记完成（`_codebuddy.ai/artifact` 通知），挂成本轮消息的产物卡片 */
    onArtifact: (notice: ArtifactNotice) => void;
    /** 向页面提问；`signal` 在本轮结束或被停止时中止 */
    onQuestion: (request: QuestionRequest, signal: AbortSignal) => Promise<QuestionAnswer>;
}

export interface PromptResult extends TurnInfo {
    traceId: string;
}

interface PromptRpcResult {
    stopReason?: unknown;
    usage?: Record<string, unknown> | null;
    _meta?: Record<string, unknown> | null;
}

function num(value: unknown): number | undefined {
    return typeof value === 'number' ? value : undefined;
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value ? value : undefined;
}

/** 每轮一个 W3C trace：traceId 32 位、spanId 16 位小写十六进制 */
function createTrace(): { traceId: string; traceparent: string } {
    const traceId = randomBytes(16).toString('hex');
    return { traceId, traceparent: `00-${traceId}-${randomBytes(8).toString('hex')}-01` };
}

/** prompt 结果的 usage：`model` 等是服务端扩展字段 */
function pickUsage(usage: Record<string, unknown> | null | undefined): Usage | undefined {
    if (!usage) {
        return undefined;
    }
    return {
        totalTokens: num(usage.totalTokens),
        inputTokens: num(usage.inputTokens),
        outputTokens: num(usage.outputTokens),
        cachedReadTokens: num(usage.cachedReadTokens),
        cachedWriteTokens: num(usage.cachedWriteTokens),
        model: str(usage.model),
    };
}

/**
 * 拒绝原因。值是一个 JSON 字符串：
 * `{"code":-32003,"message":"…","data":{"category":"rate_limit","details":"…","requestId":"…"}}`。
 * `message` 是 `details` 的精简版，`details` 缺失时用它。
 */
function parseRefusal(
    meta: Record<string, unknown> | null | undefined,
): TurnInfo['refusal'] | undefined {
    const raw = meta?.[REFUSAL_META_KEY];
    if (raw === undefined || raw === null) {
        return undefined;
    }
    const payload = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
        message?: unknown;
        data?: { details?: unknown; requestId?: unknown } | null;
    };
    return {
        details: str(payload.data?.details) ?? str(payload.message),
        requestId: str(payload.data?.requestId),
    };
}

/** 进行中的一轮：提问的作答、提问请求丢失时的补救、停止 */
class Turn {
    /** 本轮结束或被停止时中止 */
    private readonly _abort = new AbortController();
    /** 本轮被停止时以停止原因拒绝 */
    readonly stopped: Promise<never>;
    private _rejectStopped!: (err: unknown) => void;
    /** 停止本轮时发出的 `session/cancel` */
    cancelSent?: Promise<void>;
    /** 正在作答的提问与正在发送的应答 */
    private readonly _pending = new Set<Promise<unknown>>();
    /** 按 toolCallId 登记的作答：同一个工具调用只问页面一次 */
    private readonly _questions = new Map<
        string,
        { answering: Promise<QuestionResult>; requested: boolean }
    >();
    private readonly _finishedTools = new Set<string>();
    private readonly _timers = new Map<string, ReturnType<typeof setTimeout>>();

    constructor(
        private readonly _conn: AcpConnection,
        private readonly _sessionId: string,
        private readonly _opts: PromptOpts,
        private readonly _log: Log,
    ) {
        this.stopped = new Promise<never>((_resolve, reject) => {
            this._rejectStopped = reject;
        });
        // 本轮正常结束时不会拒绝；只防止被报成未处理的拒绝
        this.stopped.catch(() => {});
        this._abort.signal.addEventListener(
            'abort',
            () => {
                for (const timer of this._timers.values()) {
                    clearTimeout(timer);
                }
                this._timers.clear();
            },
            { once: true },
        );
    }

    /** 停止本轮：向服务端发 `session/cancel`，`stopped` 以 `err` 拒绝。只生效一次 */
    stop(err: unknown): void {
        if (this.cancelSent) {
            return;
        }
        this._abort.abort();
        this.cancelSent = this._conn
            .notify('session/cancel', { sessionId: this._sessionId })
            .catch((cancelErr: unknown) => {
                // 连接已经失效时发不出去；随后连接会被关闭
                this._log('warn', `session/cancel 发送失败：${(cancelErr as Error).message}`);
            });
        this._rejectStopped(err);
    }

    /** 结束本轮：未答完的提问以 cancelled 应答，等应答交给连接 */
    async end(): Promise<void> {
        this._abort.abort();
        await Promise.all(this._pending);
    }

    onUpdate(params: SessionUpdateParams): void {
        this._watchQuestionTool(params);
        this._opts.onUpdate(params);
    }

    /** 产物登记完成：交给页面挂卡片 */
    onArtifact(notice: ArtifactNotice): void {
        this._opts.onArtifact(notice);
    }

    /** 回答 `_codebuddy.ai/question` 请求 */
    answerRequest(params: Record<string, unknown>): Promise<QuestionResult> {
        const request = parseQuestionRequest(params);
        const id = request.toolCallId;
        let entry = id === undefined ? undefined : this._questions.get(id);
        if (entry) {
            // 已按 tool_call 作答，或服务端重发了请求：用同一个回答应答
            entry.requested = true;
        } else {
            entry = { answering: this._start(request), requested: true };
            if (id !== undefined) {
                this._questions.set(id, entry);
                clearTimeout(this._timers.get(id));
                this._timers.delete(id);
            }
        }
        return this._track(entry.answering);
    }

    private _start(request: QuestionRequest): Promise<QuestionResult> {
        if (this._abort.signal.aborted) {
            return Promise.resolve(CANCELLED_RESULT);
        }
        return this._ask(request);
    }

    /** 向页面提问，与本轮结束竞争：本轮先结束则应答 cancelled */
    private async _ask(request: QuestionRequest): Promise<QuestionResult> {
        const signal = this._abort.signal;
        const ended = new Promise<'ended'>((resolve) => {
            signal.addEventListener('abort', () => resolve('ended'), { once: true });
        });
        const settled = new Promise<QuestionAnswer>((resolve) =>
            resolve(this._opts.onQuestion(request, signal)),
        ).then(
            (answer) => ({ answer }),
            (error: unknown) => ({ error }),
        );
        const outcome = await Promise.race([settled, ended]);
        if (outcome === 'ended' || signal.aborted) {
            return CANCELLED_RESULT;
        }
        try {
            if ('error' in outcome) {
                throw outcome.error;
            }
            return buildQuestionResult(request, outcome.answer);
        } catch (err) {
            // 回答不合法：停止本轮，prompt 以该错误结束
            this._log('warn', `提问作答失败：${(err as Error).message}`);
            this.stop(err);
            return CANCELLED_RESULT;
        }
    }

    /**
     * 观察 AskUserQuestion 的 tool_call：等待提问请求 {@link QUESTION_FALLBACK_DELAY_MS}，
     * 没等到就用 `rawInput.questions` 提问，并以 toolCallId 作为 JSON-RPC id 应答。
     * 服务端收到 id 对不上的应答时，若只有一个提问在等待，就把应答交给它。
     */
    private _watchQuestionTool(params: SessionUpdateParams): void {
        if (this._abort.signal.aborted) {
            return;
        }
        const call = readQuestionToolCall(params as unknown as Record<string, unknown>);
        if (!call) {
            return;
        }
        const { toolCallId } = call;
        if (call.finished) {
            this._finishedTools.add(toolCallId);
            clearTimeout(this._timers.get(toolCallId));
            this._timers.delete(toolCallId);
            return;
        }
        const questions = call.questions;
        if (
            !questions ||
            this._questions.has(toolCallId) ||
            this._timers.has(toolCallId) ||
            this._finishedTools.has(toolCallId)
        ) {
            return;
        }
        const timer = setTimeout(() => {
            this._timers.delete(toolCallId);
            this._answerFromToolCall(toolCallId, questions);
        }, QUESTION_FALLBACK_DELAY_MS);
        this._timers.set(toolCallId, timer);
    }

    private _answerFromToolCall(toolCallId: string, questions: unknown[]): void {
        if (this._questions.has(toolCallId) || this._finishedTools.has(toolCallId)) {
            return;
        }
        this._log(
            'debug',
            `${QUESTION_FALLBACK_DELAY_MS}ms 内没有收到提问请求，按 tool_call ${toolCallId} 作答`,
        );
        const request = parseQuestionRequest({ toolCallId, questions });
        const entry = { answering: this._start(request), requested: false };
        this._questions.set(toolCallId, entry);
        const replying = entry.answering
            .then(async (result) => {
                // 等待期间收到了真实的提问请求：由它的应答送达，这里不再发
                if (!entry.requested) {
                    await this._conn.respond(toolCallId, result);
                }
            })
            .catch((err: unknown) => {
                // 回答没送到时 Agent 会一直等下去，停止本轮并报出错误
                if (!this._abort.signal.aborted) {
                    this.stop(err);
                }
            });
        void this._track(replying);
    }

    private async _track<T>(work: Promise<T>): Promise<T> {
        this._pending.add(work);
        try {
            return await work;
        } finally {
            this._pending.delete(work);
        }
    }
}

export interface ChatSessionDeps {
    sessionId: string;
    controlPlane: ControlPlane;
    tokens: TokenCache;
    log: Log;
}

/** 一个会话的数据面：连接在多轮之间复用，失效后下一轮重新建立 */
export class ChatSession {
    readonly sessionId: string;
    private _conn?: AcpConnection;
    private _turn?: Turn;
    /** 同一会话的 prompt 按顺序执行（ACP 不允许同一会话并发 prompt） */
    private _tail: Promise<void> = Promise.resolve();

    constructor(private readonly _deps: ChatSessionDeps) {
        this.sessionId = _deps.sessionId;
    }

    async prompt(text: string, opts: PromptOpts): Promise<PromptResult> {
        const previous = this._tail;
        let release!: () => void;
        this._tail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await this._prompt(text, opts);
        } finally {
            release();
        }
    }

    /** 停止当前一轮；之后服务端回的 stopReason 可能是 cancelled 也可能是 end_turn */
    async cancel(): Promise<void> {
        const conn = this._conn;
        if (!conn || conn.closed) {
            return;
        }
        await conn.notify('session/cancel', { sessionId: this.sessionId });
    }

    private async _connection(turnHeaders: Record<string, string>): Promise<AcpConnection> {
        if (this._conn && !this._conn.closed) {
            return this._conn;
        }
        // 接入点以服务端当前数据为准，每次建立连接都重新查
        const info = await this._deps.controlPlane.describeSession(this.sessionId);
        const { tokens, log } = this._deps;
        this._conn = await AcpConnection.open({
            url: acpUrl(info.EndpointSet),
            sessionId: this.sessionId,
            getToken: () => tokens.get(),
            invalidateToken: () => tokens.invalidate(),
            turnHeaders,
            onRequest: (method, params) => this._onRequest(method, params),
            onNotification: (method, params) => this._onNotification(method, params),
            log,
        });
        return this._conn;
    }

    private async _onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
        switch (method) {
            case QUESTION_METHOD:
                return this._turn ? this._turn.answerRequest(params) : SKIP_RESULT;
            case 'session/request_permission':
                // 没有本地权限确认界面，以「已取消」收尾对应的工具调用
                return { outcome: { outcome: 'cancelled' } };
            default:
                throw new RpcError(-32601, `Method not found: ${method}`);
        }
    }

    private _onNotification(method: string, params: Record<string, unknown>): void {
        if (method === ARTIFACT_METHOD) {
            // 历史回放与残缺帧解析为 undefined，静默忽略；产物只在所属轮次进行中才有意义
            const notice = parseArtifactNotification(params);
            if (notice) {
                this._turn?.onArtifact(notice);
            }
            return;
        }
        if (method !== 'session/update') {
            // session/endTurn、_codebuddy.ai/* 等扩展通知
            this._deps.log('debug', `ignore notification ${method}`);
            return;
        }
        if (params.sessionId !== this.sessionId) {
            throw new AcpProtocolError(
                `收到其他会话的通知：${String(params.sessionId)}（当前 ${this.sessionId}）`,
            );
        }
        // 没有进行中的一轮：session/load 时的历史回放，或两轮之间的通知
        this._turn?.onUpdate(params as unknown as SessionUpdateParams);
    }

    private async _prompt(text: string, opts: PromptOpts): Promise<PromptResult> {
        if (opts.signal.aborted) {
            throw new AbortError();
        }
        const { traceId, traceparent } = createTrace();
        const turnHeaders = { traceparent, 'X-Trace-Id': traceId };
        const conn = await this._connection(turnHeaders);
        if (opts.signal.aborted) {
            throw new AbortError();
        }
        conn.setTurnHeaders(turnHeaders);
        const turn = new Turn(conn, this.sessionId, opts, this._deps.log);
        this._turn = turn;
        const onAbort = () => turn.stop(new AbortError());
        opts.signal.addEventListener('abort', onAbort, { once: true });
        const params: Record<string, unknown> = {
            sessionId: this.sessionId,
            prompt: [{ type: 'text', text }],
        };
        if (opts.mcpKey !== undefined) {
            params._meta = { 'X-MCP-Key': opts.mcpKey };
        }
        try {
            const result = (await Promise.race([
                conn.request('session/prompt', params),
                turn.stopped,
            ])) as PromptRpcResult;
            if (typeof result?.stopReason !== 'string') {
                throw new AcpProtocolError('session/prompt 的结果缺少 stopReason');
            }
            return {
                stopReason: result.stopReason,
                usage: pickUsage(result.usage),
                refusal: parseRefusal(result._meta),
                traceId,
            };
        } catch (err) {
            if (turn.cancelSent) {
                // 原来的 prompt 请求可能还占着连接：等 session/cancel 与提问的应答发完，
                // 关闭连接，下一轮重新建立
                await turn.cancelSent;
                await turn.end();
                await conn.drain();
                await conn.close();
            }
            throw err;
        } finally {
            await turn.end();
            if (this._turn === turn) {
                this._turn = undefined;
            }
            opts.signal.removeEventListener('abort', onAbort);
            conn.setTurnHeaders(undefined);
        }
    }
}
