#!/usr/bin/env node
// @ts-check
/**
 * Managed Agent SDK —— 最小可用示例
 *
 * 与 example/node/main.mjs 的区别：那个示例覆盖约 30 个 API 调用点（建 Agent、
 * 建版本、改元信息、清理），这里是「接一个已有 Agent 进来做对话」的最短路径，
 * 五个步骤都围绕**一次真实对话**：
 *
 *   ① 选 Agent —— 有 AGENT_ID 就直接用，没有就按名字 list() 查重（create 非幂等）
 *   ② 选会话 —— 复用已有 IDLE 会话，没有才新建（每次新建都拉起一个计费沙箱）
 *   ③ 对话   —— 流式输出回复，结构化处理 stopReason / refusal / usage
 *   ④ 对账   —— session.messages() 读本轮落库的 token 用量
 *   ⑤ 收尾   —— 只断开 ACP 连接，会话与沙箱保留，下次直接复用
 *
 * 运行（两种后端二选一，与 example/node 一致）：
 *   # 腾讯云 API
 *   export TENCENTCLOUD_SECRET_ID=AKID...
 *   export TENCENTCLOUD_SECRET_KEY=...
 *   # WorkBuddy OpenAPI（设置了 WORKBUDDY_API_KEY 时使用）
 *   export WORKBUDDY_ENTERPRISE_ID=...
 *   export WORKBUDDY_API_KEY=ck_...
 *
 *   npm install && node demo.mjs [提问文本]
 *
 * 可选环境变量：
 *   AGENT_ID      指定 Agent，跳过按名字查找
 *   AGENT_NAME    按名字查找 Agent，默认「quickstart-demo」
 *   SESSION_ID    指定会话，跳过会话列表查询
 *   DEMO_MODEL    没有可用 Agent 需要新建时，新 Agent 用的模型，默认 auto
 *
 * ⚠️ 三种情况会产生费用：新建 Agent（连带 default 版本）、新建会话（拉起沙箱，
 *    沙箱计费仅云 API 链路）、每一轮对话消耗 token。脚本只在**确实找不到**
 *    可用 Agent / 会话时才创建，不会重复堆积资源。
 */
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
    AcpAuthError,
    AcpNetworkError,
    CapiError,
    CloudAgentError,
    ConflictError,
    ManagedAgentClient,
    ManifestBuilder,
    NotFoundError,
    RateLimitError,
    readUsageUpdate,
    ValidationError,
} from '@tencent-ai/managed-agent-sdk';

/** @typedef {import('@tencent-ai/managed-agent-sdk').Session} Session */
/** @typedef {import('@tencent-ai/managed-agent-sdk').Agent} Agent */

// ════════════════════════════════════════════════════════════
// 本地凭证文件：同目录下的 .env（不进版本库）
// ════════════════════════════════════════════════════════════

/**
 * 读同目录的 .env，只填充「环境里还没有」的键 —— 命令行显式 export 的优先。
 * 仅支持 KEY=VALUE 与 # 注释，不处理引号转义：凭证里不会出现这些字符。
 */
function loadDotEnv() {
    const file = join(dirname(fileURLToPath(import.meta.url)), '.env');
    /** @type {string} */
    let raw;
    try {
        raw = readFileSync(file, 'utf8');
    } catch {
        return; // 没有 .env 就用环境变量
    }
    for (const line of raw.split(/\r?\n/)) {
        const text = line.trim();
        if (!text || text.startsWith('#')) continue;
        const at = text.indexOf('=');
        if (at <= 0) continue;
        const key = text.slice(0, at).trim();
        const value = text.slice(at + 1).trim();
        if (!process.env[key]) process.env[key] = value;
    }
}

// 必须在判断 useOpenApi 之前加载
loadDotEnv();

// ════════════════════════════════════════════════════════════
// 客户端：两种控制面后端二选一
// ════════════════════════════════════════════════════════════

