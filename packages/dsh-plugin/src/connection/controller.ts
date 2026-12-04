/**
 * 插件中央连接主控制器（AC-PLUGIN-CENTRAL-02 / AC-PLUGIN-CENTRAL-04 / AC-SETTINGS-01）：
 * - 委托 `central-client.ts`、`http-handler.ts` 与 `status-view.ts` 分层解耦；
 * - 修复 `applyConnection` / `project` / `updateSettings` 写盘先于重连的撕裂态（先重连后落盘 + 失败回滚快照并关闭 gateway）；
 * - 支持独立 `listCandidates()` 供 `GET /connection/candidates` 按需调用，`GET /connection?poll=1` 不再触发 VCS 子进程风暴；
 * - 修复 `recordClientError()` 补传 `this.options.directory` 以正确落盘调试日志。
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { debugLog } from '../host/runtime/debug-log.js';
import {
    normalizeNodeExecutionSettings,
    normalizePartialNodeExecutionSettings,
} from '../host/runtime/settings.js';
import {
    startManagedNode,
    type ManagedConfiguration,
    type ManagedHandle,
} from '../managed/managed-config.js';
import { NodeRegistrationError } from '../managed/managed-node.js';
import {
    centralRequest,
    inspectCentralServer,
    loginLocalCentralSession,
    parseCenterAddress,
    verifyNodeCredentials,
} from './central-client.js';
import {
    normalizeCenterUrl,
    readJson,
    saveJson,
    type Candidate,
    type ConnectionConfig,
    type ConnectionSecrets,
} from './config.js';
import { runApplyConnection } from './controller-apply.js';
import {
    recordClientErrorLog,
    runDisableConnection,
    runForgetConnection,
    runIdleCheck,
    runProjectUpdate,
    runSettingsUpdate,
    type ControllerOpsContext,
} from './controller-ops.js';
import { CentralGateway } from './gateway.js';
import {
    CONNECTION_PREFIX,
    handleConnectionHttpRequest,
    type ConnectionHttpHost,
} from './http-handler.js';
import { LocalCentralProcess } from './local-process.js';
import { LocalCentralRuntime, type RuntimeProgress } from './local-runtime.js';
import {
    collectLocalBlockers,
    ConnectionIssueError,
    ConnectionOwnershipLock,
    mergePendingIssue,
    registrationIssue,
    type CentralCheck,
    type ConnectionIssue,
    type NodeStatus,
} from './ownership.js';
import {
    buildConnectionStatusView,
    loadStaticManagedConnection,
    type StaticManagedConnection,
} from './status-view.js';

export { CONNECTION_PREFIX };

const REMOTE_STATUS_POLL_TTL_MS = 10_000;

interface ControllerOptions {
    directory: string;
    candidates(sessionId?: string): Promise<Candidate[]>;
    resolveCredential?: (reference: string) => Promise<string | undefined>;
    auditSessions?: ManagedConfiguration['auditSessions'];
    localEntry?: URL;
}

export class ConnectionController {
    private config: ConnectionConfig | null = null;
    private secrets: ConnectionSecrets = {
        password: randomBytes(32).toString('base64url'),
        nodes: {},
    };
    private node: ManagedHandle | null = null;
    private readonly local: LocalCentralProcess;
    private localAccess = false;
    private readonly runtime: LocalCentralRuntime;
    private runtimeUpdate: Awaited<ReturnType<LocalCentralRuntime['newerVersion']>>;
    private runtimeProgress?: RuntimeProgress;
    private readonly gateway: CentralGateway;
    private readonly controlToken = randomBytes(32).toString('base64url');
    private phase: 'stopped' | 'starting' | 'ready' | 'error' = 'stopped';
    private error = '';
    private issue?: ConnectionIssue;
    private generation = 0;
    private queue: Promise<unknown> = Promise.resolve();
    private disposed = false;
    private readonly ownershipLock: ConnectionOwnershipLock;
    private remoteStatusSeq = 0;
    private remoteStatusCache?: {
        centralId: string;
        instanceId: string;
        generation: number;
        expiresAt: number;
        status: NodeStatus | null;
        reachable: boolean;
    };
    private inflightPollStatus?: Promise<{ status: NodeStatus | null; reachable: boolean }>;
    private lastCandidates: Candidate[] = [];
    private staticManaged = false;
    private staticManagedConnection: StaticManagedConnection | null = null;
    private staticNode: ManagedHandle | null = null;
    private staticManagedError = '';
    private claimed = false;
    private readonly logs: string[] = [];

    constructor(private readonly options: ControllerOptions) {
        this.ownershipLock = new ConnectionOwnershipLock(options.directory);
        this.gateway = new CentralGateway(options.directory);
        this.runtime = new LocalCentralRuntime(options.directory);
        this.local = new LocalCentralProcess(options.localEntry, () => {
            if (this.phase === 'ready' && !this.disposed) {
                this.clearRemoteStatusCache();
                this.phase = 'error';
                this.fail(
                    new ConnectionIssueError(
                        'startup',
                        'local_exited',
                        '本机中央已退出，请点击重试；未决任务须核验后恢复',
                    ),
                    '本机中央已退出',
                );
                this.gateway.close();
            }
        });
    }

    private clearRemoteStatusCache(): void {
        this.remoteStatusSeq += 1;
        this.remoteStatusCache = undefined;
        this.inflightPollStatus = undefined;
    }

    get configured(): boolean {
        return this.config !== null || this.claimed;
    }

    private redact = (message: string, extraSecret?: string): string => {
        for (const secret of [
            extraSecret,
            this.controlToken,
            this.secrets.password,
            ...Object.values(this.secrets.nodes).map((node) => node.token),
        ]) {
            if (secret) message = message.split(secret).join('[已隐藏]');
        }
        return message;
    };

    private record(message: string, detail?: string): void {
        const entry = this.redact(detail ? `${message}（${detail}）` : message);
        if (this.logs.at(-1) === entry) return;
        this.logs.push(entry);
        if (this.logs.length > 80) this.logs.shift();
        debugLog(
            'connection',
            entry,
            { phase: this.phase, mode: this.config?.mode },
            this.options.directory,
        );
    }

    private describe(
        error: unknown,
        fallback: string,
        extraSecret?: string,
    ): { message: string; issue?: ConnectionIssue } {
        const problem = error instanceof NodeRegistrationError ? registrationIssue(error) : error;
        const message = this.redact(
            problem instanceof Error ? problem.message : fallback,
            extraSecret,
        );
        return problem instanceof ConnectionIssueError
            ? {
                  message,
                  issue: {
                      stage: problem.stage,
                      code: problem.code,
                      detail: problem.detail ? this.redact(problem.detail, extraSecret) : undefined,
                      registrationCompatibility: problem.registrationCompatibility,
                      blockers: problem.blockers?.map(({ detail, project, ...blocker }) => ({
                          ...blocker,
                          project: project && this.redact(project, extraSecret),
                          detail: detail && this.redact(detail, extraSecret),
                      })),
                  },
              }
            : { message };
    }

    private fail(error: unknown, fallback: string): void {
        const failure = this.describe(error, fallback);
        this.error = failure.message;
        this.issue = failure.issue;
        this.record(this.error, this.issue?.detail);
    }

    private run<T>(task: () => Promise<T>): Promise<T> {
        const operation = this.queue.then(() => {
            if (this.disposed) throw new Error('插件正在停止');
            return task();
        });
        this.queue = operation.catch(() => undefined);
        return operation;
    }

    attachStaticManaged(handle: ManagedHandle | null, errorMessage?: string): void {
        this.staticNode = handle;
        this.staticManagedError = errorMessage ?? '';
    }

    async init(): Promise<void> {
        this.config = await readJson<ConnectionConfig>(
            path.join(this.options.directory, 'connection.json'),
        );
        this.secrets =
            (await readJson<ConnectionSecrets>(
                path.join(this.options.directory, 'connection-secrets.json'),
            )) ?? this.secrets;
        this.staticManaged =
            !this.config && existsSync(path.join(this.options.directory, 'managed-node.json'));
        if (this.staticManaged) {
            this.staticManagedConnection = await loadStaticManagedConnection(
                this.options.directory,
                () => this.record('静态托管节点中央地址无效，请检查 managed-node.json'),
            );
        }
        if (
            this.config &&
            (this.config.version !== 1 ||
                !['local', 'external'].includes(this.config.mode) ||
                !this.config.profiles)
        ) {
            throw new Error('中央连接配置格式不受支持，请检查 connection.json');
        }
        if (this.config?.enabled) {
            await this.run(() =>
                this.withOwnership(async () => {
                    if (this.config?.enabled) await this.resume();
                }),
            ).catch((error) => {
                this.phase = 'error';
                this.fail(error, '恢复连接失败');
            });
        }
    }

    private request<T = Record<string, unknown>>(
        centerUrl: string,
        pathname: string,
        token?: string,
        payload?: unknown,
    ): Promise<T> {
        return centralRequest<T>({
            centerUrl,
            pathname,
            ...(token ? { token } : {}),
            ...(payload !== undefined ? { payload } : {}),
            redact: this.redact,
        });
    }

    private inspectCentral(centerUrl: string): Promise<CentralCheck> {
        return inspectCentralServer(centerUrl, this.redact);
    }

    private verifyCredentials(
        centerUrl: string,
        info: CentralCheck,
        token: string,
        nodeId?: string,
    ): Promise<NodeStatus> {
        return verifyNodeCredentials({
            centerUrl,
            info,
            token,
            ...(nodeId ? { nodeId } : {}),
            redact: this.redact,
        });
    }

    async test(input: Record<string, unknown>): Promise<CentralCheck & { authenticated: boolean }> {
        const centerUrl = parseCenterAddress(input.centerUrl);
        const info = await this.inspectCentral(centerUrl);
        this.checkExpectedCentral(input, info);
        const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
        const saved = this.savedCredentials(info.centralId, centerUrl);
        const supplied = typeof input.token === 'string' ? input.token.trim() : '';
        const token =
            supplied || (saved && (!nodeId || nodeId === saved.nodeId) ? saved.token : '');
        if (token) {
            await this.verifyCredentials(
                centerUrl,
                info,
                token,
                nodeId || (supplied ? undefined : saved?.nodeId),
            );
        }
        return { ...info, authenticated: Boolean(token) };
    }

    private checkExpectedCentral(input: Record<string, unknown>, info: CentralCheck): void {
        if (input.expectedCentralId !== undefined && input.expectedCentralId !== info.centralId) {
            throw new ConnectionIssueError(
                'server',
                'central_identity_changed',
                '此地址对应另一中央，请核对地址或添加为新连接',
            );
        }
    }

    private savedCredentials(centralId: string, centerUrl: string) {
        return this.savedAddress(centralId) === centerUrl
            ? this.secrets.nodes[centralId]
            : undefined;
    }

    private savedAddress(centralId: string): string | undefined {
        if (!/^[\w-]{16,128}$/.test(centralId) || centralId === this.secrets.localCentralId) {
            return undefined;
        }
        const config = this.config;
        return config?.mode === 'external' && config.centralId === centralId
            ? config.centerUrl
            : config?.profiles[centralId]?.centerUrl;
    }

    async acquire(): Promise<void> {
        return this.ownershipLock.acquire();
    }

    private async release(): Promise<void> {
        return this.ownershipLock.release();
    }

    private async persist(): Promise<void> {
        await saveJson(path.join(this.options.directory, 'connection-secrets.json'), this.secrets);
        await saveJson(path.join(this.options.directory, 'connection.json'), this.config);
    }

    private async withOwnership<T>(task: () => Promise<T>): Promise<T> {
        const owned = this.ownershipLock.isLocked;
        await this.acquire();
        try {
            if (this.disposed) throw new Error('插件正在停止');
            if (!owned) {
                this.config =
                    (await readJson<ConnectionConfig>(
                        path.join(this.options.directory, 'connection.json'),
                    )) ?? this.config;
                this.secrets =
                    (await readJson<ConnectionSecrets>(
                        path.join(this.options.directory, 'connection-secrets.json'),
                    )) ?? this.secrets;
            }
            return await task();
        } finally {
            if (
                !this.node &&
                !this.local.running &&
                this.phase !== 'ready' &&
                this.phase !== 'starting'
            ) {
                await this.release();
            }
        }
    }

    private async localEntry(verifyCache: boolean): Promise<URL | undefined> {
        return (await this.local.available()) ? this.local.entry : this.runtime.cached(verifyCache);
    }

    private async resume(entry?: URL): Promise<void> {
        const config = this.config;
        if (!config) throw new Error('尚未配置中央连接');
        let centralReady = false;
        this.phase = 'starting';
        this.error = '';
        this.issue = undefined;
        this.runtimeUpdate = undefined;
        try {
            await this.acquire();
            this.clearRemoteStatusCache();
            if (config.mode === 'local') {
                entry ??= await this.localEntry(true);
                if (!entry && (await this.runtime.offer())) {
                    throw new Error('缺少已校验的中央运行包，请在中央连接中启动并确认下载');
                }
                const ready = await this.local
                    .start(
                        {
                            dataDir: path.join(this.options.directory, 'central'),
                            reviewIdentity: config.reviewIdentity,
                            password: this.secrets.password,
                            ...(config.centralId && this.secrets.nodes[config.centralId]
                                ? { node: this.secrets.nodes[config.centralId] }
                                : {}),
                        },
                        entry,
                    )
                    .catch((error) => {
                        throw new ConnectionIssueError(
                            'startup',
                            'local_start_failed',
                            '本机中央启动失败',
                            this.describe(error, '无法启动本机中央').message,
                        );
                    });
                if (config.centralId && config.centralId !== ready.centralId) {
                    throw new Error('本机中央数据身份已变化，拒绝复用旧节点和执行记录');
                }
                this.localAccess = ready.localAccess === true;
                config.centerUrl = normalizeCenterUrl(ready.centerUrl);
                config.centralId = ready.centralId;
                this.secrets.localCentralId = ready.centralId;
                this.secrets.localReviewIdentity = config.reviewIdentity;
                this.secrets.nodes[ready.centralId] = { nodeId: ready.nodeId, token: ready.token };
            }
            const credentials = this.secrets.nodes[config.centralId];
            if (!credentials) {
                throw new ConnectionIssueError(
                    'credentials',
                    'credentials_missing',
                    '中央节点凭据缺失，请重新配置接入',
                );
            }
            const verified = await this.inspectCentral(config.centerUrl);
            if (verified.centralId !== config.centralId) {
                throw new ConnectionIssueError(
                    'server',
                    'central_identity_changed',
                    '该地址现在属于另一中央，请核对原中央地址',
                );
            }
            await this.verifyCredentials(
                config.centerUrl,
                verified,
                credentials.token,
                credentials.nodeId,
            );
            this.requireRegistrationSupport(verified);
            let profile = config.profiles[config.centralId];
            if (!profile) {
                profile = { nodeId: credentials.nodeId, workspaces: [] };
                config.profiles[config.centralId] = profile;
            }
            if (profile.nodeId !== credentials.nodeId) {
                throw new Error('节点身份不匹配，拒绝复用原工作副本绑定');
            }
            if (config.mode === 'local') {
                // 本机中央启动后已生成/绑定持久身份，需即刻持久化防止重启后凭据失配。
                await this.persist();
            }
            centralReady = true;
            await this.connectNode();
            if (config.forcedStopped) {
                const restored = { ...config };
                delete restored.forcedStopped;
                this.config = restored;
            }
            await this.persist();
            this.connectGateway();
            this.phase = 'ready';
            this.generation++;
            this.record(
                config.mode === 'local'
                    ? '本机中央已就绪，节点已连接'
                    : '已有中央已连接，节点已注册',
            );
            if (entry) {
                const generation = this.generation;
                void this.runtime.newerVersion(entry).then((update) => {
                    if (
                        !this.disposed &&
                        this.phase === 'ready' &&
                        this.generation === generation
                    ) {
                        this.runtimeUpdate = update;
                    }
                });
            }
        } catch (error) {
            this.phase = 'error';
            this.fail(error, '中央连接失败');
            if (centralReady && this.local.running) {
                const node = this.node;
                this.node = null;
                await node?.stop();
                this.gateway.close();
            } else {
                await this.shutdown();
                this.phase = 'error';
            }
            throw error;
        }
    }

    private connectGateway(): void {
        const config = this.config;
        if (!config) return;
        // 已缓存的旧版运行包仍依赖网关代登录。
        this.gateway.connect(
            config.centerUrl,
            config.centralId,
            config.mode === 'local' && !this.localAccess
                ? () => loginLocalCentralSession(config.centerUrl, this.secrets.password)
                : undefined,
        );
    }

    auditStageApi(sessionId: string) {
        return this.node?.auditStageApi(sessionId);
    }

    private async connectNode(change?: { workspaceId: string; enabled: boolean }): Promise<void> {
        const config = this.config;
        if (!config) throw new Error('尚未配置中央连接');
        const credentials = this.secrets.nodes[config.centralId];
        const profile = config.profiles[config.centralId];
        if (!credentials || !profile) throw new Error('节点凭据或配置档案缺失');
        const state = await this.request<NodeStatus>(
            config.centerUrl,
            'node-api/v1/status',
            credentials.token,
            {},
        );
        if (state.centralId !== config.centralId || state.nodeId !== credentials.nodeId) {
            throw new Error('中央或节点身份不匹配');
        }
        for (const workspace of profile.workspaces) {
            const project = state.projects.find(
                (project) => project.workspaceId === workspace.workspaceId,
            );
            if (project && change?.workspaceId !== workspace.workspaceId) {
                workspace.label = project.name;
                workspace.enabled = project.enabled;
                workspace.projectId = project.projectId;
            }
        }
        const active = profile.workspaces.filter((workspace) => workspace.enabled);
        const nodeDefaults = normalizeNodeExecutionSettings(config.executionSettings);
        this.node = await startManagedNode(
            {
                centerUrl: config.centerUrl,
                ...credentials,
                pauseAdmission: true,
                workspaces: profile.workspaces.map((workspace) => ({
                    ...workspace,
                    settings: {
                        ...nodeDefaults,
                        ...normalizePartialNodeExecutionSettings(workspace.settings),
                    },
                })),
                boundProjects: state.projects,
                ...(this.options.auditSessions
                    ? { auditSessions: this.options.auditSessions }
                    : {}),
            },
            path.join(this.options.directory, 'connections', config.centralId),
            this.options.resolveCredential ?? (async () => undefined),
            (error) => {
                if (this.phase === 'starting') return;
                const failure = this.describe(error, '节点连接异常');
                this.record(failure.message, failure.issue?.detail);
            },
        ).catch((error) => {
            throw error instanceof NodeRegistrationError ? registrationIssue(error) : error;
        });
        for (const workspace of active) {
            if (this.node.workspaceIssue(workspace.workspaceId)) continue;
            let result = await this.request<{
                project: { projectId: string; name: string; enabled: boolean };
            }>(config.centerUrl, 'node-api/v1/projects/ensure', credentials.token, {
                instanceId: this.node.instanceId,
                workspaceId: workspace.workspaceId,
                name: workspace.label,
                enabled: workspace.enabled,
                restore: true,
            });
            if (
                change?.workspaceId === workspace.workspaceId &&
                change.enabled !== result.project.enabled
            ) {
                result = await this.request<{
                    project: { projectId: string; name: string; enabled: boolean };
                }>(config.centerUrl, 'node-api/v1/projects/ensure', credentials.token, {
                    instanceId: this.node.instanceId,
                    workspaceId: workspace.workspaceId,
                    name: result.project.name,
                    enabled: change.enabled,
                });
            }
            workspace.projectId = result.project.projectId;
            workspace.label = result.project.name;
            workspace.enabled = result.project.enabled;
        }
        await this.request(config.centerUrl, 'node-api/v1/activate', credentials.token, {
            instanceId: this.node.instanceId,
        });
        this.node.completeConfiguration();
    }

    private localBlockers(centralId: string): ConnectionIssueError | undefined {
        const activeNode =
            this.node && this.config?.centralId === centralId ? this.node : undefined;
        const projects = this.config?.profiles[centralId]?.workspaces ?? [];
        return collectLocalBlockers(this.options.directory, centralId, activeNode, projects);
    }

    private pendingIssue(
        status: NodeStatus,
        local?: ConnectionIssueError,
    ): ConnectionIssueError | undefined {
        return mergePendingIssue(status, local);
    }

    private async idle(includeCentral = false): Promise<NodeStatus | null> {
        return runIdleCheck(this.opsContext(), includeCentral);
    }

    private requireRegistrationSupport(info: CentralCheck): void {
        if (info.registrationCompatibility === 'incompatible') {
            throw new ConnectionIssueError(
                'registration',
                'registration_incompatible',
                '中央服务器不支持工作副本执行配置摘要',
            );
        }
    }

    async apply(input: Record<string, unknown>): Promise<void> {
        return this.run(() =>
            this.withOwnership(async () => {
                this.runtimeProgress = undefined;
                try {
                    if (input.savedCentralId === undefined) await this.applyConnection(input);
                    else {
                        const centralId =
                            typeof input.savedCentralId === 'string' ? input.savedCentralId : '';
                        const centerUrl = this.savedAddress(centralId);
                        if (!centerUrl) throw new Error('已保存的连接不存在，请刷新连接列表');
                        await this.applyConnection({
                            mode: 'external',
                            centerUrl,
                            expectedCentralId: centralId,
                        });
                    }
                    this.runtimeProgress = undefined;
                } catch (error) {
                    const progress = this.runtimeProgress as RuntimeProgress | undefined;
                    if (progress) {
                        this.runtimeProgress = {
                            ...progress,
                            error: this.describe(
                                error,
                                '本机中央启动失败',
                                typeof input.token === 'string' ? input.token.trim() : undefined,
                            ).message,
                        };
                    }
                    throw error;
                }
            }),
        );
    }

    private async applyConnection(input: Record<string, unknown>): Promise<void> {
        const self = this;
        return runApplyConnection(
            {
                staticManaged: this.staticManaged,
                get disposed() {
                    return self.disposed;
                },
                get localRunning() {
                    return self.local.running;
                },
                runtime: this.runtime,
                getConfig: () => this.config,
                setConfig: (next) => {
                    this.config = next;
                },
                getSecrets: () => this.secrets,
                setSecrets: (next) => {
                    this.secrets = next;
                },
                getPhase: () => this.phase,
                setPhase: (next) => {
                    this.phase = next;
                },
                setClaimed: () => {
                    this.claimed = true;
                },
                setRuntimeProgress: (progress) => {
                    this.runtimeProgress = progress;
                },
                closeGateway: () => this.gateway.close(),
                persist: () => this.persist(),
                record: (message, detail) => this.record(message, detail),
                fail: (error, fallback) => this.fail(error, fallback),
                savedCredentials: (centralId, centerUrl) =>
                    this.savedCredentials(centralId, centerUrl),
                checkExpectedCentral: (body, info) => this.checkExpectedCentral(body, info),
                requireRegistrationSupport: (info) => this.requireRegistrationSupport(info),
                inspectCentral: (centerUrl) => this.inspectCentral(centerUrl),
                verifyCredentials: (centerUrl, info, token, nodeId) =>
                    this.verifyCredentials(centerUrl, info, token, nodeId),
                localEntry: (verifyCache) => this.localEntry(verifyCache),
                localBlockers: (centralId) => this.localBlockers(centralId),
                idle: (includeCentral) => this.idle(includeCentral),
                shutdown: (releaseLock, disconnectNode) =>
                    this.shutdown(releaseLock, disconnectNode),
                resume: (entry) => this.resume(entry),
            },
            input,
        );
    }

    async disable(forceCentralId?: string): Promise<void> {
        return this.run(() =>
            this.withOwnership(() => runDisableConnection(this.opsContext(), forceCentralId)),
        );
    }

    private opsContext(): ControllerOpsContext {
        return {
            directory: this.options.directory,
            staticManaged: this.staticManaged,
            getConfig: () => this.config,
            setConfig: (next) => {
                this.config = next;
            },
            getSecrets: () => this.secrets,
            setSecrets: (next) => {
                this.secrets = next;
            },
            getPhase: () => this.phase,
            setPhase: (next) => {
                this.phase = next;
            },
            getNode: () => this.node,
            setNode: (next) => {
                this.node = next;
            },
            clearFailure: () => {
                this.error = '';
                this.issue = undefined;
            },
            bumpGeneration: () => {
                this.generation++;
            },
            clearRuntimeProgress: () => {
                this.runtimeProgress = undefined;
            },
            clearRemoteStatusCache: () => this.clearRemoteStatusCache(),
            closeGateway: () => this.gateway.close(),
            connectGateway: () => this.connectGateway(),
            persist: () => this.persist(),
            record: (message, detail) => this.record(message, detail),
            fail: (error, fallback) => this.fail(error, fallback),
            savedAddress: (centralId) => this.savedAddress(centralId),
            localBlockers: (centralId) => this.localBlockers(centralId),
            pendingIssue: (status, local) => this.pendingIssue(status, local),
            inspectCentral: (centerUrl) => this.inspectCentral(centerUrl),
            request: (centerUrl, pathname, token, payload) =>
                this.request(centerUrl, pathname, token, payload),
            idle: (includeCentral) => this.idle(includeCentral),
            shutdown: (releaseLock, disconnectNode) => this.shutdown(releaseLock, disconnectNode),
            connectNode: (change) => this.connectNode(change),
            listCandidates: (sessionId) => this.listCandidates(sessionId),
            describe: (error, fallback, extraSecret) => this.describe(error, fallback, extraSecret),
        };
    }

    async forget(input: Record<string, unknown>): Promise<void> {
        return this.run(() =>
            this.withOwnership(() => runForgetConnection(this.opsContext(), input)),
        );
    }

    async project(input: Record<string, unknown>, sessionId?: string): Promise<void> {
        return this.run(() =>
            this.withOwnership(() => runProjectUpdate(this.opsContext(), input, sessionId)),
        );
    }

    /** 更新节点默认执行配置或单工作副本覆盖配置（AC-SETTINGS-01），不经中央下发。 */
    async updateSettings(input: Record<string, unknown>): Promise<void> {
        return this.run(() =>
            this.withOwnership(() => runSettingsUpdate(this.opsContext(), input)),
        );
    }

    async listCandidates(sessionId?: string): Promise<Candidate[]> {
        const discovered = await this.options.candidates(sessionId);
        this.lastCandidates = discovered;
        return discovered;
    }

    private async fetchRemoteStatus(
        config: ConnectionConfig,
        token: string | undefined,
        instanceId: string,
        allowCachedRemote: boolean,
    ): Promise<{ status: NodeStatus | null; reachable: boolean }> {
        const generation = this.generation;
        if (allowCachedRemote) {
            const cached = this.remoteStatusCache;
            if (
                cached &&
                cached.centralId === config.centralId &&
                cached.instanceId === instanceId &&
                cached.generation === generation &&
                Date.now() < cached.expiresAt
            ) {
                return { status: cached.status, reachable: cached.reachable };
            }
            if (this.inflightPollStatus) return this.inflightPollStatus;
        } else {
            this.inflightPollStatus = undefined;
        }

        const seq = ++this.remoteStatusSeq;
        const probe = (async (): Promise<{ status: NodeStatus | null; reachable: boolean }> => {
            try {
                const remote = await this.request<NodeStatus>(
                    config.centerUrl,
                    'node-api/v1/status',
                    token,
                    {},
                );
                const reachable = remote?.centralId === config.centralId;
                if (
                    seq === this.remoteStatusSeq &&
                    this.generation === generation &&
                    this.node?.instanceId === instanceId
                ) {
                    this.remoteStatusCache = {
                        centralId: config.centralId,
                        instanceId,
                        generation,
                        expiresAt: Date.now() + REMOTE_STATUS_POLL_TTL_MS,
                        status: remote,
                        reachable,
                    };
                }
                return { status: remote, reachable };
            } catch {
                if (seq === this.remoteStatusSeq) this.remoteStatusCache = undefined;
                return { status: null, reachable: false };
            }
        })();

        if (!allowCachedRemote) return probe;
        this.inflightPollStatus = probe;
        try {
            return await probe;
        } finally {
            if (this.inflightPollStatus === probe) this.inflightPollStatus = undefined;
        }
    }

    async status(
        sessionId?: string,
        options?: { allowCachedRemote?: boolean; skipCandidates?: boolean },
    ): Promise<Record<string, unknown>> {
        const config = this.config;
        let serverReachable: boolean | undefined;
        let nodeOnline = false;
        let remoteStatus: NodeStatus | null = null;
        if (this.phase === 'ready' && this.node && config) {
            const credentials = this.secrets.nodes[config.centralId];
            const instanceId = this.node.instanceId;
            const remote = await this.fetchRemoteStatus(
                config,
                credentials?.token,
                instanceId,
                options?.allowCachedRemote === true,
            );
            serverReachable = remote.reachable;
            remoteStatus = remote.status;
            nodeOnline = Boolean(
                remoteStatus &&
                    serverReachable &&
                    remoteStatus.nodeId === credentials?.nodeId &&
                    remoteStatus.online === true &&
                    remoteStatus.activeInstance === true &&
                    this.node?.instanceId === instanceId &&
                    remoteStatus.instanceId === instanceId,
            );
        }
        const localAvailable = Boolean(await this.localEntry(false));
        const localRuntimeDownload = localAvailable ? undefined : await this.runtime.offer();
        const candidates = options?.skipCandidates
            ? this.lastCandidates
            : await this.listCandidates(sessionId);

        return buildConnectionStatusView({
            controlToken: this.controlToken,
            configured: this.configured,
            staticManaged: this.staticManaged,
            staticManagedConnection: this.staticManagedConnection,
            staticNode: this.staticNode,
            staticManagedError: this.staticManagedError,
            config,
            secrets: this.secrets,
            node: this.node,
            phase: this.phase,
            error: this.error,
            issue: this.issue,
            generation: this.generation,
            serverReachable,
            nodeOnline,
            remoteStatus,
            candidates,
            logs: this.logs,
            localAvailable,
            localRuntimeDownload,
            runtimeProgress: this.runtimeProgress,
            runtimeUpdate: this.runtimeUpdate,
        });
    }

    async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const host: ConnectionHttpHost = {
            controlToken: this.controlToken,
            phase: this.phase,
            runtimeProgress: this.runtimeProgress,
            gateway: this.gateway,
            listCandidates: (sessionId) => this.listCandidates(sessionId),
            status: (sessionId, options) => this.status(sessionId, options),
            test: (input) => this.test(input),
            apply: (input) => this.apply(input),
            disable: (forceCentralId) => this.disable(forceCentralId),
            forget: (input) => this.forget(input),
            project: (input, sessionId) => this.project(input, sessionId),
            updateSettings: (input) => this.updateSettings(input),
            recordClientError: (input) => this.recordClientError(input),
            describeError: (error, fallback, extraSecret) =>
                this.describe(error, fallback, extraSecret),
            recordLog: (message, detail) => this.record(message, detail),
        };
        await handleConnectionHttpRequest(host, req, res);
    }

    private recordClientError(input: Record<string, unknown>): void {
        recordClientErrorLog(
            this.options.directory,
            (message, detail) => this.record(message, detail),
            input,
        );
    }

    private async shutdown(releaseLock = true, disconnectNode = true): Promise<void> {
        this.clearRemoteStatusCache();
        this.phase = 'stopped';
        this.localAccess = false;
        this.gateway.close();
        const node = this.node;
        this.node = null;
        try {
            await node?.stop(disconnectNode);
        } finally {
            await this.local.stop();
            if (releaseLock) await this.release();
        }
    }

    async stop(): Promise<void> {
        this.disposed = true;
        this.runtime.stop();
        await this.queue.catch(() => undefined);
        await this.shutdown();
    }
}
