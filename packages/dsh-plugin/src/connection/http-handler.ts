/**
 * 连接控制面纯 HTTP 路由与 ControlToken 校验处理器：
 * - 新增独立 `GET /connection/candidates` 端点，配合 `GET /connection?poll=1` 彻底消除 3s 轮询 VCS 子进程风暴；
 * - 非法 JSON 请求体精确返回 `400 bad_request`（而非误落入 409）；
 * - 未知子路径统一返回 404 JSON + `cache-control: no-store`。
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Candidate } from './config.js';
import {
    CENTRAL_PREFIX,
    PayloadTooLargeError,
    requestBody,
    type CentralGateway,
} from './gateway.js';
import type { RuntimeProgress } from './local-runtime.js';
import type { CentralCheck, ConnectionIssue } from './ownership.js';

export const CONNECTION_PREFIX = '/dsh-code-review/connection';

export interface ConnectionHttpHost {
    readonly controlToken: string;
    readonly phase: 'stopped' | 'starting' | 'ready' | 'error';
    readonly runtimeProgress?: RuntimeProgress;
    readonly gateway: CentralGateway;
    listCandidates(sessionId?: string): Promise<Candidate[]>;
    status(
        sessionId?: string,
        options?: { allowCachedRemote?: boolean; skipCandidates?: boolean },
    ): Promise<Record<string, unknown>>;
    test(input: Record<string, unknown>): Promise<CentralCheck & { authenticated: boolean }>;
    apply(input: Record<string, unknown>): Promise<void>;
    disable(forceCentralId?: string): Promise<void>;
    forget(input: Record<string, unknown>): Promise<void>;
    project(input: Record<string, unknown>, sessionId?: string): Promise<void>;
    updateSettings(input: Record<string, unknown>): Promise<void>;
    recordClientError(input: Record<string, unknown>): void;
    describeError(
        error: unknown,
        fallback: string,
        extraSecret?: string,
    ): { message: string; issue?: ConnectionIssue };
    recordLog(message: string, detail?: string): void;
}

class BadJsonBodyError extends Error {
    constructor() {
        super('请求体 JSON 格式无效');
    }
}

function sendJsonResponse(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, {
        'cache-control': 'no-store',
        'content-type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify(payload));
}

function verifyControlToken(req: IncomingMessage, expectedToken: string): boolean {
    const headerToken = req.headers['x-dsh-review-control'];
    const provided = typeof headerToken === 'string' ? Buffer.from(headerToken, 'utf8') : null;
    const expected = Buffer.from(expectedToken, 'utf8');
    return (
        provided !== null &&
        provided.length === expected.length &&
        timingSafeEqual(provided, expected)
    );
}

export async function handleConnectionHttpRequest(
    host: ConnectionHttpHost,
    req: IncomingMessage,
    res: ServerResponse,
): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://local');
    let draftToken: string | undefined;
    try {
        if (url.pathname === CENTRAL_PREFIX) {
            res.writeHead(302, {
                'cache-control': 'no-store',
                location: `${CENTRAL_PREFIX}/${url.search}`,
            });
            res.end();
            return;
        }
        if (url.pathname.startsWith(`${CENTRAL_PREFIX}/`)) {
            if (host.phase !== 'ready') throw new Error('中央尚未就绪，请先检查连接');
            await host.gateway.handle(req, res);
            return;
        }
        if (
            url.pathname !== CONNECTION_PREFIX &&
            !url.pathname.startsWith(`${CONNECTION_PREFIX}/`)
        ) {
            sendJsonResponse(res, 404, { error: { code: 'not_found', message: '未找到路由' } });
            return;
        }

        const endpoint = url.pathname.slice(CONNECTION_PREFIX.length).replace(/\/$/, '');
        const sessionId = url.searchParams.get('sessionId') ?? undefined;

        if (req.method === 'GET' && endpoint === '/progress') {
            sendJsonResponse(res, 200, host.runtimeProgress ?? null);
            return;
        }
        if (req.method === 'GET' && endpoint === '/candidates') {
            const candidates = await host.listCandidates(sessionId);
            sendJsonResponse(res, 200, { candidates });
            return;
        }
        if (req.method === 'GET' && !endpoint) {
            const isPoll = url.searchParams.get('poll') === '1';
            const payload = await host.status(sessionId, {
                allowCachedRemote: isPoll,
                skipCandidates: isPoll,
            });
            sendJsonResponse(res, 200, payload);
            return;
        }

        if (req.method !== 'POST' || !verifyControlToken(req, host.controlToken)) {
            sendJsonResponse(res, 403, {
                error: { code: 'forbidden', message: '插件管理请求校验失败，请刷新页面' },
            });
            return;
        }

        const rawBody = (await requestBody(req)).toString('utf8');
        let parsed: unknown;
        try {
            parsed = rawBody ? JSON.parse(rawBody) : {};
        } catch {
            throw new BadJsonBodyError();
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new BadJsonBodyError();
        }
        const input = parsed as Record<string, unknown>;
        draftToken = typeof input.token === 'string' ? input.token.trim() : undefined;

        let result: unknown = { ok: true };
        if (endpoint === '/test') result = await host.test(input);
        else if (endpoint === '/apply') await host.apply(input);
        else if (endpoint === '/stop') await host.disable();
        else if (endpoint === '/force-stop') {
            if (input.confirm !== true || typeof input.centralId !== 'string') {
                throw new Error('请确认强制退出当前连接');
            }
            await host.disable(input.centralId);
        } else if (endpoint === '/forget') await host.forget(input);
        else if (endpoint === '/projects') await host.project(input, sessionId);
        else if (endpoint === '/settings') await host.updateSettings(input);
        else if (endpoint === '/client-error') host.recordClientError(input);
        else {
            sendJsonResponse(res, 404, { error: { code: 'not_found', message: '未找到路由' } });
            return;
        }

        sendJsonResponse(res, 200, result);
    } catch (error) {
        if (res.headersSent) {
            res.end();
            return;
        }
        if (error instanceof PayloadTooLargeError) {
            sendJsonResponse(res, 413, {
                error: { code: 'bad_request', message: error.message },
            });
            return;
        }
        if (error instanceof BadJsonBodyError) {
            sendJsonResponse(res, 400, {
                error: { code: 'bad_request', message: error.message },
            });
            return;
        }
        if (error instanceof URIError) {
            sendJsonResponse(res, 400, {
                error: { code: 'bad_request', message: '请求路径编码无效' },
            });
            return;
        }
        const { message, issue } = host.describeError(error, '插件中央操作失败', draftToken);
        host.recordLog(message, issue?.detail);
        sendJsonResponse(res, 409, { error: { message, ...issue } });
    }
}