/**
 * 设置了 `WORKBUDDY_API_KEY` 走 WorkBuddy OpenAPI，否则走腾讯云 API。
 * 企业 ID / API key / SecretId / SecretKey 都从环境变量读，这里不显式传入。
 *
 * logger 只开错误级别的控制台输出：demo 的输出是给人看的对话，不是 SDK 日志。
 * telemetry 默认开启上报，示例里关掉，避免把试用数据算进正式埋点。
 */
const useOpenApi = Boolean(process.env.WORKBUDDY_API_KEY);
/** @type {ManagedAgentClient | undefined} */
let client;
/** 走到第几步，异常时用来决定提示语 */
let stage = '创建客户端';

/** 这一步在 try 里做：缺凭证时构造即抛 AuthError，不走重试 */
function createClient() {
    client = new ManagedAgentClient(
        useOpenApi
            ? {
                  openapi: process.env.WORKBUDDY_ENDPOINT
                      ? { endpoint: process.env.WORKBUDDY_ENDPOINT }
                      : {},
                  logger: { level: 'error' },
                  telemetry: { enabled: false },
              }
            : { logger: { level: 'error' }, telemetry: { enabled: false } },
    );
    return client;
}

const AGENT_NAME = process.env.AGENT_NAME || 'quickstart-demo';
const SESSION_ID = process.env.SESSION_ID;
const PROMPT = process.argv.slice(2).join(' ').trim() || '用一句话介绍你自己';


/**
 * 提示词只写到这里，模型的注意力集中度靠它撑住。
 * `ManifestBuilder` 会校验「至少有 systemPrompt 或一个 skill」，空 manifest 建不出来。
 */
const SYSTEM_PROMPT = '回答问题用简体中文，先给结论，再给必要的说明；不确定的地方直接说不确定。';

/** ACP 单轮没有请求超时，需要自己给上限：到点 abort，SDK 会向服务端发取消。 */
const PROMPT_TIMEOUT_MS = Number(process.env.PROMPT_TIMEOUT_MS ?? 180_000);

// ════════════════════════════════════════════════════════════
// 小工具
// ════════════════════════════════════════════════════════════

const fmt = (/** @type {number} */ n) => n.toLocaleString('zh-CN');

/** 按控制台宽度折行，避免长段落一行铺到底 */
function printWrapped(/** @type {string} */ text) {
    const width = Math.min(process.stdout.columns || 100, 120);
    let line = '';
    for (const ch of text) {
        if (ch === '\n' || line.length >= width) {
            process.stdout.write(`${line}\n`);
            line = ch === '\n' ? '' : ch;
        } else {
            line += ch;
        }
    }
    if (line) {
        process.stdout.write(`${line}\n`);
    }
}

/** 一行标题，方便在滚动输出里定位到第几步 */
const step = (/** @type {number} */ n, /** @type {string} */ text) =>
    console.log(`\n\x1b[1m【${n}/5】${text}\x1b[0m`);

// ════════════════════════════════════════════════════════════
// ① 选 Agent
// ════════════════════════════════════════════════════════════

/**
 * 拿一个可用的 Agent。
 *
 * 优先级：环境变量 AGENT_ID > 按名字查重 > 新建。
 *
 * 查重这一步不能省 —— `agents.create()` 非幂等，且服务端不做
 * `unique(agentName + owner)` 校验，同名重复调用会建出多个 AgentId 不同的
 * 「双胞胎」，不会抛 ConflictError。
 */
