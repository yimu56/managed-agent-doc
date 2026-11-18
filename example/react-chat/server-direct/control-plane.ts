/**
 * 控制面：页面用到的 7 个操作。
 *
 * 入参与出参都是云 API 的 PascalCase 形态，具体怎么发请求由 `ControlPlaneTransport`
 * 决定：云 API 见 `capi.ts`，OpenAPI 见 `openapi.ts`（映射成 REST 请求，出参转回
 * PascalCase）。
 */
import type { HistoryEvent } from '../server/display.ts';
import { ApiError } from './errors.ts';

/** 调用范围：OpenAPI 的部分路径需要 AgentId，云 API 不接受这个入参 */
export interface CallScope {
    agentId?: string;
}

export interface ControlPlaneTransport {
    /** 调用一个 Action，返回业务出参（含 `RequestId`） */
    call(
        action: string,
        params: Record<string, unknown>,
        scope?: CallScope,
    ): Promise<Record<string, unknown>>;
}

export interface AgentItem {
    AgentId?: string;
    AgentName?: string;
}

export interface SessionItem {
    SessionId?: string;
    SessionName?: string;
    AgentId?: string;
    CreatedTime?: string;
}

export interface ChatEndpoint {
    Url?: string;
    EndpointType?: string;
}

export interface SessionInfo {
    SessionId?: string;
    AgentId?: string;
    Status?: string;
    CreatedTime?: string;
    EndpointSet?: ChatEndpoint[];
}

export interface TokenGrant {
    token: string;
    /** 有效期（秒），服务端没给时为 undefined */
    expiresIn?: number;
}

/** 单页条数上限，服务端各列表接口都接受 100 */
const PAGE_LIMIT = 100;

function requestIdOf(raw: Record<string, unknown>): string | undefined {
    return typeof raw.RequestId === 'string' ? raw.RequestId : undefined;
}

/** 取出参里的必需字符串字段，缺失时就地报错 */
function requireString(action: string, raw: Record<string, unknown>, key: string): string {
    const value = raw[key];
    if (typeof value !== 'string' || value === '') {
        throw new ApiError(502, `${action} 的出参缺少 ${key}`, requestIdOf(raw));
    }
    return value;
}

function arrayOf<T>(action: string, raw: Record<string, unknown>, key: string): T[] {
    const value = raw[key];
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new ApiError(502, `${action} 的出参 ${key} 不是数组`, requestIdOf(raw));
    }
    return value as T[];
}

export class ControlPlane {
    /** sessionId → agentId。页面的会话路由只带 sessionId，部分接口还需要 agentId */
    private readonly _agentIds = new Map<string, string>();

    constructor(private readonly _transport: ControlPlaneTransport) {}

    async listAgents(): Promise<AgentItem[]> {
        const raw = await this._transport.call('DescribeAgentList', { Limit: PAGE_LIMIT });
        return arrayOf<AgentItem>('DescribeAgentList', raw, 'AgentSet');
    }

    /** 某个 Agent 的会话，服务端按更新时间倒序返回 */
    async listSessions(agentId: string): Promise<SessionItem[]> {
        const raw = await this._transport.call('DescribeAgentSessionList', {
            Limit: PAGE_LIMIT,
            Filters: [{ Name: 'AgentId', Values: [agentId] }],
        });
        const items = arrayOf<SessionItem>('DescribeAgentSessionList', raw, 'SessionSet');
        for (const item of items) {
            if (item.SessionId) {
                this._agentIds.set(item.SessionId, agentId);
            }
        }
        return items;
    }

    /** 新建会话会启动一个真实沙箱并开始计费（沙箱计费仅云 API 链路） */
    async createSession(agentId: string): Promise<string> {
        const raw = await this._transport.call(
            'CreateAgentSession',
            { AgentId: agentId },
            { agentId },
        );
        const sessionId = requireString('CreateAgentSession', raw, 'SessionId');
        this._agentIds.set(sessionId, agentId);
        return sessionId;
    }

