/**
 * OpenAPI 传输：把云 API 形态的 Action 与 PascalCase 入参映射成 WorkBuddy OpenAPI 的
 * REST 请求，出参的 camelCase 键名转回 PascalCase，上层代码与云 API 共用。
 *
 * - 地址：`https://www.workbuddy.cn/v2/enterprises/{enterpriseId}/managedagent` + 路由路径
 * - 鉴权：`pt_` 开头的 key 走 `Authorization: Bearer`，其余走 `X-Api-Key`
 * - 响应：`{ code, data, msg, requestId }`，HTTP 2xx 且 `code === 0` 时成功；
 *   网关拒绝时是 `{ error: { code, message, status } }`
 */
import type { CallScope, ControlPlaneTransport } from './control-plane.ts';
import { ApiError, statusOfCode } from './errors.ts';

const ENDPOINT = 'https://www.workbuddy.cn';
const TIMEOUT_MS = 30_000;
const USER_AGENT = 'managed-agent-react-chat-direct/1.0.0';

type Method = 'GET' | 'POST';

interface Route {
    method: Method;
    /** `{Name}` 由同名入参替换，入参里没有时取 `CallScope` */
    path: string;
    /** 列表接口：入参 Offset / Limit 换算为查询参数 page（从 1 开始）/ pageSize */
    paged?: boolean;
    /** 以查询参数传递的入参：入参名 → 查询参数名（服务端区分大小写） */
    query?: Record<string, string>;
    /** 入参 Filters 里允许的 Name，每一项展开为同名查询参数 */
    filters?: string[];
}

/** 页面用到的 Action → REST 路由 */
const ROUTES: Record<string, Route> = {
    DescribeAgentList: { method: 'GET', path: '/agents', paged: true },
    DescribeAgentSessionList: {
        method: 'GET',
        path: '/sessions',
        paged: true,
        filters: ['AgentId', 'SessionId'],
    },
    CreateAgentSession: { method: 'POST', path: '/agents/{AgentId}/sessions' },
    DescribeAgentSession: { method: 'GET', path: '/agents/{AgentId}/sessions/{SessionId}' },
    DescribeMessageEventList: {
        method: 'GET',
        path: '/message-events',
        paged: true,
        query: { AgentId: 'agentId', SessionId: 'sessionId' },
    },
    DescribeUserAccessToken: { method: 'POST', path: '/user-access-token' },
    // ArtifactId 走路径，其余入参（如 ExpiredSeconds）走请求体
    DescribeSessionArtifactDownloadUrl: {
        method: 'POST',
        path: '/artifacts/{ArtifactId}/download-url',
    },
    // SessionId 走路径；服务端默认按登记时间倒序，Offset/Limit 转为 page/pageSize
    DescribeSessionArtifactList: {
        method: 'GET',
        path: '/sessions/{SessionId}/artifacts',
        paged: true,
    },
};

interface RestRequest {
    method: Method;
    /** 路径与查询参数，拼在接口前缀之后 */
    target: string;
    /** POST 的请求体（PascalCase）；GET 没有请求体 */
    body?: Record<string, unknown>;
}

function queryValue(action: string, name: string, value: unknown): string {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    throw new ApiError(400, `${action}：${name} 只能是字符串、数字或布尔值`);
}

/** 把 Action 与入参组装成 REST 请求。入参无法放进请求时就地报错，避免被服务端静默忽略 */
function buildRequest(
    action: string,
    params: Record<string, unknown>,
    scope?: CallScope,
): RestRequest {
    const route = ROUTES[action];
    if (!route) {
        throw new ApiError(500, `OpenAPI 没有 ${action} 的路由`);
    }
    const used = new Set<string>();
    const path = route.path.replace(/\{(\w+)\}/g, (_match, name: string) => {
        const value = params[name] ?? (name === 'AgentId' ? scope?.agentId : undefined);
        if (typeof value !== 'string' || value === '') {
            throw new ApiError(400, `${action}：路径参数 ${name} 不能为空`);
        }
        used.add(name);
        return encodeURIComponent(value);
    });

    if (route.method === 'POST') {
        // 服务端的路径参数与请求体同名字段等价，请求体保留全部入参
        return { method: 'POST', target: path, body: params };
    }

    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) {
        if (used.has(name) || value === undefined) {
            continue;
        }
        if (route.paged && (name === 'Offset' || name === 'Limit')) {
            continue;
        }
        if (name === 'Filters' && route.filters) {
            for (const filter of value as { Name: string; Values: unknown[] }[]) {
                if (!route.filters.includes(filter.Name)) {
                    throw new ApiError(400, `${action}：OpenAPI 不支持按 ${filter.Name} 过滤`);
                }
                for (const v of filter.Values) {
                    search.append(filter.Name, queryValue(action, filter.Name, v));
                }
            }
            continue;
        }
        const queryName = route.query?.[name];
        if (!queryName) {
            throw new ApiError(400, `${action}：入参 ${name} 无法通过 OpenAPI 发送`);
        }
        search.set(queryName, queryValue(action, name, value));
    }
    if (route.paged) {
        const limit = params.Limit as number | undefined;
        const offset = (params.Offset as number | undefined) ?? 0;
        if (limit !== undefined) {
            search.set('pageSize', String(limit));
        }
        if (offset !== 0) {
            if (limit === undefined || offset % limit !== 0) {
                throw new ApiError(400, `${action}：Offset 必须是 Limit 的整数倍`);
            }
            search.set('page', String(offset / limit + 1));
        }
    }
    const query = search.toString();
    return { method: 'GET', target: query ? `${path}?${query}` : path };
}