async function resolveAgent(/** @type {ManagedAgentClient} */ client) {
    stage = '① 选 Agent';
    step(1, '选 Agent');

    const envId = process.env.AGENT_ID?.trim();
    if (envId) {
        // get() 会真发一次 DescribeAgent，Agent 不存在时抛 NotFoundError
        const agent = await client.agents.get(envId);
        const info = await agent.info();
        console.log(`  使用 AGENT_ID 指定的 Agent：${info.AgentName}（${agent.agentId}）`);
        return agent;
    }

    // 翻页时 offset 必须是 limit 的整数倍，用固定 limit 逐页翻
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
        const page = await client.agents.list({ offset, limit });
        const hit = page.items.find((a) => a.AgentName === AGENT_NAME);
        if (hit?.AgentId) {
            console.log(`  复用同名 Agent：${hit.AgentName}（${hit.AgentId}）`);
            return client.agents.get(hit.AgentId);
        }
        if (offset + limit >= page.totalCount) {
            break;
        }
    }

    console.log(`  没有名为「${AGENT_NAME}」的 Agent，新建一个`);

    // model 控制面不校验，填错要到 prompt 时才以 refusal 暴露；auto 交给平台选
    const model = process.env.DEMO_MODEL || 'auto';
    const manifest = new ManifestBuilder()
        .systemPrompt(SYSTEM_PROMPT)
        // set() 只写进 metadata，顶层字段拼错会被服务端静默丢弃
        .set('welcome_message', '你好')
        .build();

    const agent = await client.agents.create({ agentName: AGENT_NAME, model, manifest });
    const info = await agent.info();
    console.log(`  已创建：${info.AgentName}（${agent.agentId}），模型 ${model}`);
    console.log('  提示：删除它用 client.agents.get(id).then(a => a.delete())，会话会一并回收');
    return agent;
}

// ════════════════════════════════════════════════════════════
// ② 选会话
// ════════════════════════════════════════════════════════════

/**
 * 拿一个可复用的会话。
 *
 * 服务端没有会话销毁接口，也没有空闲超时回收 —— 每调一次 `create()` 就多一个
 * 常驻沙箱。所以这里先找已有的 IDLE / ACTIVE 会话，找不到才新建。
 *
 * `IDLE` 只表示「上一轮已结束」，沙箱照常运行，正好适合接着聊。
 */
async function resolveSession(
    /** @type {ManagedAgentClient} */ client,
    /** @type {Agent} */ agent,
) {
    stage = '② 选会话';
    step(2, '选会话');

    if (SESSION_ID) {
        const session = await client.sessions.get(SESSION_ID);
        const info = await session.info();
        console.log(`  使用 SESSION_ID 指定的会话：${session.sessionId}（状态 ${info.Status}）`);
        return session;
    }

    const page = await agent.sessions.list({ limit: 100 });
    const reusable = page.items.find((s) => s.Status === 'IDLE' || s.Status === 'ACTIVE');
    if (reusable?.SessionId) {
        console.log(`  复用会话：${reusable.SessionId}（状态 ${reusable.Status}）`);
        return client.sessions.get(reusable.SessionId);
    }

    // 会话对象只能经 Agent 创建，或用 client.sessions.get() 按 ID 取
    const session = await agent.sessions.create();
    const info = await session.info();
    console.log(`  新建会话：${session.sessionId}（状态 ${info.Status}）`);
    console.log('  ⚠️ 这是一个真实沙箱，不会因空闲回收；下次运行会复用它');
    return session;
}

// ════════════════════════════════════════════════════════════
// ③ 对话
// ════════════════════════════════════════════════════════════

/** 一轮对话过程中收集到的旁路信息，用完打印 */
/** @typedef {{ text: string, thought: string, tools: string[], watermark?: { used?: number, size?: number }, artifacts: string[] }} TurnTrace */

/**
 * 跑一轮对话。
 *
 * 三个容易踩的点都在这里显式处理：
 * 1. **回复文本不在返回值里** —— 只能从 `onChunk` 的 `agent_message_chunk` 拼；
 * 2. **`prompt()` 没有请求超时** —— 用 AbortSignal.timeout 自己兜底；
 * 3. **`stopReason === 'refusal'` 时正文位可能就是服务端错误文案** —— 必须判，
 *    否则会把「429 企业额度已用尽」当成模型的回答展示出去。
 */
