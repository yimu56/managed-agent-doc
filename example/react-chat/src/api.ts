/** 页面调用本地 /api 的封装。凭证只存在 sessionStorage，关掉标签页即清除。 */
import type { StreamEvent } from './types';

export interface Credentials {
    secretId: string;
    secretKey: string;
}

export interface Item {
    id: string;
    name: string;
}

const STORAGE_KEY = 'managed-agent-demo:credentials';

let current: Credentials = loadCredentials();

export function loadCredentials(): Credentials {
    try {
        return JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '') as Credentials;
    } catch {
        return { secretId: '', secretKey: '' };
    }
}

export function setCredentials(credentials: Credentials) {
    current = credentials;
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(credentials));
}

function headers(): HeadersInit {
    return {
        'content-type': 'application/json',
        'x-secret-id': current.secretId,
        'x-secret-key': current.secretKey,
    };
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
    onEvent: (event: StreamEvent) => void,
): Promise<void> {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ text }),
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
