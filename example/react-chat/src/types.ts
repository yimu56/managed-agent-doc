/** 页面与本地服务共用的消息结构。 */

/** `interrupted`：本轮已结束（停止、出错），工具调用却没有收到结束状态 */
export type ToolStatus = 'running' | 'done' | 'failed' | 'interrupted';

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
    /** AskUserQuestion 工具等待用户回答时存在，回答完或本轮结束后清除 */
    question?: PendingQuestion;
}

/** Agent 提问里的一道题，字段同 SDK 的 `QuestionItem` */
export interface QuestionField {
    /** 作答键：q_0、q_1…… */
    key: string;
    question: string;
    header?: string;
    options: { label: string; description?: string }[];
    multiSelect: boolean;
}

/** 等待用户回答的一次提问 */
export interface PendingQuestion {
    /** 本地服务分配的编号，作答时带上 */
    requestId: string;
    questions: QuestionField[];
}

/** 页面提交给本地服务的回答，字段同 SDK 的 `QuestionAnswer` */
export type QuestionReply =
    | { type: 'submit'; answers: Record<string, string | string[]> }
    | { type: 'skip' };

/**
 * 会话产物：Agent 在沙箱里输出并登记的文件（如 PresentFiles 展示的文件）。
 * 点击卡片时用 `artifactId` 向服务端换一个短期有效的预签名下载地址。
 */
export interface ArtifactInfo {
    /** 登记后的物料 ID（UUIDv7） */
    artifactId: string;
    fileName: string;
    /** 文件大小（字节），可能缺失 */
    size?: number;
}

/** 一条助手消息由多个片段按到达顺序组成 */
export type Part =
    | { kind: 'text'; text: string }
    | { kind: 'thought'; text: string }
    | ({ kind: 'tool' } & ToolInfo)
    | ({ kind: 'artifact' } & ArtifactInfo);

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
    /** 会话产物登记完成，挂成本轮消息里的产物卡片 */
    | ({ type: 'artifact' } & ArtifactInfo)
    /** 收到 usage_update 通知：一轮里可能有多次，每次是最新值 */
    | ({ type: 'usage' } & Usage)
    /** Agent 向用户提问，挂到 toolCallId 对应的工具调用上 */
    | ({ type: 'question'; toolCallId?: string } & PendingQuestion)
    /** 提问结束：已回答、已跳过或本轮已结束 */
    | { type: 'question_end'; requestId: string }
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
    if (event.type === 'question') {
        const { type: _, toolCallId, ...question } = event;
        // 提问可能比 tool_call 通知先到，这时先建一个工具调用，后续通知按 id 合并进来
        const id = toolCallId ?? question.requestId;
        const index = parts.findIndex((p) => p.kind === 'tool' && p.id === id);
        if (index < 0) {
            return [
                ...parts,
                { kind: 'tool', id, title: 'AskUserQuestion', status: 'running', question },
            ];
        }
        return parts.map((p, i) => (i === index ? { ...p, question } : p));
    }
    if (event.type === 'question_end') {
        return parts.map((p) =>
            p.kind === 'tool' && p.question?.requestId === event.requestId
                ? { ...p, question: undefined }
                : p,
        );
    }
    if (event.type === 'artifact') {
        // 同一个产物可能重复通知，按 artifactId 去重
        const seen = parts.some((p) => p.kind === 'artifact' && p.artifactId === event.artifactId);
        if (seen) {
            return parts;
        }
        const { type: _, ...artifact } = event;
        return [...parts, { kind: 'artifact', ...artifact }];
    }
    return parts;
}

/**
 * 本轮结束后把仍在运行的工具调用标为已中断。停止生成时服务端不再为没做完的工具调用
 * 发结束状态，历史记录里它们也停在 PENDING / IN_PROGRESS。
 */
export function interruptRunningTools(parts: Part[]): Part[] {
    return parts.map((p) =>
        p.kind === 'tool' && (p.status ?? 'running') === 'running'
            ? { ...p, status: 'interrupted', question: undefined }
            : p,
    );
}
