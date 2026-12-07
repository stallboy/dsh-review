import type { FastifyInstance } from 'fastify';
import { PROTOCOL_VERSION, textValue, type Session } from '@dsh-review/protocol';
import { CentralError } from '../database.js';
import {
    requestBody,
    sessionToken,
    type CentralRouteDeps,
    type RequestContext,
} from '../middleware/auth.js';

export const CENTRAL_REGISTRATION_CAPABILITIES = {
    executionConfigHash: true,
    workspaceIssues: true,
    auditSelfTest: true,
    auditAutoFix: true,
    taskDebugLogs: true,
} as const;

export function registerAuthRoutes(app: FastifyInstance, deps: CentralRouteDeps): void {
    const { database, loginLimiter, localSession, secureCookies } = deps;

    app.get('/health', async () => ({
        status: 'ok',
        service: 'dsh-review-central',
        protocolVersion: PROTOCOL_VERSION,
    }));

    app.get('/api/v1/info', async () => ({
        centralId: database.centralId,
        protocolVersion: PROTOCOL_VERSION,
        registrationCapabilities: { ...CENTRAL_REGISTRATION_CAPABILITIES },
    }));

    app.post('/api/v1/auth/login', async (req, reply) => {
        const input = requestBody(req);
        const username = textValue(input.username, 'username', 80);
        const password = textValue(input.password, 'password', 256);
        const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
        const verdict = loginLimiter.check(clientIp, username);
        if (!verdict.allowed) {
            reply.header('retry-after', String(verdict.retryAfterSec));
            throw new CentralError(
                429,
                'rate_limited',
                `登录失败次数过多，请 ${verdict.retryAfterSec} 秒后再试`,
            );
        }

        try {
            if (localSession) {
                await database.authenticateUserAsync(username, password);
                loginLimiter.recordSuccess(clientIp, username);
                const payload: Session = { ...localSession, localAccess: true };
                return payload;
            }
            const result = await database.loginAsync(username, password);
            loginLimiter.recordSuccess(clientIp, username);
            reply.header(
                'set-cookie',
                `dsh_review_session=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secureCookies ? '; Secure' : ''}`,
            );
            const payload: Session = { user: result.user, csrfToken: result.csrfToken };
            return payload;
        } catch (error) {
            if (error instanceof CentralError && error.status === 401) {
                loginLimiter.recordFailure(clientIp, username);
            }
            throw error;
        }
    });

    app.get('/api/v1/auth/session', async (req) => {
        const context = req as RequestContext;
        return {
            user: context.actor,
            csrfToken: context.csrfToken,
            ...(localSession ? { localAccess: true as const } : {}),
        };
    });

    app.post('/api/v1/auth/logout', async (req, reply) => {
        database.logout(sessionToken(req));
        reply.header(
            'set-cookie',
            `dsh_review_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookies ? '; Secure' : ''}`,
        );
        return { ok: true };
    });

    app.get('/api/v1/users', async () => ({ users: database.listReviewUsers() }));
}
