import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
    api,
    type Backend,
    type Credentials,
    credentialsFilled,
    downloadArtifact,
    type Item,
    loadCredentials,
    setCredentials,
    streamPrompt,
} from './api';
import {
    type ArtifactInfo,
    applyEvent,
    type ChatMessage,
    interruptRunningTools,
    mergeUsage,
    type Part,
    type PendingQuestion,
    type QuestionField,
    type QuestionReply,
    type StreamEvent,
    type ToolInfo,
    type ToolStatus,
} from './types';

/** 回答一次提问，失败时抛出错误 */
type AnswerFn = (requestId: string, reply: QuestionReply) => Promise<void>;

const fmt = (n: number) => n.toLocaleString('zh-CN');

/** 文件大小：不足 1 KB 按字节显示，之后按 KB / MB */
function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 产物卡片：文件名 + 大小，点击换预签名地址下载 */
function ArtifactCard({
    artifact,
    onDownload,
}: {
    artifact: ArtifactInfo;
    onDownload: (artifact: ArtifactInfo) => void;
}) {
    return (
        <button
            type="button"
            className="artifact"
            onClick={() => onDownload(artifact)}
            title="点击下载"
        >
            <span className="artifact-icon">⇩</span>
            <span className="artifact-name">{artifact.fileName}</span>
            {artifact.size !== undefined && (
                <span className="artifact-size">{formatBytes(artifact.size)}</span>
            )}
        </button>
    );
}

/** 助手气泡底部：本轮 token 消耗、上下文水位、模型、traceId。没有的字段不显示 */
function MessageFooter({ message: m }: { message: ChatMessage }) {
    const u = m.usage ?? {};
    const items: string[] = [];
    if (u.inputTokens !== undefined || u.outputTokens !== undefined) {
        items.push(`输入 ${fmt(u.inputTokens ?? 0)} · 输出 ${fmt(u.outputTokens ?? 0)}`);
    } else if (u.totalTokens !== undefined) {
        items.push(`共 ${fmt(u.totalTokens)} tokens`);
    }
    if (u.cachedReadTokens || u.cachedWriteTokens) {
        items.push(`缓存读 ${fmt(u.cachedReadTokens ?? 0)} · 写 ${fmt(u.cachedWriteTokens ?? 0)}`);
    }
    if (u.used !== undefined && u.size) {
        const pct = Math.round((u.used / u.size) * 100);
        items.push(`上下文 ${fmt(u.used)} / ${fmt(u.size)}（${pct}%）`);
    }
    if (u.model) {
        items.push(u.model);
    }
    if (items.length === 0 && !m.traceId) {
        return null;
    }
    return (
        <div className="message-footer">
            {items.join(' · ')}
            {m.traceId && (
                <span className="trace" title={`traceId ${m.traceId}`}>
                    trace {m.traceId.slice(0, 8)}
                </span>
            )}
        </div>
    );
}

const TOOL_ICON: Record<ToolStatus, string> = {
    running: '⋯',
    done: '✓',
    failed: '✗',
    interrupted: '■',
};