async function runTurn(
    /** @type {Session} */ session,
    /** @type {string} */ input,
    /** @type {string} */ stageName,
) {
    stage = stageName;
    step(3, '对话');

    /** @type {TurnTrace} */
    const trace = { text: '', thought: '', tools: [], artifacts: [] };
    let printedThoughtHeader = false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('本轮超过时长上限')), PROMPT_TIMEOUT_MS);

    process.stdout.write(`\n  > ${input}\n\n`);

    try {
        const res = await session.prompt(input, {
            signal: controller.signal,
            // 一次点击一条 trace：传进去的值会原样回到 res.traceId，报障时提供它
            traceId: crypto.randomUUID().replaceAll('-', ''),
            onChunk: (n) => {
                const u = n.update;
                switch (u.sessionUpdate) {
                    case 'agent_thought_chunk':
                        if (u.content.type === 'text') {
                            if (!printedThoughtHeader) {
                                process.stdout.write('\x1b[2m  [思考]\x1b[0m');
                                printedThoughtHeader = true;
                            }
                            trace.thought += u.content.text;
                        }
                        break;
                    case 'agent_message_chunk':
                        if (printedThoughtHeader) {
                            // 正文开始时把折叠的思考行收尾，再单独空一行
                            process.stdout.write('\n\n');
                            printedThoughtHeader = false;
                        }
                        if (u.content.type === 'text') {
                            trace.text += u.content.text;
                        }
                        break;
                    case 'tool_call':
                    case 'tool_call_update': {
                        const name = u.title || u.kind || 'tool';
                        const last = trace.tools.at(-1);
                        const line = `    · 工具 ${name} ${u.status ?? ''}`.trimEnd();
                        if (last !== line) {
                            trace.tools.push(line);
                            console.log(`\n${line}`);
                        }
                        break;
                    }
                    case 'usage_update': {
                        // 水位走 usage_update，但服务端扩展字段不在 ACP 上游类型里，
                        // 必须经 readUsageUpdate 读，直接访问属性会编译报错
                        const usage = readUsageUpdate(n);
                        if (usage) {
                            trace.watermark = { used: usage.used, size: usage.size };
                        }
                        break;
                    }
                    default:
                        // plan / session_info_update / available_commands_update 等，
                        // 这个示例不展示，直接忽略
                        break;
                }
            },
            // 不提供 onQuestion 时 SDK 一律回「跳过」；这里显式给一个跳过策略，
            // 让「模型反问被自动跳过」这件事在日志里可见
            onQuestion: async (req, signal) => {
                console.log(
                    `\n  [提问被跳过] 模型问了 ${req.questions.length} 个问题，` +
                        `本题为无人值守示例，直接回「跳过」：${req.questions[0]?.question ?? ''}`,
                );
                void signal;
                return { type: 'skip' };
            },
            // Agent 在沙箱里输出文件后触发；下载要用 artifactId 换预签名地址（SDK 未封装）
            onArtifact: (a) => {
                trace.artifacts.push(`${a.fileName}（${a.size ?? '?'} B，artifactId=${a.artifactId}）`);
            },
        });

        if (printedThoughtHeader) {
            process.stdout.write('\n');
        }

        // ── 结果分支 ──────────────────────────────────────────
        if (res.stopReason === 'refusal') {
            // refusal 字段本身也可能缺失，每个字段都要判空
            const r = res.refusal;
            console.error('\n  ✗ 本轮被拒绝（stopReason=refusal）');
            console.error(`    category : ${r?.category ?? '（服务端未提供）'}`);
            console.error(`    details  : ${r?.details ?? '（服务端未提供）'}`);
            if (r?.statusCode) console.error(`    HTTP     : ${r.statusCode}`);
            if (r?.code) console.error(`    code     : ${r.code}`);
            if (r?.requestId) console.error(`    requestId: ${r.requestId}`);
            // 正文位只在确实有内容时才展示 —— 拒绝时它常常是错误文案而非模型输出
            if (trace.text.trim()) {
                console.error('\n  正文位内容（未经模型确认，通常是错误提示，勿当回答展示）：');
                printWrapped(trace.text.trim());
            }
            return { ok: false, res, trace };
        }

        // 取消时 stopReason 仍是 end_turn，与正常结束无法区分 —— 判断取消要看自己的 abort 标记
        if (controller.signal.aborted) {
            console.log('\n  ⏸ 本轮已中止（客户端超时或人为取消）');
        }

        console.log('');
        printWrapped(trace.text.trim() || '（本轮没有产生文本回复）');
        return { ok: true, res, trace };
    } finally {
        clearTimeout(timer);
    }
}

