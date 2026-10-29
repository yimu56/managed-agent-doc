/**
 * `_codebuddy.ai/question`：Agent 的 AskUserQuestion 工具向用户提问。
 *
 * 服务端经 GET 流下发一条带 `id` 的 JSON-RPC 请求：
 *
 * ```json
 * {"id":"1","method":"_codebuddy.ai/question","params":{"sessionId":"…","toolCallId":"…",
 *  "inputType":"question","schema":{"questions":[{"id":"q_0","question":"…","header":"…",
 *  "options":[{"label":"…","description":"…"}],"multiSelect":false}]}}}
 * ```
 *
 * 应答的 result：
 *
 * | 动作 | result |
 * |---|---|
 * | 提交 | `{ outcome: { outcome: 'submitted', data: { answers: { q_0: '…' } } } }` |
 * | 跳过 | `{ outcome: { outcome: 'submitted', data: { answers: { _action: 'skip_question' } } } }` |
 * | 本轮被停止 | `{ outcome: { outcome: 'cancelled', reason: 'user cancelled' } }` |
 *
 * 这个请求只推送一次，不写入事件日志：GET 流恰好在推送时重连，请求就丢了。同一个
 * 工具调用还会以 `tool_call` 通知下发，`rawInput.questions` 里有同样的题目，
 * 见 {@link readQuestionToolCall}。
 */

export const QUESTION_METHOD = '_codebuddy.ai/question';

/** 没有回答的题回传的文本，模型据此知道用户看过这道题但没有作答 */
const UNANSWERED_TEXT = '未回答';

export interface QuestionOption {
    label: string;
    description?: string;
}

/** 一道题。字段与页面的 `QuestionField` 相同 */
export interface QuestionItem {
    /** 作答键：q_0、q_1…… */
    key: string;
    question: string;
    header?: string;
    options: QuestionOption[];
    multiSelect: boolean;
}

export interface QuestionRequest {
    toolCallId?: string;
    questions: QuestionItem[];
}

/** 页面的回答，字段与页面的 `QuestionReply` 相同 */
export type QuestionAnswer =
    | { type: 'submit'; answers: Record<string, string | string[]> }
    | { type: 'skip' };

export type QuestionResult =
    | { outcome: { outcome: 'submitted'; data: { answers: Record<string, string> } } }
    | { outcome: { outcome: 'cancelled'; reason: string } };

export const SKIP_RESULT: QuestionResult = {
    outcome: { outcome: 'submitted', data: { answers: { _action: 'skip_question' } } },
};

export const CANCELLED_RESULT: QuestionResult = {
    outcome: { outcome: 'cancelled', reason: 'user cancelled' },
};

function pickText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object'
        ? (value as Record<string, unknown>)
        : undefined;
}

/**
 * 整理一个选项。题目是模型的原始输出，服务端原样转发：选项可能是纯字符串，也可能
 * 缺 `label`。按 `label → value → description` 取选项文本，都没有时丢弃该选项。
 */
function normalizeOption(raw: unknown): QuestionOption | undefined {
    if (typeof raw === 'string') {
        const label = pickText(raw);
        return label ? { label } : undefined;
    }
    const o = asRecord(raw);
    if (!o) {
        return undefined;
    }
    const label = pickText(o.label) ?? pickText(o.value) ?? pickText(o.description);
    if (!label) {
        return undefined;
    }
    const description = pickText(o.description);
    return description && description !== label ? { label, description } : { label };
}

/** 整理一道题。作答键固定为 `q_${index}`，服务端据此把答案对应回题目 */
function normalizeQuestion(raw: unknown, index: number): QuestionItem {
    const q = asRecord(raw) ?? {};
    const header = pickText(q.header);
    // 模型常把 options 写成 answers
    const rawOptions = q.options ?? q.answers;
    const options = Array.isArray(rawOptions)
        ? rawOptions.map(normalizeOption).filter((o): o is QuestionOption => o !== undefined)
        : [];
    const item: QuestionItem = {
        key: `q_${index}`,
        question: pickText(q.question) ?? header ?? `Q${index + 1}`,
        options,
        multiSelect: q.multiSelect === true,
    };
    if (header) {
        item.header = header;
    }
    return item;
}

