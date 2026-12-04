/**
 * 中央工作台同源反向代理网关：
 * - 为上游响应体强制施加 32 MiB 字节上限防止 OOM，全链路保留 `checkCurrent()` 切换保护；
 * - 接入客户端断连（`req.on('close')`）自动中止上游 `fetch`；
 * - 对代登录 `login()` 进行 single-flight 去重；
 * - 统一错误响应的 `content-type` 与 `cache-control: no-store` 头并拦截非法 URL 编码。
 */

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const CENTRAL_PREFIX = '/dsh-code-review/central';

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;

export class PayloadTooLargeError extends Error {
    constructor(message = '请求内容超过 2 MiB 限制') {
        super(message);
        this.name = 'PayloadTooLargeError';
    }
}

export async function requestBody(req: IncomingMessage): Promise<Buffer> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of req) {
        const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
        size += bytes.length;
        if (size > MAX_REQUEST_BYTES) throw new PayloadTooLargeError();
        parts.push(bytes);
    }
    return Buffer.concat(parts);
}

async function readBoundedResponseBytes(
    response: Response,
    maxBytes = MAX_RESPONSE_BYTES,
): Promise<Buffer> {
    const contentLength = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('中央返回内容超过 32 MiB 大小限制');
    }
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) return Buffer.concat(chunks, total);
            total += value.byteLength;
            if (total > maxBytes) {
                throw new Error('中央返回内容超过 32 MiB 大小限制');
            }
            chunks.push(value);
        }
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

function sendGatewayError(res: ServerResponse, status: number, message: string): void {
    res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
    });
    res.end(message);
}

export class CentralGateway {
    private target = '';
    private identity = '';
    private generation = 0;
    private readonly sessions = new Map<string, { cookie: string; usedAt: number }>();
    private readonly cookieName: string;
    private login?: () => Promise<string>;
    private inflightLogin: Promise<string> | null = null;

    constructor(namespace = randomBytes(32).toString('base64url')) {
        this.cookieName = `dsh_review_gateway_${createHash('sha256').update(namespace).digest('hex')}`;
    }

    connect(centerUrl: string, identity: string, login?: () => Promise<string>): void {
        if (this.target !== centerUrl || this.identity !== identity) {
            this.sessions.clear();
            this.inflightLogin = null;
            this.generation++;
        }
        this.target = centerUrl;
        this.identity = identity;
        this.login = login;
    }

    close(): void {
        this.generation++;
        this.target = '';
        this.inflightLogin = null;
        this.sessions.clear();
    }

    private runLoginSingleFlight(): Promise<string> {
        if (!this.login) return Promise.resolve('');
        if (!this.inflightLogin) {
            const fn = this.login;
            this.inflightLogin = fn().finally(() => {
                this.inflightLogin = null;
            });
        }
        return this.inflightLogin;
    }

