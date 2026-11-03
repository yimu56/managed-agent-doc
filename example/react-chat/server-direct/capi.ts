/**
 * 云 API 传输：腾讯云官方通用客户端负责 TC3 签名、拆 `Response` 外层、把
 * `Response.Error` 转成异常。这里只把异常转成带状态码的 `ApiError`。
 */
import { CommonClient } from 'tencentcloud-sdk-nodejs-common';
import type { ControlPlaneTransport } from './control-plane.ts';
import { ApiError, statusOfCode } from './errors.ts';

const ENDPOINT = 'workbuddyenterprise.ap-beijing.tencentcloudapi.com';
const API_VERSION = '2026-07-09';
const REGION = 'ap-beijing';
/** 单次请求超时（秒） */
const TIMEOUT_S = 30;

function toApiError(action: string, err: unknown): ApiError {
    const raw = (err ?? {}) as { code?: unknown; requestId?: unknown };
    const message = err instanceof Error ? err.message : String(err);
    const requestId =
        typeof raw.requestId === 'string' && raw.requestId ? raw.requestId : undefined;
    const code = typeof raw.code === 'string' ? raw.code : '';
    if (!code) {
        // 没有错误码：请求没有到达服务端或没有收到响应
        return new ApiError(502, `云 API ${action} 请求失败：${message}`, requestId);
    }
    return new ApiError(statusOfCode(code), `${message}（${code}）`, requestId, code);
}

export class CapiTransport implements ControlPlaneTransport {
    private readonly _client: CommonClient;

    constructor(secretId: string, secretKey: string) {
        this._client = new CommonClient(ENDPOINT, API_VERSION, {
            credential: { secretId, secretKey },
            region: REGION,
            profile: {
                language: 'zh-CN',
                httpProfile: { endpoint: ENDPOINT, reqTimeout: TIMEOUT_S },
            },
        });
    }

    /** 云 API 不用 `scope`：会话详情等接口只按 SessionId 寻址 */
    async call(action: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
        try {
            return (await this._client.request(action, params)) as Record<string, unknown>;
        } catch (err) {
            throw toApiError(action, err);
        }
    }
}