    /** 会话详情（含当前的 ACP 接入点），每次建立 ACP 连接前都要重新查 */
    async describeSession(sessionId: string): Promise<SessionInfo> {
        const raw = await this._transport.call(
            'DescribeAgentSession',
            { SessionId: sessionId },
            { agentId: this._agentIds.get(sessionId) },
        );
        const agentId = requireString('DescribeAgentSession', raw, 'AgentId');
        this._agentIds.set(sessionId, agentId);
        return raw as SessionInfo;
    }

    async agentIdOf(sessionId: string): Promise<string> {
        const cached = this._agentIds.get(sessionId);
        if (cached) {
            return cached;
        }
        const info = await this.describeSession(sessionId);
        return info.AgentId as string;
    }

    /**
     * 最近 100 条消息事件。服务端的 Offset 从最新一条往前数（页内按 Sequence 升序），
     * 所以 `Offset=0` 这一页就是最近的消息。
     */
    async listRecentMessages(sessionId: string): Promise<HistoryEvent[]> {
        const agentId = await this.agentIdOf(sessionId);
        const raw = await this._transport.call(
            'DescribeMessageEventList',
            { AgentId: agentId, SessionId: sessionId, Offset: 0, Limit: PAGE_LIMIT },
            { agentId },
        );
        return arrayOf<HistoryEvent>('DescribeMessageEventList', raw, 'MessageEventSet');
    }

    /** 换取 ACP 数据面的 OneID token（用户级，可跨会话使用） */
    async exchangeAccessToken(): Promise<TokenGrant> {
        const raw = await this._transport.call('DescribeUserAccessToken', {});
        return {
            token: requireString('DescribeUserAccessToken', raw, 'AccessToken'),
            expiresIn: typeof raw.ExpiresIn === 'number' ? raw.ExpiresIn : undefined,
        };
    }

    /**
     * 换取会话产物的预签名下载地址（短期有效，附件下载）。
     * 已知的业务错误码转成给页面看的文案：PENDING 返回 ArtifactNotReady（稍后可重试）、
     * FAILED 返回 ArtifactUnavailable。
     */
    async artifactDownloadUrl(
        artifactId: string,
    ): Promise<{ url: string; fileName?: string; requestId?: string }> {
        const action = 'DescribeSessionArtifactDownloadUrl';
        try {
            const raw = await this._transport.call(action, { ArtifactId: artifactId });
            return {
                url: requireString(action, raw, 'DownloadUrl'),
                fileName: typeof raw.FileName === 'string' ? raw.FileName : undefined,
                requestId: requestIdOf(raw),
            };
        } catch (err) {
            throw toFriendlyArtifactError(err);
        }
    }

    /**
     * 查询会话已登记的产物（最近 100 条，服务端按登记时间倒序）。
     * 事件日志不下发 ARTIFACT 事件，产物登记的权威来源就是这个接口。
     */
    async artifactList(sessionId: string): Promise<ArtifactRecord[]> {
        const raw = await this._transport.call('DescribeSessionArtifactList', {
            SessionId: sessionId,
            Offset: 0,
            Limit: 100,
        });
        const set = raw.ArtifactSet;
        return Array.isArray(set) ? (set as ArtifactRecord[]) : [];
    }
}

/** 产物登记记录（`DescribeSessionArtifactList` 出参，字段与控制台产物管理页一致） */
export interface ArtifactRecord {
    ArtifactId: string;
    /** 文件名（含扩展名） */
    FileName?: string;
    /** 文件沙箱内路径 */
    FilePath?: string;
    /** 文件字节数 */
    FileSizeBytes?: number;
    /** 处理状态：PENDING（处理中）/ READY（已就绪）/ FAILED（失败） */
    Status?: string;
    /** 登记时间（RFC3339 UTC） */
    CreatedTime?: string;
}

/** DescribeSessionArtifactDownloadUrl 的已知业务错误码 → 页面文案（按错误码末段匹配） */
const ARTIFACT_ERROR_TEXTS: Record<string, string> = {
    ArtifactNotReady: '文件处理中，请稍后重试',
    ArtifactUnavailable: '文件处理失败，无法下载',
};

function toFriendlyArtifactError(err: unknown): unknown {
    if (err instanceof ApiError && err.code) {
        const text = ARTIFACT_ERROR_TEXTS[err.code.split('.').pop() ?? ''];
        if (text) {
            return new ApiError(err.status, text, err.requestId, err.code);
        }
    }
    return err;
}
