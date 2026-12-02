import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { stopDshAuditSession, withDshAuditSessionIdle } from './audit-session-idle.js';
import path from 'node:path';
import {
    executeAuditCli,
    type StageRunOutcome,
    type StageRunRequest,
} from './audit-stage-runner.js';
import { parseJsonPayload } from './dsh-stream.js';
import type { ApiDeps } from './api-context.js';
import { registerAuditStageTools, type AuditToolRegistry } from './audit-stage-tools.js';
import { debugLog } from './debug-log.js';
import { canonicalRepoKey, sameRepoRoot } from './recovery-store.js';
import { dshHome } from './settings.js';
import { ApiError } from './types.js';
import {
    loadManagedNode,
    type ManagedAuditSessions,
    type ManagedHandle,
} from '../managed/managed-config.js';
import { ConnectionController, CONNECTION_PREFIX } from '../connection/controller.js';
import { discoverCandidates, resolveWorktree } from '../connection/config.js';
import { CENTRAL_PREFIX } from '../connection/gateway.js';

export interface HostLogger {
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
    error(message: string, ...args: unknown[]): void;
}

interface CredentialRef {
    readonly __brand?: unknown;
}

interface CredentialService {
    resolve(reference: CredentialRef | string): Promise<{ value: string } | undefined>;
}

