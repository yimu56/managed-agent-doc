/**
 * 数据面 token 缓存：到期前 5 分钟换新；多个请求同时需要换取时只发一次请求；
 * 收到 401 时作废缓存。
 */
import type { TokenGrant } from './control-plane.ts';

/** 到期前多久换新 */
const LEEWAY_MS = 5 * 60 * 1000;
/** 服务端没给有效期时按 1 小时计算 */
const DEFAULT_TTL_S = 3600;

export class TokenCache {
    private _token?: string;
    private _expiresAt = 0;
    private _pending?: Promise<string>;
    /** 每次作废加 1：作废前发出的换取请求返回后不写入缓存，避免覆盖新 token */
    private _epoch = 0;

    constructor(private readonly _exchange: () => Promise<TokenGrant>) {}

    get(): Promise<string> {
        if (this._token && Date.now() < this._expiresAt - LEEWAY_MS) {
            return Promise.resolve(this._token);
        }
        if (!this._pending) {
            const epoch = this._epoch;
            const pending = this._refresh(epoch).finally(() => {
                if (this._pending === pending) {
                    this._pending = undefined;
                }
            });
            this._pending = pending;
        }
        return this._pending;
    }

    invalidate(): void {
        this._token = undefined;
        this._expiresAt = 0;
        this._pending = undefined;
        this._epoch++;
    }

    private async _refresh(epoch: number): Promise<string> {
        const grant = await this._exchange();
        if (this._epoch === epoch) {
            const ttl = grant.expiresIn && grant.expiresIn > 0 ? grant.expiresIn : DEFAULT_TTL_S;
            this._token = grant.token;
            this._expiresAt = Date.now() + ttl * 1000;
        }
        return grant.token;
    }
}