// ════════════════════════════════════════════════════════════
// ④ 对账
// ════════════════════════════════════════════════════════════

/**
 * 打印本轮用量。
 *
 * 三个口径不要混用：
 * - `prompt()` 的 `usage`      → 本轮消耗，最及时
 * - `usage_update` 通知        → 上下文水位（used / size），提示用
 * - `messages()` 的 TokenUsage → 落库的整轮累计，对账用；只有正常收尾的
 *   ASSISTANT 事件才带，且一轮可能有多条 ASSISTANT 事件
 */
async function reportUsage(
    /** @type {Session} */ session,
    /** @type {Awaited<ReturnType<typeof runTurn>>} */ turn,
) {
    stage = '④ 用量与 trace';
    step(4, '用量与 trace');

    const { res, trace } = turn;
    const u = res.usage;
    if (u) {
        const parts = [];
        if (u.inputTokens !== undefined || u.outputTokens !== undefined) {
            parts.push(`输入 ${fmt(u.inputTokens ?? 0)} · 输出 ${fmt(u.outputTokens ?? 0)}`);
        }
        if (u.cachedReadTokens) parts.push(`缓存读 ${fmt(u.cachedReadTokens)}`);
        if (u.thoughtTokens) parts.push(`思考 ${fmt(u.thoughtTokens)}`);
        if (u.model) parts.push(`模型 ${u.model}`);
        console.log(`  本轮：${parts.join(' · ')}`);
    } else {
        console.log('  本轮：服务端未下发 usage');
    }

    if (trace.watermark?.used !== undefined && trace.watermark.size) {
        const { used, size } = trace.watermark;
        const pct = Math.round((used / size) * 100);
        console.log(`  上下文水位：${fmt(used)} / ${fmt(size)}（${pct}%）`);
    }

    if (res.traceId) {
        console.log(`  traceId：${res.traceId}`);
    }

    // 落库用量：按「有没有 TokenUsage」筛，等价于按轮次聚合
    const page = await session.messages({ limit: 100, eventTypes: ['ASSISTANT'] });
    const turns = page.items.flatMap((e) => e.Message?.TokenUsage ?? []);
    const total = turns.reduce((sum, t) => sum + (t.TotalTokens ?? 0), 0);
    console.log(`  落库统计：最近 ${turns.length} 轮正常收尾，累计 ${fmt(total)} tokens`);
    console.log('  注：反问、工具失败、用户取消的轮次不写用量，求和会低于实际消耗');
}

// ════════════════════════════════════════════════════════════
// ⑤ 收尾
// ════════════════════════════════════════════════════════════

async function shutdown(
    /** @type {ManagedAgentClient | undefined} */ client,
    /** @type {Session | undefined} */ session,
) {
    step(5, '收尾');

    // 只断 ACP 长连接；会话与沙箱仍在服务端，下次运行直接复用
    await session?.disconnect().catch(() => {});
    console.log('  已断开 ACP 连接（会话与沙箱保留，下次直接复用）');

    // client.close() 等上报发送完成并关闭文件日志
    await client?.close().catch(() => {});
}