export interface WebRoute {
    kind: 'exact' | 'prefix';
    path: string;
    handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

export interface WebServerService {
    register(route: WebRoute): () => void;
}

export interface HostContext {
    webServer: WebServerService;
    effect(callback: () => void | (() => void | Promise<void>), label?: string): void;
    inject(services: string[], callback: (ctx: HostContext) => void): void;
    get(name: string): unknown;
    on?(event: string, listener: (...args: any[]) => void): (() => void) | void;
    logger?: HostLogger;
}

/** 对应宿主 sessionController 接口，客户端从 ctx.remote.session 访问同一能力。 */
interface DshSessionController {
    create(request: { workspaceId?: string; cwd?: string }): Promise<{ sessionId?: unknown }>;
    rename?(request: { sessionId: string; title: string }): Promise<unknown>;
    prompt(
        request: {
            requestId: string;
            sessionId: string;
            mode: 'queue' | 'steer';
            content: Array<{ type: 'text'; text: string }>;
        },
        signal: AbortSignal,
    ): Promise<{ accepted?: unknown }>;
}

interface WorkspaceLike {
    id: string;
    path: string;
}

interface WorkspaceRegistryLike {
    resolveByPath?(path: string): Promise<WorkspaceLike | undefined>;
    list?(): WorkspaceLike[];
}

interface SessionLike {
    readonly header?: { cwd?: string };
}

interface SessionsLike {
    get?(id: string): SessionLike | undefined;
}

interface AgentLike {
    readonly id: string;
}

interface AgentsLike {
    get?(id: string): AgentLike | undefined;
}

type ApprovalPolicy = 'ask' | 'never';

interface PermissionPresetsLike {
    current(session: SessionLike): string;
    set(session: SessionLike, name: string): void;
}

interface ApprovalLike {
    setPolicy(agent: AgentLike, policy: ApprovalPolicy): void;
    overrideOf(session: SessionLike): ApprovalPolicy | undefined;
}

export interface AuditSessionHost {
    get(name: string): unknown;
    on?(event: string, listener: (...args: any[]) => void): (() => void) | void;
    logger?: HostLogger;
}

export const inject = ['webServer'];

function samePath(left: string, right: string): boolean {
    return sameRepoRoot(left, right);
}

function describeSessionError(error: unknown): string {
    if (error instanceof Error) {
        const code = (error as { code?: unknown }).code;
        return typeof code === 'string' && code.length > 0
            ? `${error.message}（${code}）`
            : error.message;
    }
    return String(error);
}

/** 新会话继承打开面板时选定的权限与审批策略，避免无人值守的门禁退回部署默认值后卡在审批。 */
function inheritOwnerPolicy(
    host: AuditSessionHost,
    ownerSessionId: string,
    auditSessionId: string,
): { preset?: string; approval?: ApprovalPolicy } {
    if (!ownerSessionId || ownerSessionId === auditSessionId) return {};
    const sessions = host.get('sessions') as SessionsLike | undefined;
    const owner = sessions?.get?.(ownerSessionId);
    const audit = sessions?.get?.(auditSessionId);
    if (!owner || !audit) return {};
    const inherited: { preset?: string; approval?: ApprovalPolicy } = {};

    const presets = host.get('permissionPresets') as PermissionPresetsLike | undefined;
    if (presets?.current && presets.set) {
        try {
            const name = presets.current(owner);
            if (name && name !== 'custom') {
                presets.set(audit, name);
                inherited.preset = name;
            }
        } catch (error) {
            host.logger?.warn(`dsh-code-review: 继承权限预设失败：${describeSessionError(error)}`);
        }
    }

    const approval = host.get('approval') as ApprovalLike | undefined;
    const policy = approval?.overrideOf?.(owner);
    if (!inherited.preset && policy && approval?.setPolicy) {
        const agent = (host.get('agents') as AgentsLike | undefined)?.get?.(auditSessionId);
        if (agent) {
            try {
                approval.setPolicy(agent, policy);
                inherited.approval = policy;
            } catch (error) {
                host.logger?.warn(
                    `dsh-code-review: 继承审批策略失败：${describeSessionError(error)}`,
                );
            }
        }
    } else if (policy) {
        inherited.approval = policy;
    }
    return inherited;
}

export async function createDshAuditSession(
    host: AuditSessionHost,
    input: Parameters<NonNullable<ApiDeps['createAuditSession']>>[0],
): Promise<{ sessionId: string }> {
    return createDshSession(host, input, '审查');
}

/** 将会话挂到 cwd 对应的工作区，才能让侧栏在正确的工作区展示它。 */
async function createDshSession(
    host: AuditSessionHost,
    input: Parameters<NonNullable<ApiDeps['createAuditSession']>>[0],
    label: string,
): Promise<{ sessionId: string }> {
    const controller = host.get('sessionController') as DshSessionController | undefined;
    if (
        !controller ||
        typeof controller.create !== 'function' ||
        typeof controller.prompt !== 'function'
    ) {
        const message = `当前 DSH Host 未挂载 sessionController，无法创建${label}会话（请确认 DSH 版本包含 API Session 控制服务）`;
        if (input.requireWorkspace) throw new ApiError(412, 'not_configured', message);
        throw new Error(message);
    }
    const registry = host.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
    let workspace: WorkspaceLike | undefined;
    if (!input.cwdOnly) {
        try {
            workspace = await registry?.resolveByPath?.(input.cwd);
        } catch (error) {
            host.logger?.warn(
                `dsh-code-review: 按路径解析工作区失败：${describeSessionError(error)}`,
            );
        }
        if (!workspace) {
            workspace = registry?.list?.().find((item) => samePath(item.path, input.cwd));
        }
    }
    if (input.requireWorkspace) {
        const root = await realpath(input.cwd);
        const candidates = new Map(
            (registry?.list?.() ?? []).map((candidate) => [candidate.id, candidate]),
        );
        if (workspace) candidates.set(workspace.id, workspace);
        const paths = await Promise.all(
            [...candidates.values()].map(async (candidate) => ({
                candidate,
                directory: await realpath(candidate.path).catch(() => null),
            })),
        );
        const exact = paths.filter(
            ({ directory }) => directory !== null && sameRepoRoot(directory, root),
        );
        const rootKey = canonicalRepoKey(root);
        const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
        const matches =
            label === '审查' || exact.length
                ? exact
                : (
                      await Promise.all(
                          paths.map(async (entry) => {
                              if (
                                  !entry.directory ||
                                  !canonicalRepoKey(entry.directory).startsWith(rootPrefix)
                              )
                                  return null;
                              const worktree = await resolveWorktree(entry.directory).catch(
                                  () => null,
                              );
                              return worktree?.root && sameRepoRoot(worktree.root, root)
                                  ? entry
                                  : null;
                          }),
                      )
                  ).filter((entry) => entry !== null);
        if (matches.length !== 1) {
            const detail = matches.length
                ? 'DSH 中有多个项目匹配同一审查工作副本'
                : 'DSH 中找不到审查工作副本所属的项目，请登记工作副本根目录';
            throw new ApiError(412, 'not_configured', `${detail}：${input.cwd}`);
        }
        workspace = matches[0]!.candidate;
    }
    if (label === '审查' && workspace) {
        const wsReal = await realpath(workspace.path).catch(() => null);
        const inputReal = await realpath(input.cwd);
        if (!wsReal || !sameRepoRoot(wsReal, inputReal)) workspace = undefined;
    }
    input.signal?.throwIfAborted();
    let created: { sessionId?: unknown };
    try {
        created = workspace
            ? await controller.create({ workspaceId: workspace.id })
            : await controller.create({ cwd: input.cwd });
    } catch (error) {
        throw new Error(`创建 DSH ${label}会话失败：${describeSessionError(error)}`);
    }
    const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : '';
    if (!sessionId) throw new Error(`创建 DSH ${label}会话未返回 sessionId`);
    // 拿到 sessionId 后立即回调登记，缩小会话已创建但占用/租约尚未记录 sessionId 的窗口。
    await input.onCreated?.(sessionId);
    if (controller.rename) {
        try {
            await controller.rename({ sessionId, title: input.title });
        } catch (error) {
            host.logger?.warn(
                `dsh-code-review: ${label}会话改名失败：${describeSessionError(error)}`,
            );
        }
    }
    const inherited: ReturnType<typeof inheritOwnerPolicy> =
        label === '审查' ? {} : inheritOwnerPolicy(host, input.ownerSessionId ?? '', sessionId);
    try {
        const prompted = await controller.prompt(
            {
                requestId: input.requestId ?? `dsh-code-review-${randomUUID()}`,
                sessionId,
                mode: 'queue',
                content: [{ type: 'text', text: input.prompt }],
            },
            AbortSignal.any([AbortSignal.timeout(60_000), ...(input.signal ? [input.signal] : [])]),
        );
        if (prompted?.accepted !== true) throw new Error(`DSH 未接受${label}提示词`);
    } catch (error) {
        throw new Error(`发送${label}任务失败：${describeSessionError(error)}`);
    }
    host.logger?.info(
        `dsh-code-review: 已创建${label}会话 ${sessionId}（workspace=${workspace?.id ?? 'cwd'}，title=${input.title}，` +
            `preset=${inherited.preset ?? 'default'}，approval=${inherited.approval ?? 'default'}）`,
    );
    return { sessionId };
}

/** 桌面宿主内建独立子会话执行器：仅当宿主提供完整 sessionController/agents 能力且策略允许降级或 direct 时调用。 */
async function runDshHostSubagent(
    host: AuditSessionHost,
    request: StageRunRequest,
): Promise<StageRunOutcome> {
    const controller = host.get('sessionController') as
        | (DshSessionController & {
              cancel?(request: { sessionId: string }): unknown;
              wait?(
                  request: { sessionId: string; timeoutMs: number; maxMessages: number },
                  signal: AbortSignal,
              ): Promise<{ reason: string; state: { active: boolean; running: boolean } }>;
          })
        | undefined;
    const agents = host.get('agents') as
        | {
              get?(id: string):
                  | {
                        session?: {
                            snapshotEvents?(
                                from: number,
                            ): ReadonlyArray<{
                                type?: string;
                                data?: {
                                    message?: {
                                        role?: string;
                                        content?: Array<{ type?: string; text?: string }>;
                                    };
                                };
                            }>;
                        };
                    }
                  | undefined;
          }
        | undefined;
    if (
        typeof controller?.create !== 'function' ||
        typeof controller.prompt !== 'function' ||
        typeof controller.wait !== 'function' ||
        typeof agents?.get !== 'function'
    ) {
        return {
            ok: false,
            reason: 'unavailable',
            diagnostic: '当前 DSH 宿主未提供完整内建子会话控制能力（sessionController/agents）',
        };
    }

    const promptWithSchema = [
        request.prompt,
        '',
        '## 输出 JSON Schema（必须严格满足并仅输出合法 JSON 对象）',
        '```json',
        JSON.stringify(request.schema, null, 2),
        '```',
    ].join('\n');

    const deadline = Date.now() + Math.max(10_000, request.timeoutMs);
    const timeoutController = new AbortController();
    const timer = setTimeout(
        () => timeoutController.abort(new Error('host_subagent_timeout')),
        Math.max(10_000, request.timeoutMs),
    );
    timer.unref?.();
    const combinedSignal = AbortSignal.any([request.signal, timeoutController.signal]);

    let sessionId = '';
    try {
        // 优先匹配已登记的 DSH 工作区（确保继承项目上下文与分组），临时仓库（如自检）回退 cwd。
        let matchedWorkspaceId: string | undefined;
        try {
            const registry = host.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
            if (registry) {
                const targetReal = await realpath(request.cwd).catch(() => path.resolve(request.cwd));
                const byPath = await registry.resolveByPath?.(request.cwd).catch(() => undefined);
                if (byPath?.path) {
                    const byPathReal = await realpath(byPath.path).catch(() => path.resolve(byPath.path));
                    if (sameRepoRoot(byPathReal, targetReal)) matchedWorkspaceId = byPath.id;
                }
                if (!matchedWorkspaceId && typeof registry.list === 'function') {
                    for (const ws of registry.list()) {
                        const wsReal = await realpath(ws.path).catch(() => path.resolve(ws.path));
                        if (sameRepoRoot(wsReal, targetReal)) {
                            matchedWorkspaceId = ws.id;
                            break;
                        }
                    }
                }
            }
        } catch {
            matchedWorkspaceId = undefined;
        }
        const created = matchedWorkspaceId
            ? await controller.create({ workspaceId: matchedWorkspaceId })
            : await controller.create({ cwd: request.cwd });
        sessionId = typeof created?.sessionId === 'string' ? created.sessionId : '';
        if (!sessionId) {
            return { ok: false, reason: 'failed', diagnostic: 'DSH 宿主创建子会话未返回 sessionId' };
        }
        debugLog('host-subagent', '已创建宿主内建子会话', {
            stage: request.stage,
            sessionId,
            workspaceId: matchedWorkspaceId ?? null,
            cwd: request.cwd,
        });
        await controller
            .rename?.({ sessionId, title: `审查子阶段（${request.stage}）` })
            .catch(() => undefined);
        const promptRequestId = `dsh-stage-${randomUUID()}`;
        const prompted = await controller.prompt(
            {
                requestId: promptRequestId,
                sessionId,
                mode: 'queue',
                content: [{ type: 'text', text: promptWithSchema }],
            },
            combinedSignal,
        );
        if (prompted?.accepted !== true) {
            return { ok: false, reason: 'failed', diagnostic: 'DSH 宿主子会话拒绝受理提示词' };
        }
        while (!combinedSignal.aborted) {
            const left = Math.max(1_000, deadline - Date.now());
            const waited = await controller.wait(
                { sessionId, timeoutMs: Math.min(30_000, left), maxMessages: 1 },
                combinedSignal,
            );
            const state = waited.state as {
                active?: boolean;
                running?: boolean;
                queue?: unknown[] | null;
                pendingInput?: unknown[];
            };
            if (!state.active) break;
            if (waited.reason === 'input-required') {
                debugLog('host-subagent', '宿主子会话暂停等待交互审批', {
                    stage: request.stage,
                    sessionId,
                });
                return {
                    ok: false,
                    reason: 'failed',
                    diagnostic:
                        'DSH 宿主内建子会话因需要交互审批而暂停，无法在非交互阶段自动继续（请检查桌面权限预设或在节点配置中设置 dshCommand）',
                };
            }
            const queueEmpty = !Array.isArray(state.queue) || state.queue.length === 0;
            const pendingEmpty =
                !Array.isArray(state.pendingInput) || state.pendingInput.length === 0;
            if (waited.reason === 'idle' && !state.running && queueEmpty && pendingEmpty) {
                const evs = agents.get(sessionId)?.session?.snapshotEvents?.(0) ?? [];
                const hasAssistantReply = evs.some((ev) => ev?.type === 'assistant/message');
                if (hasAssistantReply) break;
            }
        }
        if (request.signal.aborted) {
            return { ok: false, reason: 'aborted', diagnostic: '宿主子会话阶段已取消' };
        }
        if (timeoutController.signal.aborted) {
            return { ok: false, reason: 'timeout', diagnostic: '宿主子会话阶段超时' };
        }
        const events = agents.get(sessionId)?.session?.snapshotEvents?.(0) ?? [];
        for (let i = events.length - 1; i >= 0; i -= 1) {
            const ev = events[i];
            if (ev?.type !== 'assistant/message') continue;
            const parts = ev.data?.message?.content ?? [];
            const text = parts
                .filter((p) => p?.type === 'text' && typeof p.text === 'string')
                .map((p) => p.text!)
                .join('\n')
                .trim();
            if (!text) continue;
            const parsed = parseJsonPayload(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { ok: true, output: parsed, executorUsed: 'dsh-subagent' };
            }
        }
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: 'DSH 宿主子会话未输出合法结构化 JSON 对象',
        };
    } catch (error) {
        if (request.signal.aborted) {
            return { ok: false, reason: 'aborted', diagnostic: '宿主子会话阶段已取消' };
        }
        if (timeoutController.signal.aborted) {
            return { ok: false, reason: 'timeout', diagnostic: '宿主子会话阶段超时' };
        }
        return {
            ok: false,
            reason: 'failed',
            diagnostic: `DSH 宿主子会话执行失败：${describeSessionError(error)}`,
        };
    } finally {
        clearTimeout(timer);
        if (sessionId && typeof controller.cancel === 'function') {
            try {
                await controller.cancel({ sessionId });
            } catch {
                /* ignore */
            }
        }
    }
}

