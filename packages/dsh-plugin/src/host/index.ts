/**
 * DSH Code Review 插件顶层薄装配入口：
 * 仅负责 Cordis 插件生命周期装配、路由注册与公开导出转发，具体服务实现全部归位至 host/dsh/ 与 host/audit/。
 */

import path from 'node:path';
import { discoverCandidates } from '../connection/config.js';
import { CONNECTION_PREFIX, ConnectionController } from '../connection/controller.js';
import { CENTRAL_PREFIX } from '../connection/gateway.js';
import {
    loadManagedNode,
    type ManagedAuditSessions,
    type ManagedHandle,
} from '../managed/managed-config.js';
import { stopDshAuditSession, withDshAuditSessionIdle } from './audit/session-idle.js';
import { executeAuditCli, type StageRunRequest } from './audit/stage-runner.js';
import { registerAuditStageTools, type AuditToolRegistry } from './audit/stage-tools.js';
import { createDshAuditSession } from './dsh/host-services.js';
import {
    hasHostSubagentCapability,
    inspectHostSubagentTurn,
    runDshHostSubagent,
    type RunDshHostSubagentOptions,
} from './dsh/host-subagent.js';
import type {
    AuditSessionHost,
    CredentialService,
    HostContext,
    HostLogger,
    SessionsLike,
    WebRoute,
    WebServerService,
    WorkspaceRegistryLike,
} from './dsh/types.js';
import { debugLog } from './runtime/debug-log.js';
import { dshHome } from './runtime/settings.js';

export { createDshAuditSession, inspectHostSubagentTurn, runDshHostSubagent };
export type {
    AuditSessionHost,
    HostContext,
    HostLogger,
    RunDshHostSubagentOptions,
    WebRoute,
    WebServerService,
};

export const inject = ['webServer'];

export function apply(ctx: HostContext): void {
    const logger = ctx.logger;
    const pluginDir = path.join(dshHome(), 'dsh-code-review');
    debugLog(
        'host',
        '插件启动 apply()',
        {
            platform: process.platform,
            node: process.versions.node,
            electron: process.versions.electron,
            pluginDir,
        },
        pluginDir,
    );
    let managed: ManagedHandle | null = null;
    let disposed = false;
    const shutdown = new AbortController();
    let removeStageTools: (() => void) | undefined;

    const resolveCredential = async (reference: string): Promise<string | undefined> => {
        try {
            const credentials = ctx.get('credentials') as CredentialService | undefined;
            if (!credentials) return undefined;
            const resolved = await credentials.resolve(reference);
            return resolved?.value;
        } catch (error) {
            logger?.warn(
                `dsh-code-review: 读取凭据 ${reference} 失败：${error instanceof Error ? error.message : String(error)}`,
            );
            return undefined;
        }
    };

    const tools = ctx.get('tools') as AuditToolRegistry | undefined;
    const stageCapabilities = {
        auditStageExecutor: executeAuditCli,
        hasAuditHostSubagent: () => hasHostSubagentCapability(ctx),
        auditHostSubagent: (request: StageRunRequest) => runDshHostSubagent(ctx, request),
    };
    const auditSessions: ManagedAuditSessions = {
        ...stageCapabilities,
        auditSessionTools: typeof tools?.register === 'function',
        createAuditSession: (input) => createDshAuditSession(ctx, input),
        stopAuditSession: (sessionId, signal, processStopped) =>
            stopDshAuditSession(
                ctx,
                sessionId,
                AbortSignal.any([signal, shutdown.signal]),
                processStopped,
            ),
        withAuditSessionIdle: (sessionId, requestId, signal, finalize) =>
            withDshAuditSessionIdle(
                ctx,
                sessionId,
                requestId,
                AbortSignal.any([signal, shutdown.signal]),
                finalize,
            ),
    };
    const connection = new ConnectionController({
        directory: pluginDir,
        resolveCredential,
        auditSessions,
        candidates: async (sessionId) => {
            const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
            const sessions = ctx.get('sessions') as SessionsLike | undefined;
            const current = sessionId ? sessions?.get?.(sessionId)?.header?.cwd : undefined;
            return discoverCandidates([
                ...(registry?.list?.() ?? []).map((workspace) => ({ root: workspace.path })),
                ...(current ? [{ root: current, current: true }] : []),
            ]);
        },
    });

    const ready = (async () => {
        if (typeof tools?.register === 'function') {
            removeStageTools = registerAuditStageTools(
                tools,
                (sessionId) =>
                    connection.auditStageApi(sessionId) ?? managed?.auditStageApi(sessionId),
            );
        }
        await connection.init();
        debugLog(
            'host',
            'ConnectionController.init() 完成',
            { configured: connection.configured, disposed },
            pluginDir,
        );
        if (disposed) {
            await connection.stop();
            return;
        }
        if (connection.configured) return;
        managed = await loadManagedNode(
            resolveCredential,
            (error) => {
                connection.attachStaticManaged(managed, error.message);
                debugLog('host', '静态托管中央连接异常', { error: error.message }, pluginDir);
                logger?.warn(`dsh-code-review: 中央连接异常：${error.message}`);
            },
            stageCapabilities,
        );
        if (disposed) {
            await managed?.stop();
            return;
        }
        if (managed) {
            connection.attachStaticManaged(managed);
            debugLog('host', '静态托管节点已启动', undefined, pluginDir);
            logger?.info('dsh-code-review: 静态托管节点已启动');
        }
    })().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        debugLog('host', '插件初始化失败', { error: message }, pluginDir);
        logger?.error(`dsh-code-review: 初始化失败：${message}`);
    });

    const offConnection = ctx.webServer.register({
        kind: 'prefix',
        path: CONNECTION_PREFIX,
        handler: async (req, res) => {
            await ready;
            await connection.handle(req, res);
        },
    });
    const offCentral = ctx.webServer.register({
        kind: 'prefix',
        path: CENTRAL_PREFIX,
        handler: async (req, res) => {
            await ready;
            await connection.handle(req, res);
        },
    });
    ctx.effect(
        () => async () => {
            disposed = true;
            debugLog(
                'host',
                '插件停止 dispose()',
                { configured: connection.configured },
                pluginDir,
            );
            shutdown.abort();
            removeStageTools?.();
            offConnection();
            offCentral();
            const results = await Promise.allSettled([connection.stop(), managed?.stop(), ready]);
            for (const result of results) {
                if (result.status === 'rejected') {
                    logger?.error(`dsh-code-review: 节点停止失败：${String(result.reason)}`);
                }
            }
        },
        'dsh-code-review: http routes',
    );
}