// ════════════════════════════════════════════════════════════
// 错误处理：按 SDK 的分类分别处理
// ════════════════════════════════════════════════════════════

/**
 * 把异常翻成人话。
 *
 * 分类的意义在于「要不要重试、要不要换会话」：
 * - `ValidationError`：本地参数错了，没发请求，重试无意义
 * - `AcpAuthError`   ：数据面 401/403，SDK 已停止重连，换会话才有用
 * - `AcpNetworkError`：建连/长连接断了，可以重连
 * - `NotFoundError`  ：AGENT_ID / SESSION_ID 填错，或资源不属于当前租户
 * - `RateLimitError` ：频控或配额，`retryable` 只是提示，SDK 不自动重试
 */
function explain(/** @type {unknown} */ err) {
    console.error(`\n\x1b[31m执行失败\x1b[0m（发生在${stage}）`);

    if (err instanceof ValidationError) {
        console.error(`  参数不合法（未发请求）：${err.message}`);
    } else if (err instanceof AcpAuthError) {
        console.error(`  数据面鉴权失败 HTTP ${err.httpStatus}，重连无意义`);
        console.error(`  ${err.message}`);
        if (err.requestId) console.error(`  requestId：${err.requestId}`);
        console.error('  换成当前账号自己创建的会话再试（别人的会话没有对话权限）');
    } else if (err instanceof AcpNetworkError) {
        console.error(`  ACP 连接失败：${err.message}`);
    } else if (err instanceof NotFoundError) {
        console.error(`  资源不存在：${err.message}`);
        console.error('  核对 AGENT_ID / SESSION_ID 是否与当前凭证属于同一企业、同一环境');
    } else if (err instanceof ConflictError) {
        console.error(`  资源状态冲突：${err.message}`);
    } else if (err instanceof RateLimitError) {
        console.error(`  频控或配额：${err.message}`);
    } else if (err instanceof CapiError) {
        const code = err.capiCode ? ` ${err.capiCode}` : '';
        console.error(`  控制面错误 [${err.type}]${code}：${err.message}`);
        if (err.requestId) console.error(`  requestId：${err.requestId}（报障时提供）`);
    } else if (err instanceof CloudAgentError) {
        console.error(`  ${err.name}：${err.message}`);
    } else if (err instanceof Error) {
        // AbortSignal.timeout 触发时是普通的 abort reason，不是 SDK 错误类
        console.error(`  ${err.name}：${err.message}`);
    } else {
        console.error(`  ${String(err)}`);
    }
}

// ════════════════════════════════════════════════════════════
// 主流程
// ════════════════════════════════════════════════════════════

/** @type {Session | undefined} */
let session;
try {
    console.log(`Managed Agent 最小可用示例 —— 控制面：${useOpenApi ? 'WorkBuddy OpenAPI' : '腾讯云 API'}`);

    const api = createClient();
    const agent = await resolveAgent(api);
    session = await resolveSession(api, agent);

    // ACP 先建连再订阅的写法：prompt 内部也会自动建连，这里显式连一次便于把
    // 建连错误（AcpAuthError / AcpNetworkError）与对话错误分开
    stage = '③ ACP 建连';
    await session.connect();

    const turn = await runTurn(session, PROMPT, '③ 对话');
    await reportUsage(session, turn);

    // 交互模式下可以接着聊，每一轮复用同一条 ACP 连接
    if (process.stdin.isTTY && process.stdout.isTTY) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        for (;;) {
            const next = (await rl.question('\n继续提问（直接回车退出）：')).trim();
            if (!next) break;
            const again = await runTurn(session, next, '③ 对话（续问）');
            await reportUsage(session, again);
        }
        rl.close();
    }
} catch (err) {
    explain(err);
    process.exitCode = 1;
} finally {
    await shutdown(client, session);
}
