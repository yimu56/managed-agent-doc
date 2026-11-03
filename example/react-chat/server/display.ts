/**
 * 服务端共用的展示逻辑：工具调用的简述与输入输出格式化、历史消息合并。
 * 不依赖 SDK，`server/api.ts` 与 `server-direct/api.ts` 都用它。
 */

import type { ArtifactRecord } from '../server-direct/control-plane.ts';
import {
    applyEvent,
    type ChatMessage,
    interruptRunningTools,
    type ToolInfo,
    type ToolStatus,
} from '../src/types.ts';

/** 历史消息事件里用到的字段，与 `DescribeMessageEventList` 出参的 `MessageEventSet` 项同形 */
export interface HistoryEvent {
    Sequence?: number;
    EventType?: string;
    /** 事件发生时间（ISO8601） */
    OccurredAt?: string;
    Message?: {
        Content?: string;
        TokenUsage?: { InputTokens?: number; OutputTokens?: number; TotalTokens?: number };
    };
    ToolCall?: {
        ToolCallId?: string;
        ToolName?: string;
        Status?: string;
        Input?: string;
        Output?: string;
        DurationMs?: number;
    };
}

/** 历史消息里的工具状态是大写枚举，流式通知里是小写，统一成页面的三种状态 */
export const HISTORY_TOOL_STATUS: Record<string, ToolStatus> = {
    PENDING: 'running',
    IN_PROGRESS: 'running',
    SUCCEEDED: 'done',
    FAILED: 'failed',
};
export const STREAM_TOOL_STATUS: Record<string, ToolStatus> = {
    pending: 'running',
    in_progress: 'running',
    completed: 'done',
    failed: 'failed',
};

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
export function describeInput(raw: unknown): Pick<ToolInfo, 'input' | 'detail'> {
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
export function outputText(raw: unknown): string | undefined {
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
 * 把历史事件合并成页面的消息列表。一轮回复可能分成多段 ASSISTANT 事件，中间穿插
 * TOOL 事件，这里把它们合并成一条助手消息。历史里没有思考过程。
 *
 * 产物不在事件日志里（服务端不下发 ARTIFACT 事件），由调用方从产物登记表
 * （`DescribeSessionArtifactList`）取来后按登记时间传入，挂到所在轮次的助手消息上。
 */
export function eventsToMessages(
    events: readonly HistoryEvent[],
    artifacts?: readonly ArtifactRecord[],
): ChatMessage[] {
    const sorted = [...events].sort((a, b) => (a.Sequence ?? 0) - (b.Sequence ?? 0));
    const out: ChatMessage[] = [];
    /** 每条助手消息在 out 里的下标与创建时刻（该轮首个 TOOL / ASSISTANT 事件的时间） */
    const assistantMarks: Array<{ index: number; at: number }> = [];
    const assistant = (at?: string) => {
        const last = out.at(-1);
        if (last?.role === 'assistant') {
            return last;
        }
        const created: ChatMessage = { role: 'assistant', parts: [] };
        out.push(created);
        assistantMarks.push({ index: out.length - 1, at: Date.parse(at ?? '') });
        return created;
    };
    for (const e of sorted) {
        if (e.EventType === 'USER') {
            if (e.Message?.Content) {
                out.push({ role: 'user', parts: [{ kind: 'text', text: e.Message.Content }] });
            }
        } else if (e.EventType === 'ASSISTANT') {
            // 只有一轮收尾的 ASSISTANT 事件带 TokenUsage，数值是整轮累计
            const tokens = e.Message?.TokenUsage;
            if (tokens) {
                assistant(e.OccurredAt).usage = {
                    inputTokens: tokens.InputTokens,
                    outputTokens: tokens.OutputTokens,
                    totalTokens: tokens.TotalTokens,
                };
            }
            if (e.Message?.Content) {
                const msg = assistant(e.OccurredAt);
                // 分段之间补空行，避免两段 Markdown 粘连
                const text =
                    msg.parts.at(-1)?.kind === 'text'
                        ? `\n\n${e.Message.Content}`
                        : e.Message.Content;
                msg.parts = applyEvent(msg.parts, { type: 'text', text });
            }
        } else if (e.ToolCall) {
            const call = e.ToolCall;
            const msg = assistant(e.OccurredAt);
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
    // 产物按登记时间归属：挂到登记时刻之前最近创建的助手消息上。产物登记发生在
    // 工具执行期间，该轮的助手消息此时已创建（首个 TOOL 事件先于登记）。登记时间
    // 缺失、解析不了，或登记早于窗口内所有助手消息（那一轮不在最近 100 条事件的
    // 展示范围里）时跳过——挂不上准确的轮次就宁可不挂，避免产物堆到别的消息上。
    // 失败的产物不展示（点击只会报处理失败）。
    for (const record of artifacts ?? []) {
        if (!record.ArtifactId || record.Status === 'FAILED') {
            continue;
        }
        const created = record.CreatedTime ? Date.parse(record.CreatedTime) : Number.NaN;
        if (Number.isNaN(created)) {
            continue;
        }
        let mark: { index: number; at: number } | undefined;
        for (const candidate of assistantMarks) {
            if (candidate.at <= created) {
                mark = candidate;
            }
        }
        if (!mark) {
            continue;
        }
        const msg = out[mark.index];
        msg.parts = applyEvent(msg.parts, {
            type: 'artifact',
            artifactId: record.ArtifactId,
            // FileName 可能缺失，依次退回文件路径的最后一段、物料 ID
            fileName: record.FileName ?? record.FilePath?.split('/').pop() ?? record.ArtifactId,
            size: record.FileSizeBytes,
        });
    }
    // 页面只在本页没有进行中的一轮时加载历史，历史里的每一轮都已结束。
    // 同一会话正在别的页面运行的情况示例不处理
    for (const m of out) {
        m.parts = interruptRunningTools(m.parts);
    }
    return out;
}
