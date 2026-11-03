/** 直连服务的错误类型。`status` 是返回给页面的 HTTP 状态码。 */

/** 错误码前缀 → 返回给页面的状态码。云 API 与 OpenAPI 的业务错误码同一套 */
const STATUS_BY_CODE_PREFIX: [string, number][] = [
    ['AuthFailure', 401],
    ['UnauthorizedOperation', 403],
    ['ResourceNotFound', 404],
    ['InvalidParameter', 400],
    ['MissingParameter', 400],
    ['LimitExceeded', 429],
    ['RequestLimitExceeded', 429],
];

/** 业务错误码（如 `AuthFailure.SecretIdNotFound`）对应的状态码，不认识的前缀按 502 */
export function statusOfCode(code: string): number {
    return STATUS_BY_CODE_PREFIX.find(([prefix]) => code.startsWith(prefix))?.[1] ?? 502;
}

/** 控制面或数据面返回的错误，带服务端的 requestId，报障时用它查日志 */
export class ApiError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly requestId?: string,
        /** 业务错误码（如 `FailedOperation.ArtifactNotReady`），可能缺失 */
        readonly code?: string,
    ) {
        super(message);
        this.name = 'ApiError';
    }
}

/** ACP 接入点返回了非 2xx。响应体里有服务端的拒绝原因（如 token 无效） */
export class AcpHttpError extends ApiError {
    constructor(status: number, body: string, requestId?: string) {
        const detail = body.trim().slice(0, 200);
        super(
            status,
            `ACP HTTP ${status}${detail ? `: ${detail}` : ''}${requestId ? `（x-request-id: ${requestId}）` : ''}`,
            requestId,
        );
        this.name = 'AcpHttpError';
    }

    /** 401 / 403 重试也不会成功 */
    get retryable(): boolean {
        return this.status !== 401 && this.status !== 403;
    }
}

/** ACP 报文不合规：非 JSON、缺 jsonrpc 字段、缺必需的响应头等 */
export class AcpProtocolError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AcpProtocolError';
    }
}

/** JSON-RPC 的 error 对象，既用于对端返回的错误，也用于我们应答对端请求时的错误 */
export class RpcError extends Error {
    constructor(
        readonly code: number,
        message: string,
        readonly data?: unknown,
    ) {
        super(message);
        this.name = 'RpcError';
    }
}

/** 浏览器断开等原因中止本轮 */
export class AbortError extends Error {
    constructor(message = '本轮已中止') {
        super(message);
        this.name = 'AbortError';
    }
}
