/** 页面调用本地 /api 的封装。凭证只存在 sessionStorage，关掉标签页即清除。 */
import type { ArtifactInfo, StreamEvent } from './types';

export type Backend = 'capi' | 'openapi';

/** 云 API 凭证（腾讯云 SecretId / SecretKey，TC3 签名） */
export interface CapiForm {
    secretId: string;
    secretKey: string;
}

/** OpenAPI 凭证（WorkBuddy 企业 ID + API key；ck_ / pt_ 前缀的鉴权方式由 SDK 按前缀处理） */
export interface OpenApiForm {
    enterpriseId: string;
    apiKey: string;
}

/** 两种接入方式的凭证各存一份草稿，切换接入方式时不丢已填内容 */
export interface Credentials {
    backend: Backend;
    capi: CapiForm;
    openapi: OpenApiForm;
}

export interface Item {
    id: string;
    name: string;
}

const STORAGE_KEY = 'managed-agent-demo:credentials';

const EMPTY: Credentials = {
    backend: 'capi',
    capi: { secretId: '', secretKey: '' },
    openapi: { enterpriseId: '', apiKey: '' },
};

let current: Credentials = loadCredentials();

export function loadCredentials(): Credentials {
    try {
        const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '') as Partial<Credentials>;
        return {
            backend: saved.backend === 'openapi' ? 'openapi' : 'capi',
            capi: { ...EMPTY.capi, ...saved.capi },
            openapi: { ...EMPTY.openapi, ...saved.openapi },
        };
    } catch {
        return EMPTY;
    }
}

export function setCredentials(credentials: Credentials) {
    current = credentials;
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(credentials));
}

/** 当前接入方式填完了凭证 */
export function credentialsFilled(c: Credentials): boolean {
    return c.backend === 'openapi'
        ? Boolean(c.openapi.enterpriseId && c.openapi.apiKey)
        : Boolean(c.capi.secretId && c.capi.secretKey);
}

function headers(): HeadersInit {
    const base: Record<string, string> = { 'content-type': 'application/json' };
    if (current.backend === 'openapi') {
        base['x-enterprise-id'] = current.openapi.enterpriseId;
        base['x-api-key'] = current.openapi.apiKey;
    } else {
        base['x-secret-id'] = current.capi.secretId;
        base['x-secret-key'] = current.capi.secretKey;
    }
    return base;
}

function errorText(body: { message?: string; requestId?: string }) {
    const message = body.message ?? '请求失败';
    return body.requestId ? `${message}（requestId: ${body.requestId}）` : message;
}

/** 不传 body 发 GET，传了发 POST */
export async function api<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`/api${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
        throw new Error(errorText(data));
    }
    return data as T;
}

/** 发送一条消息，逐个回调服务端推来的 SSE 事件，本轮结束后返回 */
export async function streamPrompt(
    sessionId: string,
    text: string,
    mcpKey: Record<string, unknown> | undefined,
    onEvent: (event: StreamEvent) => void,
): Promise<void> {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(mcpKey === undefined ? { text } : { text, mcpKey }),
    });
    if (!res.ok || !res.body) {
        throw new Error(errorText(await res.json()));
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            return;
        }
        buffer += value;
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
            if (frame.startsWith('data: ')) {
                onEvent(JSON.parse(frame.slice('data: '.length)) as StreamEvent);
            }
        }
    }
}

/** 产物下载地址的出参：预签名 URL 短期有效，服务端可能附带规范文件名 */
interface ArtifactDownload {
    url: string;
    fileName?: string;
}

/** 换取产物的预签名下载地址。地址短期有效，点击下载时实时换取 */
export function artifactDownloadUrl(
    sessionId: string,
    artifactId: string,
): Promise<ArtifactDownload> {
    return api<ArtifactDownload>(
        `/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/download-url`,
    );
}

/**
 * 下载一个产物：换预签名地址后在当前页经隐藏 `<a download>` 触发浏览器下载。
 * 地址本身是附件下载（响应带 Content-Disposition），跨域也能保存文件。
 */
export async function downloadArtifact(sessionId: string, artifact: ArtifactInfo): Promise<void> {
    const { url, fileName } = await artifactDownloadUrl(sessionId, artifact.artifactId);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName || artifact.fileName;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
}
