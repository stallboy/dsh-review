import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { ProtocolError } from '@dsh-review/protocol';
import { AuditSchedules } from './audit-schedule.js';
import { LoginRateLimiter, secret } from './auth.js';
import { Commands } from './commands.js';
import { CentralDatabase, CentralError, type User } from './database.js';
import { DebugLogQueries } from './debug-logs.js';
import { registerAuthMiddleware, type CentralRouteDeps } from './middleware/auth.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerCommandRoutes } from './routes/commands.js';
import { registerNodeApiRoutes } from './routes/node-api.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerStaticRoutes } from './routes/static.js';
import { Snapshots } from './snapshots.js';

export interface CentralOptions {
    dataDir: string;
    clock?: () => Date;
    secureCookies?: boolean;
    webDir?: string;
}

declare module 'fastify' {
    interface FastifyInstance {
        database: CentralDatabase;
    }
}

export type CentralApp = FastifyInstance;

function describeUniqueConstraint(message: string): string {
    if (/users\.username/.test(message)) return '用户名已存在';
    if (/users\.review_identity/.test(message)) return '审核身份已被占用';
    if (/projects\.node_id,\s*projects\.workspace_id/.test(message)) return '该工作副本已被绑定';
    if (/commands\.project_id,\s*commands\.idempotency_key/.test(message)) return '幂等键冲突';
    return '该工作副本或标识已被使用';
}

export async function createCentralApp(options: CentralOptions): Promise<CentralApp> {
    return buildCentralApp(options, new CentralDatabase(options.dataDir, options.clock));
}

export async function createOwnedCentralApp(
    dataDir: string,
    input: Parameters<CentralDatabase['initializeOwned']>[0],
) {
    const database = new CentralDatabase(dataDir);
    try {
        const { user, node } = database.initializeOwned(input);
        const app = await buildCentralApp({ dataDir }, database, user);
        return { app, node };
    } catch (error) {
        database.close();
        throw error;
    }
}

async function buildCentralApp(
    options: CentralOptions,
    database: CentralDatabase,
    localUser?: User,
): Promise<CentralApp> {
    const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
    const localSession = localUser ? { user: localUser, csrfToken: secret() } : undefined;
    const schedules = new AuditSchedules(database);
    const commands = new Commands(database, schedules);
    const snapshots = new Snapshots(database, schedules);
    const debugLogQueries = new DebugLogQueries(database);
    const loginLimiter = new LoginRateLimiter({ now: () => database.clock().getTime() });

    app.decorate('database', database);
    app.decorateRequest('actor', null);
    app.decorateRequest('nodeId', null);
    app.decorateRequest('csrfToken', null);
    app.addHook('onClose', async () => database.close());
    app.addContentTypeParser(
        'application/octet-stream',
        { parseAs: 'buffer', bodyLimit: 8 * 1024 * 1024 },
        (_req, bytes, done) => done(null, bytes),
    );

    const deps: CentralRouteDeps = {
        database,
        schedules,
        commands,
        snapshots,
        debugLogQueries,
        loginLimiter,
        ...(localSession ? { localSession } : {}),
        secureCookies: Boolean(options.secureCookies),
    };

    registerAuthMiddleware(app, deps);

    app.setErrorHandler((error, req, reply) => {
        if (error instanceof CentralError) {
            return reply.status(error.status).send({
                error: {
                    code: error.code,
                    message: error.message,
                    ...(error.details !== undefined ? { details: error.details } : {}),
                },
            });
        }
        if (error instanceof ProtocolError) {
            return reply
                .status(error.status)
                .send({ error: { code: error.code, message: error.message } });
        }
        const detail = error as Error & { statusCode?: number };
        if (/UNIQUE constraint failed/.test(detail.message)) {
            return reply.status(409).send({
                error: { code: 'conflict', message: describeUniqueConstraint(detail.message) },
            });
        }
        if (detail.statusCode && detail.statusCode < 500) {
            return reply
                .status(detail.statusCode)
                .send({ error: { code: 'bad_request', message: '请求格式无效' } });
        }
        console.error(
            JSON.stringify({
                level: 'error',
                service: 'dsh-review-central',
                method: req.method,
                url: req.url,
                message: detail.message ?? String(error),
                stack: detail.stack,
            }),
        );
        return reply.status(500).send({ error: { code: 'internal', message: '中央服务内部错误' } });
    });

    registerAuthRoutes(app, deps);
    registerProjectRoutes(app, deps);
    registerCommandRoutes(app, deps);
    registerNodeApiRoutes(app, deps);
    registerStaticRoutes(
        app,
        options.webDir ?? fileURLToPath(new URL('./public/', import.meta.url)),
    );

    await app.ready();
    return app;
}