function hasHostSubagentCapability(host: AuditSessionHost): boolean {
    const controller = host.get('sessionController') as Record<string, unknown> | undefined;
    const agents = host.get('agents') as Record<string, unknown> | undefined;
    const ok =
        typeof controller?.['create'] === 'function' &&
        typeof controller?.['prompt'] === 'function' &&
        typeof controller?.['wait'] === 'function' &&
        typeof agents?.['get'] === 'function';
    if (!ok) {
        debugLog('host-subagent', '运行时探测桌面宿主子会话能力未就绪', {
            hasController: Boolean(controller),
            hasCreate: typeof controller?.['create'] === 'function',
            hasPrompt: typeof controller?.['prompt'] === 'function',
            hasWait: typeof controller?.['wait'] === 'function',
            hasAgents: Boolean(agents),
            hasAgentsGet: typeof agents?.['get'] === 'function',
        });
    }
    return ok;
}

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
    // 注意：不能在 apply(ctx) 同步阶段提前求值 hasHostSubagentCapability(ctx)，
    // 因为本插件仅 inject=['webServer']，sessionController 与 agents 可能在稍后挂载，须改为运行时懒探测。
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
        directory: path.join(dshHome(), 'dsh-code-review'),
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
            debugLog('host', '插件停止 dispose()', { configured: connection.configured }, pluginDir);
            shutdown.abort();
            removeStageTools?.();
            offConnection();
            offCentral();
            const results = await Promise.allSettled([connection.stop(), managed?.stop(), ready]);
            for (const result of results)
                if (result.status === 'rejected')
                    logger?.error(`dsh-code-review: 节点停止失败：${String(result.reason)}`);
        },
        'dsh-code-review: http routes',
    );
}