function formatDuration(ms: number): string {
    return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 一道题的作答状态：勾选的选项与自己填写的内容 */
interface FieldState {
    picked: string[];
    custom: string;
}

const EMPTY_FIELD: FieldState = { picked: [], custom: '' };

/** 单选题取自己填写的内容或勾选的那一项；多选题两者都带上。都没有时不传，SDK 回传「未回答」 */
function fieldAnswer(field: QuestionField, state: FieldState): string | string[] | undefined {
    const custom = state.custom.trim();
    if (field.multiSelect) {
        const values = custom ? [...state.picked, custom] : state.picked;
        return values.length > 0 ? values : undefined;
    }
    return custom || state.picked[0];
}

/** AskUserQuestion 的提问表单：每道题可以勾选选项，也可以自己填写 */
function QuestionForm({ question, onAnswer }: { question: PendingQuestion; onAnswer: AnswerFn }) {
    const [fields, setFields] = useState<Record<string, FieldState>>({});
    const [sending, setSending] = useState(false);
    const stateOf = (key: string): FieldState => fields[key] ?? EMPTY_FIELD;
    const update = (key: string, patch: Partial<FieldState>) =>
        setFields((all) => ({ ...all, [key]: { ...(all[key] ?? EMPTY_FIELD), ...patch } }));

    function toggle(field: QuestionField, label: string) {
        const { picked } = stateOf(field.key);
        if (!field.multiSelect) {
            update(field.key, { picked: [label], custom: '' });
        } else {
            update(field.key, {
                picked: picked.includes(label)
                    ? picked.filter((p) => p !== label)
                    : [...picked, label],
            });
        }
    }

    async function reply(r: QuestionReply) {
        setSending(true);
        try {
            await onAnswer(question.requestId, r);
        } finally {
            setSending(false);
        }
    }

    function submit() {
        const answers: Record<string, string | string[]> = {};
        for (const field of question.questions) {
            const answer = fieldAnswer(field, stateOf(field.key));
            if (answer !== undefined) {
                answers[field.key] = answer;
            }
        }
        reply({ type: 'submit', answers });
    }

    return (
        <div className="question-form">
            {question.questions.map((field) => {
                const state = stateOf(field.key);
                return (
                    <fieldset key={field.key} disabled={sending}>
                        <legend>
                            {field.header && (
                                <span className="question-header">{field.header}</span>
                            )}
                            {field.question}
                            {field.multiSelect && <span className="question-hint">（可多选）</span>}
                        </legend>
                        {field.options.map((option) => (
                            <label key={option.label} className="question-option">
                                <input
                                    type={field.multiSelect ? 'checkbox' : 'radio'}
                                    name={`${question.requestId}-${field.key}`}
                                    checked={state.picked.includes(option.label)}
                                    onChange={() => toggle(field, option.label)}
                                />
                                <span>{option.label}</span>
                                {option.description && (
                                    <span className="question-desc">{option.description}</span>
                                )}
                            </label>
                        ))}
                        <input
                            className="question-custom"
                            placeholder={field.options.length > 0 ? '其他，自己填写' : '填写回答'}
                            value={state.custom}
                            onChange={(e) =>
                                update(field.key, {
                                    custom: e.target.value,
                                    // 单选题填写内容后取消勾选，避免两个回答并存
                                    ...(field.multiSelect ? {} : { picked: [] }),
                                })
                            }
                        />
                    </fieldset>
                );
            })}
            <div className="question-actions">
                <button type="button" onClick={submit} disabled={sending}>
                    提交
                </button>
                <button type="button" onClick={() => reply({ type: 'skip' })} disabled={sending}>
                    跳过
                </button>
            </div>
        </div>
    );
}

/** 工具调用：折叠时一行显示状态、工具名、简述、耗时；展开看输入与输出 */
function ToolCall({ tool, onAnswer }: { tool: ToolInfo; onAnswer: AnswerFn }) {
    const status = tool.status ?? 'running';
    return (
        <>
            <ToolDetails tool={tool} status={status} />
            {tool.question && <QuestionForm question={tool.question} onAnswer={onAnswer} />}
        </>
    );
}

function ToolDetails({ tool, status }: { tool: ToolInfo; status: ToolStatus }) {
    return (
        <details className={`tool ${status}`}>
            <summary>
                <span className="tool-icon">{TOOL_ICON[status]}</span>
                <span className="tool-title">{tool.title || '工具调用'}</span>
                {tool.detail && <span className="tool-detail">{tool.detail}</span>}
                {tool.durationMs !== undefined && (
                    <span className="tool-duration">{formatDuration(tool.durationMs)}</span>
                )}
            </summary>
            <div className="tool-body">
                {!tool.input && !tool.output && <p className="tool-empty">暂无详细信息</p>}
                {tool.input && (
                    <>
                        <div className="tool-label">输入</div>
                        <pre>{tool.input}</pre>
                    </>
                )}
                {tool.output && (
                    <>
                        <div className="tool-label">输出</div>
                        <pre>{tool.output}</pre>
                    </>
                )}
            </div>
        </details>
    );
}

function MessagePart({
    part,
    onAnswer,
    onArtifact,
}: {
    part: Part;
    onAnswer: AnswerFn;
    onArtifact: (artifact: ArtifactInfo) => void;
}) {
    switch (part.kind) {
        case 'text':
            // react-markdown 默认不渲染原始 HTML，回复内容可以直接交给它
            return <Markdown remarkPlugins={[remarkGfm]}>{part.text}</Markdown>;
        case 'thought':
            return (
                <details className="thought">
                    <summary>思考过程</summary>
                    <div>{part.text}</div>
                </details>
            );
        case 'tool':
            return <ToolCall tool={part} onAnswer={onAnswer} />;
        case 'artifact':
            return <ArtifactCard artifact={part} onDownload={onArtifact} />;
    }
}

/** 产物片段的类型收窄。 */
function isArtifactPart(part: Part): part is Part & { kind: 'artifact' } {
    return part.kind === 'artifact';
}

/**
 * 助手消息的内容：正文片段在上，产物卡片固定在底部（与控制台一致）。
 *
 * 产物帧到达时正文往往还在继续输出，若按到达顺序插在正文流里，卡片的位置会
 * 随流式漂移；单独渲染在底部后位置稳定，历史恢复的片段顺序也因此不影响展示。
 */
function AssistantContent({
    parts,
    onAnswer,
    onArtifact,
}: {
    parts: Part[];
    onAnswer: AnswerFn;
    onArtifact: (artifact: ArtifactInfo) => void;
}) {
    const body = parts.filter((p) => p.kind !== 'artifact');
    const artifacts = parts.filter(isArtifactPart);
    return (
        <>
            {body.map((p, j) => (
                // 片段只追加不重排，用下标作 key 即可
                // biome-ignore lint/suspicious/noArrayIndexKey: 见上
                <MessagePart key={j} part={p} onAnswer={onAnswer} onArtifact={onArtifact} />
            ))}
            {artifacts.map((p) => (
                <MessagePart
                    key={p.artifactId}
                    part={p}
                    onAnswer={onAnswer}
                    onArtifact={onArtifact}
                />
            ))}
        </>
    );
}

export function App() {
    const [credentials, setForm] = useState<Credentials>(loadCredentials);
    const [connected, setConnected] = useState(false);
    const [agents, setAgents] = useState<Item[]>([]);
    const [agentId, setAgentId] = useState('');
    const [sessions, setSessions] = useState<Item[]>([]);
    const [sessionId, setSessionId] = useState('');
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [input, setInput] = useState('');
    const [mcpKeyText, setMcpKeyText] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const stopped = useRef(false);
    const bottom = useRef<HTMLDivElement>(null);

    // 切换接入方式：当前连接属于另一种凭证，回到未连接状态
    useEffect(() => {
        setConnected(false);
        setAgents([]);
        setAgentId('');
    }, [credentials.backend]);

    // 切换 Agent：加载它的会话列表
    useEffect(() => {
        setSessions([]);
        setSessionId('');
        if (!agentId) {
            return;
        }
        let stale = false;
        api<Item[]>(`/agents/${encodeURIComponent(agentId)}/sessions`).then(
            (list) => !stale && setSessions(list),
            (e: Error) => setError(e.message),
        );
        return () => {
            stale = true;
        };
    }, [agentId]);

    // 切换会话：加载历史消息
    useEffect(() => {
        setMessages([]);
        if (!sessionId) {
            return;
        }
        let stale = false;
        api<ChatMessage[]>(`/sessions/${encodeURIComponent(sessionId)}/messages`).then(
            (list) => !stale && setMessages(list),
            (e: Error) => setError(e.message),
        );
        return () => {
            stale = true;
        };
    }, [sessionId]);

    useEffect(() => {
        if (messages.length > 0) {
            bottom.current?.scrollIntoView({ block: 'end' });
        }
    }, [messages]);

    async function connect() {
        setError('');
        setCredentials(credentials);
        try {
            const list = await api<Item[]>('/agents');
            setAgents(list);
            setAgentId(list[0]?.id ?? '');
            setConnected(true);
        } catch (e) {
            setConnected(false);
            setError((e as Error).message);
        }
    }

    async function newSession() {
        if (!confirm('新建会话会拉起一个沙箱并开始计费（沙箱计费仅云 API 链路），且无法单独删除。继续？')) {
            return;
        }
        setError('');
        try {
            const created = await api<Item>(`/agents/${encodeURIComponent(agentId)}/sessions`, {});
            setSessions((list) => [created, ...list]);
            setSessionId(created.id);
        } catch (e) {
            setError((e as Error).message);
        }
    }

    /** 把内容追加到最后一条（正在生成的）助手消息上 */
    function patchLast(patch: (last: ChatMessage) => ChatMessage) {
        setMessages((list) => [...list.slice(0, -1), patch(list[list.length - 1])]);
    }

    function onEvent(event: StreamEvent) {
        if (
            event.type === 'text' ||
            event.type === 'thought' ||
            event.type === 'tool' ||
            event.type === 'artifact' ||
            event.type === 'question' ||
            event.type === 'question_end'
        ) {
            patchLast((m) => ({ ...m, parts: applyEvent(m.parts, event) }));
        } else if (event.type === 'usage') {
            // 收到 usage_update 就刷新当前气泡上的用量
            const { type: _, ...latest } = event;
            patchLast((m) => ({ ...m, usage: mergeUsage(m.usage, latest) }));
        } else if (event.type === 'done') {
            // 返回值里的 usage 是本轮最终消耗，补齐通知里可能缺的字段
            const { usage, traceId } = event;
            patchLast((m) => ({
                ...m,
                traceId,
                usage: usage ? mergeUsage(m.usage, usage) : m.usage,
            }));
            // stopReason 不是 end_turn 时，回复位里可能是服务端的错误信息而非模型输出
            const note = stopped.current
                ? '已停止生成'
                : event.stopReason === 'end_turn'
                  ? undefined
                  : `${event.refusal?.details ?? `stopReason=${event.stopReason}`}${
                        event.refusal?.requestId ? `（requestId: ${event.refusal.requestId}）` : ''
                    }`;
            patchLast((m) => ({ ...m, note }));
        } else {
            const requestId = event.requestId ? `（requestId: ${event.requestId}）` : '';
            patchLast((m) => ({ ...m, note: `${event.message}${requestId}` }));
        }
    }

    /** 输入框里的 mcpKey 文本解析成对象；填了但不是 JSON 对象时报错并返回 null */
    function parseMcpKey(): Record<string, unknown> | null | undefined {
        const raw = mcpKeyText.trim();
        if (!raw) {
            return undefined;
        }
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                throw new Error();
            }
            return parsed as Record<string, unknown>;
        } catch {
            setError('动态 API Key 必须是 JSON 对象，如 {"key1": "xxx"}');
            return null;
        }
    }

    async function send() {
        const text = input.trim();
        if (!text || busy || !sessionId) {
            return;
        }
        const mcpKey = parseMcpKey();
        if (mcpKey === null) {
            return;
        }
        setInput('');
        setError('');
        setBusy(true);
        stopped.current = false;
        setMessages((list) => [
            ...list,
            { role: 'user', parts: [{ kind: 'text', text }] },
            { role: 'assistant', parts: [] },
        ]);
        try {
            await streamPrompt(sessionId, text, mcpKey, onEvent);
        } catch (e) {
            patchLast((m) => ({ ...m, note: (e as Error).message }));
        } finally {
            patchLast((m) => ({ ...m, parts: interruptRunningTools(m.parts) }));
            setBusy(false);
        }
    }

    /** 回答提问。表单由服务端推来的 question_end 收起 */
    async function answer(requestId: string, reply: QuestionReply) {
        setError('');
        try {
            await api(
                `/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(requestId)}`,
                reply,
            );
        } catch (e) {
            setError((e as Error).message);
        }
    }

    /** 点击产物卡片：换预签名地址后交给浏览器下载。失败原因（如文件还在处理中）显示在顶部 */
    async function download(artifact: ArtifactInfo) {
        setError('');
        try {
            await downloadArtifact(sessionId, artifact);
        } catch (e) {
            setError((e as Error).message);
        }
    }

    async function stop() {
        stopped.current = true;
        try {
            await api(`/sessions/${encodeURIComponent(sessionId)}/cancel`, {});
        } catch (e) {
            setError((e as Error).message);
        }
    }

    function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
        }
    }

    return (
        <div className="app">
            <header className="topbar">
                <select
                    className="backend"
                    value={credentials.backend}
                    onChange={(e) =>
                        setForm({ ...credentials, backend: e.target.value as Backend })
                    }
                >
                    <option value="capi">云 API</option>
                    <option value="openapi">OpenAPI</option>
                </select>
                {credentials.backend === 'capi' ? (
                    <>
                        <input
                            placeholder="SecretId"
                            value={credentials.capi.secretId}
                            onChange={(e) =>
                                setForm({
                                    ...credentials,
                                    capi: { ...credentials.capi, secretId: e.target.value.trim() },
                                })
                            }
                        />
                        <input
                            type="password"
                            placeholder="SecretKey"
                            value={credentials.capi.secretKey}
                            onChange={(e) =>
                                setForm({
                                    ...credentials,
                                    capi: { ...credentials.capi, secretKey: e.target.value.trim() },
                                })
                            }
                        />
                    </>
                ) : (
                    <>
                        <input
                            placeholder="企业 ID"
                            value={credentials.openapi.enterpriseId}
                            onChange={(e) =>
                                setForm({
                                    ...credentials,
                                    openapi: {
                                        ...credentials.openapi,
                                        enterpriseId: e.target.value.trim(),
                                    },
                                })
                            }
                        />
                        <input
                            type="password"
                            placeholder="API key（ck_ / pt_ 前缀）"
                            value={credentials.openapi.apiKey}
                            onChange={(e) =>
                                setForm({
                                    ...credentials,
                                    openapi: {
                                        ...credentials.openapi,
                                        apiKey: e.target.value.trim(),
                                    },
                                })
                            }
                        />
                    </>
                )}
                <button type="button" onClick={connect} disabled={!credentialsFilled(credentials)}>
                    连接
                </button>
                <span className={connected ? 'status on' : 'status'}>
                    {connected ? '已连接' : '未连接'}
                </span>
                <select
                    value={agentId}
                    onChange={(e) => setAgentId(e.target.value)}
                    disabled={!connected || busy}
                >
                    {agents.length === 0 && <option value="">暂无 Agent</option>}
                    {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                            {a.name}
                        </option>
                    ))}
                </select>
            </header>

            {error && <div className="error">{error}</div>}

            <div className="main">
                <aside className="sidebar">
                    <button type="button" onClick={newSession} disabled={!agentId || busy}>
                        + 新对话
                    </button>
                    {sessions.map((s) => (
                        <button
                            type="button"
                            key={s.id}
                            className={s.id === sessionId ? 'session active' : 'session'}
                            onClick={() => setSessionId(s.id)}
                            disabled={busy}
                            title={s.id}
                        >
                            {s.name}
                        </button>
                    ))}
                </aside>

                <section className="chat">
                    <div className="messages">
                        {!sessionId && <p className="empty">选择左侧的会话，或新建一个对话</p>}
                        {messages.map((m, i) => (
                            // 消息只追加不重排，用下标作 key 即可
                            // biome-ignore lint/suspicious/noArrayIndexKey: 见上
                            <div key={i} className={`message ${m.role}`}>
                                {m.role === 'user' ? (
                                    m.parts.map((p) => p.kind === 'text' && p.text)
                                ) : (
                                    <AssistantContent
                                        parts={m.parts}
                                        onAnswer={answer}
                                        onArtifact={download}
                                    />
                                )}
                                {m.parts.length === 0 && busy && i === messages.length - 1 && '…'}
                                {m.note && <div className="note">{m.note}</div>}
                                {m.role === 'assistant' && <MessageFooter message={m} />}
                            </div>
                        ))}
                        <div ref={bottom} />
                    </div>

                    <div className="mcp-key-row">
                        <input
                            className="mcp-key"
                            placeholder='连接器动态 API Key（JSON 对象，如 {"key1": "xxx"}），留空不传，只对发送的这轮生效'
                            value={mcpKeyText}
                            onChange={(e) => setMcpKeyText(e.target.value)}
                            disabled={!sessionId}
                        />
                    </div>
                    <div className="composer">
                        <textarea
                            rows={3}
                            placeholder="输入消息，Enter 发送，Shift+Enter 换行"
                            value={input}
                            onChange={(e) => setInput(e.target.value)}
                            onKeyDown={onKeyDown}
                            disabled={!sessionId}
                        />
                        {busy ? (
                            <button type="button" onClick={stop}>
                                停止
                            </button>
                        ) : (
                            <button
                                type="button"
                                onClick={send}
                                disabled={!sessionId || !input.trim()}
                            >
                                发送
                            </button>
                        )}
                    </div>
                </section>
            </div>
        </div>
    );
}