/** 提问请求的 params（题目在 `schema.questions`），或 `tool_call` 的题目（在 `questions`） */
export function parseQuestionRequest(params: Record<string, unknown>): QuestionRequest {
    const raw = asRecord(params.schema)?.questions ?? params.questions;
    const questions = Array.isArray(raw) ? raw.map(normalizeQuestion) : [];
    const toolCallId = pickText(params.toolCallId);
    return toolCallId ? { toolCallId, questions } : { questions };
}

/** 一道题的回答 → 回传的字符串。多选的多个值用 `, ` 连接 */
function answerText(item: QuestionItem, value: string | string[] | undefined): string {
    if (value === undefined) {
        return UNANSWERED_TEXT;
    }
    const values = typeof value === 'string' ? [value] : value;
    if (!item.multiSelect && values.length > 1) {
        throw new Error(`第 ${item.key} 题是单选题，收到了 ${values.length} 个回答`);
    }
    const texts = values.map((v) => v.trim()).filter((v) => v !== '');
    return texts.length > 0 ? texts.join(', ') : UNANSWERED_TEXT;
}

/** 页面的回答 → 应答 result。回答里有不存在的题、单选题给了多个值时报错 */
export function buildQuestionResult(
    request: QuestionRequest,
    answer: QuestionAnswer,
): QuestionResult {
    if (answer.type === 'skip') {
        return SKIP_RESULT;
    }
    const known = new Set(request.questions.map((q) => q.key));
    const unknown = Object.keys(answer.answers).filter((k) => !known.has(k));
    if (unknown.length > 0) {
        throw new Error(`回答里有不存在的题：${unknown.join(', ')}`);
    }
    const answers: Record<string, string> = {};
    for (const item of request.questions) {
        answers[item.key] = answerText(item, answer.answers[item.key]);
    }
    return { outcome: { outcome: 'submitted', data: { answers } } };
}

/** `session/update` 里一次工具调用的进展，只含提问请求丢失时作答需要的信息 */
export interface QuestionToolCall {
    toolCallId: string;
    /** 状态不是 `pending` / `in_progress`：服务端不再等回答 */
    finished: boolean;
    /** AskUserQuestion 的题目（`rawInput.questions`）；只在未结束时给出 */
    questions?: unknown[];
}

/** 工具名在 `_meta['codebuddy.ai'].toolName`（sandbox-proxy）或 `_meta['codebuddy.ai/toolName']`（lamp） */
function metaToolName(meta: unknown): string | undefined {
    const m = asRecord(meta);
    if (!m) {
        return undefined;
    }
    return pickText(asRecord(m['codebuddy.ai'])?.toolName) ?? pickText(m['codebuddy.ai/toolName']);
}

/** 去掉 MCP 的 `mcp__<server>__` 前缀，只比较字母与数字 */
function isAskUserQuestion(name: string): boolean {
    const bare = name.replace(/^mcp__.+?__/, '');
    return bare.toLowerCase().replace(/[^a-z0-9]/g, '') === 'askuserquestion';
}

/**
 * 读取 `session/update` params 里的工具调用进展。不是 `tool_call` /
 * `tool_call_update`、是历史回放帧、没有 `toolCallId`、未结束且不是
 * AskUserQuestion 时返回 undefined。已结束的工具调用不判断工具名：服务端可能先发
 * 只带 `toolCallId` 与状态的结束帧。
 */
export function readQuestionToolCall(
    params: Record<string, unknown>,
): QuestionToolCall | undefined {
    if (asRecord(asRecord(params._meta)?.['codebuddy.ai'])?.mode === 'history') {
        return undefined;
    }
    const update = asRecord(params.update);
    const kind = update?.sessionUpdate;
    if (!update || (kind !== 'tool_call' && kind !== 'tool_call_update')) {
        return undefined;
    }
    const toolCallId = pickText(update.toolCallId);
    if (!toolCallId) {
        return undefined;
    }
    const status = update.status;
    if (typeof status === 'string' && status !== 'pending' && status !== 'in_progress') {
        return { toolCallId, finished: true };
    }
    const name = metaToolName(params._meta) ?? metaToolName(update._meta);
    if (!name || !isAskUserQuestion(name)) {
        return undefined;
    }
    const questions = asRecord(update.rawInput)?.questions;
    return Array.isArray(questions) && questions.length > 0
        ? { toolCallId, finished: false, questions }
        : { toolCallId, finished: false };
}