    async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        if (!this.target) {
            sendGatewayError(res, 503, '中央尚未连接');
            return;
        }
        const generation = this.generation;
        const checkCurrent = () => {
            if (generation !== this.generation) throw new Error('中央连接已更换，请刷新工作台');
        };
        const input = new URL(req.url ?? '/', 'http://local');
        const raw = input.pathname.slice(CENTRAL_PREFIX.length) || '/';
        let decoded: string;
        try {
            decoded = decodeURIComponent(raw);
        } catch {
            sendGatewayError(res, 403, '无效的工作台路径');
            return;
        }
        if (
            !input.pathname.startsWith(`${CENTRAL_PREFIX}/`) ||
            /[\\\x00]/.test(decoded) ||
            decoded.split('/').some((part) => part === '..' || part === '.') ||
            decoded.includes('//')
        ) {
            sendGatewayError(res, 403, '无效的工作台路径');
            return;
        }
        if (
            decoded.startsWith('/node-api') ||
            (decoded.startsWith('/api/') && !decoded.startsWith('/api/v1/'))
        ) {
            sendGatewayError(res, 403, '该接口不允许通过工作台访问');
            return;
        }
        const base = new URL(this.target);
        const upstream = new URL(`.${raw}${input.search}`, base);
        if (upstream.origin !== base.origin || !upstream.pathname.startsWith(base.pathname)) {
            sendGatewayError(res, 403, '工作台目标越界');
            return;
        }
        const now = Date.now();
        for (const [id, session] of this.sessions) {
            if (now - session.usedAt > 12 * 60 * 60 * 1000) this.sessions.delete(id);
        }
        let id = new RegExp(`(?:^|;\\s*)${this.cookieName}=([a-zA-Z0-9_-]+)`).exec(
            String(req.headers.cookie ?? ''),
        )?.[1];
        let session = id ? this.sessions.get(id) : undefined;
        if (!session) {
            if (this.sessions.size >= 256) {
                const oldest = this.sessions.keys().next().value;
                if (oldest !== undefined) this.sessions.delete(oldest);
            }
            id = randomBytes(32).toString('base64url');
            session = { cookie: this.login ? await this.runLoginSingleFlight() : '', usedAt: now };
            checkCurrent();
            this.sessions.set(id, session);
            res.setHeader(
                'set-cookie',
                `${this.cookieName}=${id}; HttpOnly; SameSite=Strict; Path=${CENTRAL_PREFIX}/${(req.socket as { encrypted?: boolean }).encrypted ? '; Secure' : ''}`,
            );
        }
        session.usedAt = now;
        const headers: Record<string, string> = {};
        for (const name of ['content-type', 'x-csrf-token', 'accept', 'range', 'idempotency-key']) {
            if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
        }
        if (session.cookie) headers.cookie = session.cookie;
        const data = ['GET', 'HEAD'].includes(req.method ?? 'GET')
            ? undefined
            : await requestBody(req);
        checkCurrent();

        const clientAbort = new AbortController();
        const onClose = () => {
            if (!res.writableEnded) clientAbort.abort();
        };
        req.once('close', onClose);
        try {
            const makeSignal = () =>
                AbortSignal.any([clientAbort.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]);
            let response = await fetch(upstream, {
                method: req.method,
                headers,
                ...(data ? { body: new Uint8Array(data) } : {}),
                redirect: 'manual',
                signal: makeSignal(),
            });
            checkCurrent();
            if (
                response.status === 401 &&
                this.login &&
                req.method === 'GET' &&
                decoded === '/api/v1/auth/session'
            ) {
                await response.body?.cancel().catch(() => undefined);
                session.cookie = await this.runLoginSingleFlight();
                checkCurrent();
                response = await fetch(upstream, {
                    headers: { ...headers, cookie: session.cookie },
                    redirect: 'manual',
                    signal: makeSignal(),
                });
                checkCurrent();
            }
            const cookies = response.headers.getSetCookie();
            for (const cookie of cookies) {
                const match = /^dsh_review_session=([^;]*)/.exec(cookie);
                if (match) {
                    session.cookie = match[1] ? `dsh_review_session=${match[1]}` : '';
                    if (!match[1] && this.login && id) this.sessions.delete(id);
                }
            }
            const location = response.headers.get('location');
            let rewrittenLocation: string | undefined;
            if (location) {
                const redirect = new URL(location, upstream);
                if (
                    redirect.origin !== base.origin ||
                    !redirect.pathname.startsWith(base.pathname)
                ) {
                    await response.body?.cancel().catch(() => undefined);
                    throw new Error('中央返回了非受信重定向');
                }
                rewrittenLocation = `${CENTRAL_PREFIX}/${redirect.pathname.slice(base.pathname.length)}${redirect.search}`;
            }

            const bytes = await readBoundedResponseBytes(response, MAX_RESPONSE_BYTES);
            checkCurrent();

            res.statusCode = response.status;
            for (const name of [
                'content-type',
                'content-security-policy',
                'x-frame-options',
                'x-content-type-options',
                'content-range',
                'accept-ranges',
            ]) {
                const value = response.headers.get(name);
                if (value) res.setHeader(name, value);
            }
            res.setHeader('cache-control', 'no-store');
            if (rewrittenLocation) res.setHeader('location', rewrittenLocation);

            if (response.headers.get('content-type')?.includes('text/html')) {
                const html = bytes
                    .toString('utf8')
                    .replace(
                        /<base\s+href=["']\/["']\s*\/?\s*>/i,
                        `<base href="${CENTRAL_PREFIX}/">`,
                    );
                res.end(html);
            } else {
                res.end(bytes);
            }
        } finally {
            req.off('close', onClose);
        }
    }
}
