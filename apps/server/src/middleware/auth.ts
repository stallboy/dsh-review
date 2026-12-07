import type { FastifyInstance, FastifyRequest } from 'fastify';
import { record, type JsonRecord } from '@dsh-review/protocol';
import { type LoginRateLimiter, tokenEquals } from '../auth.js';
import type { AuditSchedules } from '../audit-schedule.js';
import type { Commands } from '../commands.js';
import { type CentralDatabase, CentralError, type User } from '../database.js';
import type { DebugLogQueries } from '../debug-logs.js';
import type { Snapshots } from '../snapshots.js';

export interface RequestContext extends FastifyRequest {
    actor: User | null;
    nodeId: string | null;
    csrfToken: string | null;
}

export interface LocalSession {
    readonly user: User;
    readonly csrfToken: string;
}

export interface CentralRouteDeps {
    readonly database: CentralDatabase;
    readonly schedules: AuditSchedules;
    readonly commands: Commands;
    readonly snapshots: Snapshots;
    readonly debugLogQueries: DebugLogQueries;
    readonly loginLimiter: LoginRateLimiter;
    readonly localSession?: LocalSession;
    readonly secureCookies: boolean;
}

export function sessionToken(req: FastifyRequest): string {
    return (
        /(?:^|;\s*)dsh_review_session=([a-zA-Z0-9_-]+)/.exec(
            String(req.headers.cookie ?? ''),
        )?.[1] ?? ''
    );
}

export function routeParam(req: FastifyRequest, key: string): string {
    const map = req.params as Record<string, string | undefined>;
    const value = map[key];
    if (typeof value !== 'string' || !value) {
        throw new CentralError(400, 'bad_request', `缺少路径参数：${key}`);
    }
    return value;
}

export function requestBody(req: FastifyRequest): JsonRecord {
    return record(req.body, 'body');
}

/** 安全读取查询字符串单值参数，防御重复参数数组（?a=1&a=2）导致的运行时异常。 */
export function readQueryString(query: unknown, key: string): string | undefined {
    if (!query || typeof query !== 'object' || Array.isArray(query)) return undefined;
    const raw = (query as Record<string, unknown>)[key];
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) {
        const first = raw.find((item) => typeof item === 'string');
        return typeof first === 'string' ? first : undefined;
    }
    return undefined;
}

export function hasQueryKey(query: unknown, key: string): boolean {
    return Boolean(
        query && typeof query === 'object' && !Array.isArray(query) && Object.hasOwn(query, key),
    );
}

export function requireActor(req: FastifyRequest): User {
    const actor = (req as RequestContext).actor;
    if (!actor) throw new CentralError(401, 'unauthorized', '请先登录');
    return actor;
}

export function requireNodeId(req: FastifyRequest): string {
    const nodeId = (req as RequestContext).nodeId;
    if (!nodeId) throw new CentralError(401, 'unauthorized', '节点凭据无效');
    return nodeId;
}

export function mergeIdempotencyHeader(req: FastifyRequest, input: JsonRecord): JsonRecord {
    const header = req.headers['idempotency-key'];
    if (header === undefined) return input;
    if (typeof header !== 'string' || !header.trim()) {
        throw new CentralError(422, 'bad_request', '请求头 Idempotency-Key 无效');
    }
    const trimmed = header.trim();
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== trimmed) {
        throw new CentralError(
            422,
            'bad_request',
            '请求头 Idempotency-Key 与请求体 idempotencyKey 不一致',
        );
    }
    return input.idempotencyKey === undefined ? { ...input, idempotencyKey: trimmed } : input;
}

function canonicalPathname(req: FastifyRequest): string {
    if (req.url.startsWith('//')) {
        throw new CentralError(400, 'bad_request', '请求路径无效');
    }
    if (req.routeOptions.url) return req.routeOptions.url;
    const rawPathname = new URL(req.url, 'http://local').pathname;
    let decoded: string;
    try {
        decoded = decodeURIComponent(rawPathname);
    } catch {
        throw new CentralError(400, 'bad_request', '请求路径编码无效');
    }
    if (decoded.startsWith('//')) {
        throw new CentralError(400, 'bad_request', '请求路径无效');
    }
    return decoded;
}

export function registerAuthMiddleware(app: FastifyInstance, deps: CentralRouteDeps): void {
    const { database, schedules, localSession } = deps;

    app.addHook('onRequest', async (raw, reply) => {
        const req = raw as RequestContext;
        reply
            .header('x-content-type-options', 'nosniff')
            .header('x-frame-options', 'SAMEORIGIN')
            .header('cache-control', 'no-store');

        if (
            localSession &&
            (req.raw.socket.localAddress !== '127.0.0.1' ||
                req.headers.host !== `127.0.0.1:${req.raw.socket.localPort}`)
        ) {
            throw new CentralError(403, 'forbidden', '本机中央只接受回环地址访问');
        }

        const pathname = canonicalPathname(req);
        if (pathname.startsWith('/node-api/')) {
            const token =
                /^Bearer ([a-zA-Z0-9_-]+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ??
                '';
            req.nodeId = database.nodeIdentity(token);
        } else if (
            pathname.startsWith('/api/v1/') &&
            !['/api/v1/auth/login', '/api/v1/info'].includes(pathname)
        ) {
            const session = localSession ?? database.session(sessionToken(req));
            req.actor = session.user;
            req.csrfToken = session.csrfToken;
            if (
                !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
                !tokenEquals(req.headers['x-csrf-token'], session.csrfToken)
            ) {
                throw new CentralError(403, 'csrf_mismatch', '请求校验失败，请刷新登录状态');
            }
        }

        if (
            req.nodeId ||
            (req.actor &&
                /^\/api\/v1\/(?:projects|tasks|commands|nodes|workbench)(?:\/|$)/.test(pathname))
        ) {
            schedules.expire();
        }
    });
}
