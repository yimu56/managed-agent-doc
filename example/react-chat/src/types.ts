/** 页面与本地服务共用的消息结构。 */

export type ToolStatus = 'running' | 'done' | 'failed';

/** 工具调用的展示信息。除 id 外都可能缺失，流式更新时逐步补齐 */
export interface ToolInfo {
    id: string;
    /** 工具名，如 Bash、Read */
    title?: string;
    status?: ToolStatus;
    /** 一句话简述，取自输入里的命令、文件路径、查询词等 */
    detail?: string;
    /** 输入参数，已格式化为 JSON 文本 */
    input?: string;
    /** 输出文本 */
    output?: string;
    durationMs?: number;
}

/** 一条助手消息由多个片段按到达顺序组成 */
export type Part =
    | { kind: 'text'; text: string }
    | { kind: 'thought'; text: string }
    | ({ kind: 'tool' } & ToolInfo);

export interface ChatMessage {
    role: 'user' | 'assistant';
    parts: Part[];
    /** 被拒、出错、已停止等提示 */
    note?: string;
    /** 这一轮的 token 用量，显示在助手气泡底部 */
    usage?: Usage;
    traceId?: string;
}

/** token 用量。字段都可能缺失，服务端按需下发 */
export interface Usage {
    /** 本轮合计。只有历史消息给这个值 */
    totalTokens?: number;
    /** 当前上下文已占用的 token（累计视角，不是本轮消耗） */
    used?: number;
    /** 上下文窗口总大小 */
    size?: number;
    /** 本轮输入 / 输出 */
    inputTokens?: number;
    outputTokens?: number;
    /** 缓存读 / 写命中 */
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    /** 实际使用的模型 */
    model?: string;
}

export interface TurnInfo {
    stopReason: string;
    traceId?: string;
    usage?: Usage;
    refusal?: { details?: string; requestId?: string };
}

/** 本地服务推给页面的 SSE 事件 */
export type StreamEvent =
    | { type: 'text'; text: string }
    | { type: 'thought'; text: string }
    /** 工具调用开始或状态变化；更新时只带变化的字段 */
    | ({ type: 'tool' } & ToolInfo)
    /** 收到 usage_update 通知：一轮里可能有多次，每次是最新值 */
    | ({ type: 'usage' } & Usage)
    | ({ type: 'done' } & TurnInfo)
    | { type: 'error'; message: string; requestId?: string };

/** 合并用量：新值里缺失的字段沿用旧值。一轮里会收到多次 usage_update */
export function mergeUsage(prev: Usage | undefined, next: Usage): Usage {
    const defined = Object.entries(next).filter(([, v]) => v !== undefined);
    return { ...prev, ...Object.fromEntries(defined) };
}

/** 把一个流式事件合并进助手消息的片段列表，历史消息也复用它 */
export function applyEvent(parts: Part[], event: StreamEvent): Part[] {
    if (event.type === 'text' || event.type === 'thought') {
        const last = parts.at(-1);
        if (last?.kind === event.type) {
            return [...parts.slice(0, -1), { ...last, text: last.text + event.text }];
        }
        return [...parts, { kind: event.type, text: event.text }];
    }
    if (event.type === 'tool') {
        const { type: _, ...info } = event;
        // 更新事件里缺失的字段不能覆盖已有值
        const changed: ToolInfo = {
            ...(Object.fromEntries(
                Object.entries(info).filter(([, v]) => v !== undefined && v !== ''),
            ) as Partial<ToolInfo>),
            id: event.id,
        };
        const index = parts.findIndex((p) => p.kind === 'tool' && p.id === event.id);
        if (index < 0) {
            return [...parts, { kind: 'tool', status: 'running', ...changed }];
        }
        return parts.map((p, i) => (i === index ? { ...p, ...changed } : p));
    }
    return parts;
}