/** 出参键名 camelCase → PascalCase（首字母大写），递归处理对象与数组，值不变 */
function toPascalKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(toPascalKeys);
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => [
            key.charAt(0).toUpperCase() + key.slice(1),
            toPascalKeys(item),
        ]),
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function snippet(text: string): string {
    return text.length <= 200 ? text : `${text.slice(0, 200)}…`;
}

/** HTTP 状态码原样返回给页面，2xx 却失败时按 502 */
function pageStatus(status: number): number {
    return status >= 400 ? status : 502;
}

/** 解析响应，成功时返回 PascalCase 出参并附 `RequestId` */
function parseResponse(action: string, res: Response, text: string): Record<string, unknown> {
    const headerRequestId = res.headers.get('x-request-id') ?? undefined;
    const isJson = (res.headers.get('content-type') ?? '').includes('json');
    if (!isJson || text === '') {
        if (res.ok && text === '') {
            return { RequestId: headerRequestId };
        }
        throw new ApiError(
            pageStatus(res.status),
            `OpenAPI ${action} 返回了非 JSON 响应（HTTP ${res.status}）：${snippet(text)}`,
            headerRequestId,
        );
    }
    const body: unknown = JSON.parse(text);
    const requestId =
        isRecord(body) && typeof body.requestId === 'string' ? body.requestId : headerRequestId;

    if (isRecord(body) && 'code' in body) {
        const { code, msg, data } = body;
        if (code === 0 && res.ok) {
            if (data === undefined || data === null) {
                return { RequestId: requestId };
            }
            if (!isRecord(data)) {
                throw new ApiError(502, `OpenAPI ${action} 的 data 不是对象`, requestId);
            }
            return { ...(toPascalKeys(data) as Record<string, unknown>), RequestId: requestId };
        }
        const message =
            typeof msg === 'string' && msg
                ? msg
                : `OpenAPI ${action} 失败（code=${String(code)}，HTTP ${res.status}）`;
        if (typeof code === 'string' && code) {
            throw new ApiError(statusOfCode(code), `${message}（${code}）`, requestId, code);
        }
        throw new ApiError(pageStatus(res.status), message, requestId);
    }
    if (isRecord(body) && isRecord(body.error)) {
        // 网关拒绝（如 API key 无效、限频）
        const { error } = body;
        const message =
            typeof error.message === 'string' ? error.message : snippet(JSON.stringify(error));
        throw new ApiError(pageStatus(res.status), `OpenAPI 网关拒绝：${message}`, requestId);
    }
    if (isRecord(body)) {
        // 网关拒绝的另外两种形态：`{"message":"invalid_format"}`（ck_ 格式不对）、
        // `{"error_description":...,"error":"invalid_token"}`（pt_ 令牌无效）
        const gatewayText =
            typeof body.message === 'string' && body.message
                ? body.message
                : typeof body.error_description === 'string'
                  ? body.error_description
                  : undefined;
        if (gatewayText) {
            throw new ApiError(
                pageStatus(res.status),
                `OpenAPI 网关拒绝：${gatewayText}`,
                requestId,
            );
        }
    }
    throw new ApiError(
        pageStatus(res.status),
        `OpenAPI ${action} 返回了无法识别的响应（HTTP ${res.status}）：${snippet(text)}`,
        requestId,
    );
}

export class OpenApiTransport implements ControlPlaneTransport {
    private readonly _baseUrl: string;
    private readonly _authHeader: Record<string, string>;

    constructor(enterpriseId: string, apiKey: string) {
        this._baseUrl = `${ENDPOINT}/v2/enterprises/${encodeURIComponent(enterpriseId)}/managedagent`;
        // pt_ 开头的是幻影令牌，网关按 Bearer 置换；其余是开放平台 key
        this._authHeader = apiKey.startsWith('pt_')
            ? { Authorization: `Bearer ${apiKey}` }
            : { 'X-Api-Key': apiKey };
    }

    async call(
        action: string,
        params: Record<string, unknown>,
        scope?: CallScope,
    ): Promise<Record<string, unknown>> {
        // 会话详情的路径需要 AgentId；调用方不知道时，先按 SessionId 查会话列表得到它
        if (action === 'DescribeAgentSession' && !params.AgentId && !scope?.agentId) {
            scope = { ...scope, agentId: await this._sessionAgentId(params.SessionId) };
        }
        return this._send(action, buildRequest(action, params, scope));
    }

    private async _sessionAgentId(sessionId: unknown): Promise<string> {
        const list = await this.call('DescribeAgentSessionList', {
            Filters: [{ Name: 'SessionId', Values: [sessionId] }],
            Limit: 1,
        });
        const set = Array.isArray(list.SessionSet) ? list.SessionSet : [];
        const item = set.find(
            (s): s is Record<string, unknown> => isRecord(s) && s.SessionId === sessionId,
        );
        if (!item || typeof item.AgentId !== 'string' || !item.AgentId) {
            const requestId = typeof list.RequestId === 'string' ? list.RequestId : undefined;
            throw new ApiError(404, `会话 ${String(sessionId)} 不存在`, requestId);
        }
        return item.AgentId;
    }

    private async _send(action: string, request: RestRequest): Promise<Record<string, unknown>> {
        const headers: Record<string, string> = {
            Accept: 'application/json',
            'User-Agent': USER_AGENT,
            ...this._authHeader,
        };
        if (request.body) {
            headers['Content-Type'] = 'application/json';
        }
        let res: Response;
        let text: string;
        try {
            res = await fetch(this._baseUrl + request.target, {
                method: request.method,
                headers,
                body: request.body ? JSON.stringify(request.body) : undefined,
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            text = await res.text();
        } catch (err) {
            // 请求没有到达服务端或没有收到完整响应
            throw new ApiError(502, `OpenAPI ${action} 请求失败：${(err as Error).message}`);
        }
        return parseResponse(action, res, text);
    }
}
