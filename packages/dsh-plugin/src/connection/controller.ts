import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@dsh-review/protocol';
import { debugLog } from '../host/runtime/debug-log.js';
import {
    inspectVcsDirectory,
    normalizeNodeExecutionSettings,
    normalizePartialNodeExecutionSettings,
    validateNodeExecutionSettings,
} from '../host/runtime/settings.js';
import type { NodeExecutionSettings } from '../host/domain/types.js';
import {
    startManagedNode,
    type ManagedHandle,
    type ManagedConfiguration,
} from '../managed/managed-config.js';
import { NodeRegistrationError } from '../managed/managed-node.js';
import {
    AMBIGUOUS_VCS_ERROR,
    normalizeCenterUrl,
    readJson,
    saveJson,
    type Candidate,
    type ConnectionConfig,
    type ConnectionSecrets,
} from './config.js';
import { CentralGateway, CENTRAL_PREFIX, PayloadTooLargeError, requestBody } from './gateway.js';
import { LocalCentralProcess } from './local-process.js';
import { LocalCentralRuntime, type RuntimeProgress } from './local-runtime.js';
import {
    CentralOfflineError,
    CentralRequestError,
    collectLocalBlockers,
    ConnectionIssueError,
    ConnectionOwnershipLock,
    isCentralOffline,
    mergePendingIssue,
    registrationIssue,
    type CentralCheck,
    type ConnectionIssue,
    type NodeStatus,
} from './ownership.js';

export const CONNECTION_PREFIX = '/dsh-code-review/connection';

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
    private staticManaged = false;
    private staticManagedConnection: {
        centerUrl: string;
        nodeId: string;
        settings?: Partial<NodeExecutionSettings>;
        workspaces: Array<{
            workspaceId: string;
            label: string;
            root: string;
            vcsType?: 'git' | 'svn';
            target?: string;
            settings?: Partial<NodeExecutionSettings>;
        }>;
    } | null = null;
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

    private redact(message: string, extraSecret?: string): string {
        for (const secret of [
            extraSecret,
            this.controlToken,
            this.secrets.password,
            ...Object.values(this.secrets.nodes).map((node) => node.token),
        ]) {
            if (secret) message = message.split(secret).join('[已隐藏]');
        }
        return message;
    }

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
        this.queue = operation.catch(() => {});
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
            const saved = await readJson<{
                centerUrl?: unknown;
                nodeId?: unknown;
                settings?: unknown;
                workspaces?: unknown;
            }>(path.join(this.options.directory, 'managed-node.json'));
            try {
                if (saved && typeof saved.nodeId === 'string') {
                    const rawWorkspaces = Array.isArray(saved.workspaces) ? saved.workspaces : [];
                    const workspaces = rawWorkspaces
                        .filter(
                            (item): item is Record<string, unknown> =>
                                Boolean(item) &&
                                typeof item === 'object' &&
                                typeof (item as Record<string, unknown>).workspaceId === 'string' &&
                                typeof (item as Record<string, unknown>).root === 'string',
                        )
                        .map((item) => ({
                            workspaceId: String(item.workspaceId),
                            label:
                                typeof item.label === 'string' && item.label.trim()
                                    ? item.label.trim()
                                    : path.basename(String(item.root)),
                            root: String(item.root),
                            ...(item.vcsType === 'git' || item.vcsType === 'svn'
                                ? { vcsType: item.vcsType as 'git' | 'svn' }
                                : {}),
                            ...(typeof item.target === 'string' ? { target: item.target } : {}),
                            ...(item.settings && typeof item.settings === 'object'
                                ? {
                                      settings: normalizePartialNodeExecutionSettings(
                                          item.settings,
                                      ),
                                  }
                                : {}),
                        }));
                    this.staticManagedConnection = {
                        centerUrl: normalizeCenterUrl(saved.centerUrl),
                        nodeId: saved.nodeId,
                        ...(saved.settings && typeof saved.settings === 'object'
                            ? { settings: normalizePartialNodeExecutionSettings(saved.settings) }
                            : {}),
                        workspaces,
                    };
                }
            } catch {
                this.record('静态托管节点中央地址无效，请检查 managed-node.json');
            }
        }
        if (
            this.config &&
            (this.config.version !== 1 ||
                !['local', 'external'].includes(this.config.mode) ||
                !this.config.profiles)
        ) {
            throw new Error('中央连接配置格式不受支持，请检查 connection.json');
        }
        if (this.config?.enabled)
            await this.run(() =>
                this.withOwnership(async () => {
                    if (this.config?.enabled) await this.resume();
                }),
            ).catch((error) => {
                this.phase = 'error';
                this.fail(error, '恢复连接失败');
            });
    }

    private async request<T = Record<string, unknown>>(
        centerUrl: string,
        pathname: string,
        token?: string,
        payload?: unknown,
    ): Promise<T> {
        const response = await fetch(new URL(pathname.replace(/^\//, ''), centerUrl), {
            method: payload === undefined ? 'GET' : 'POST',
            headers: {
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
            const value = (await response.json().catch(() => null)) as {
                error?: { message?: unknown; code?: unknown };
            } | null;
            const message = value?.error?.message;
            throw new CentralRequestError(
                response.status,
                typeof message === 'string'
                    ? this.redact(message, token)
                    : `中央请求失败（HTTP ${response.status}）`,
                typeof value?.error?.code === 'string' ? value.error.code : undefined,
            );
        }
        return (await response.json()) as T;
    }

    private address(value: unknown): string {
        try {
            return normalizeCenterUrl(value);
        } catch (error) {
            throw new ConnectionIssueError(
                'address',
                'invalid_address',
                error instanceof TypeError
                    ? '中央地址格式无效，请填写完整的服务地址'
                    : (error as Error).message,
            );
        }
    }

    private async inspectCentral(centerUrl: string): Promise<CentralCheck> {
        const info = await this.request<{
            protocolVersion?: unknown;
            centralId?: unknown;
            registrationCapabilities?: { executionConfigHash?: unknown };
        }>(centerUrl, 'api/v1/info').catch((error) => {
            if (isCentralOffline(error)) throw new CentralOfflineError();
            throw new ConnectionIssueError(
                'server',
                'server_unavailable',
                '无法读取中央服务器信息',
                error instanceof CentralRequestError ? `HTTP ${error.status}` : undefined,
            );
        });
        if (
            !info ||
            typeof info.protocolVersion !== 'number' ||
            typeof info.centralId !== 'string' ||
            !/^[\w-]{16,128}$/.test(info.centralId)
        ) {
            throw new ConnectionIssueError(
                'server',
                'invalid_central_info',
                '此地址未返回有效的中央服务信息',
            );
        }
        if (info.protocolVersion !== PROTOCOL_VERSION)
            throw new ConnectionIssueError(
                'server',
                'protocol_mismatch',
                '中央协议版本不兼容',
                `中央协议 ${info.protocolVersion} · 插件协议 ${PROTOCOL_VERSION}`,
            );
        const support = info.registrationCapabilities?.executionConfigHash;
        return {
            centralId: info.centralId,
            protocolVersion: info.protocolVersion,
            registrationCompatibility:
                support === true ? 'supported' : support === false ? 'incompatible' : 'unknown',
        };
    }

    private async verifyCredentials(
        centerUrl: string,
        info: CentralCheck,
        token: string,
        nodeId?: string,
    ): Promise<NodeStatus> {
        const status = await this.request<NodeStatus>(
            centerUrl,
            'node-api/v1/status',
            token,
            {},
        ).catch((error) => {
            const httpStatus = error instanceof CentralRequestError ? error.status : undefined;
            const rejected = httpStatus === 401 || httpStatus === 403;
            throw new ConnectionIssueError(
                'credentials',
                rejected ? 'credential_rejected' : 'credential_check_failed',
                rejected ? '中央服务器拒绝了节点凭据' : '暂时无法验证节点凭据',
                httpStatus ? `HTTP ${httpStatus}` : undefined,
                info.registrationCompatibility,
            );
        });
        if (status?.centralId !== info.centralId)
            throw new ConnectionIssueError(
                'server',
                'central_identity_changed',
                '中央身份发生变化，请重新核对地址',
            );
        if (
            typeof status.nodeId !== 'string' ||
            !status.nodeId ||
            (nodeId && status.nodeId !== nodeId)
        ) {
            throw new ConnectionIssueError(
                'credentials',
                'node_id_mismatch',
                '节点 ID 与接入凭据不匹配',
                undefined,
                info.registrationCompatibility,
            );
        }
        return status;
    }

    async test(input: Record<string, unknown>): Promise<CentralCheck & { authenticated: boolean }> {
        const centerUrl = this.address(input.centerUrl);
        const info = await this.inspectCentral(centerUrl);
        this.checkExpectedCentral(input, info);
        const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
        const saved = this.savedCredentials(info.centralId, centerUrl);
        const supplied = typeof input.token === 'string' ? input.token.trim() : '';
        const token =
            supplied || (saved && (!nodeId || nodeId === saved.nodeId) ? saved.token : '');
        if (token)
            await this.verifyCredentials(
                centerUrl,
                info,
                token,
                nodeId || (supplied ? undefined : saved?.nodeId),
            );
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
        if (!/^[\w-]{16,128}$/.test(centralId) || centralId === this.secrets.localCentralId)
            return undefined;
        const config = this.config;
        return config?.mode === 'external' && config.centralId === centralId
            ? config.centerUrl
            : config?.profiles[centralId]?.centerUrl;
    }

    private async acquire(): Promise<void> {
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
            )
                await this.release();
        }
    }

    private async localEntry(verifyCache: boolean): Promise<URL | undefined> {
        return (await this.local.available()) ? this.local.entry : this.runtime.cached(verifyCache);
    }

    private async resume(entry?: URL): Promise<void> {
        const config = this.config!;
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
                if (!entry && (await this.runtime.offer()))
                    throw new Error('缺少已校验的中央运行包，请在中央连接中启动并确认下载');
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
                if (config.centralId && config.centralId !== ready.centralId)
                    throw new Error('本机中央数据身份已变化，拒绝复用旧节点和执行记录');
                this.localAccess = ready.localAccess === true;
                config.centerUrl = normalizeCenterUrl(ready.centerUrl);
                config.centralId = ready.centralId;
                this.secrets.localCentralId = ready.centralId;
                this.secrets.localReviewIdentity = config.reviewIdentity;
                this.secrets.nodes[ready.centralId] = { nodeId: ready.nodeId, token: ready.token };
            }
            const credentials = this.secrets.nodes[config.centralId];
            if (!credentials)
                throw new ConnectionIssueError(
                    'credentials',
                    'credentials_missing',
                    '中央节点凭据缺失，请重新配置接入',
                );
            const verified = await this.inspectCentral(config.centerUrl);
            if (verified.centralId !== config.centralId)
                throw new ConnectionIssueError(
                    'server',
                    'central_identity_changed',
                    '该地址现在属于另一中央，请核对原中央地址',
                );
            await this.verifyCredentials(
                config.centerUrl,
                verified,
                credentials.token,
                credentials.nodeId,
            );
            this.requireRegistrationSupport(verified);
            let profile = config.profiles[config.centralId];
            if (!profile) {
                profile = {
                    nodeId: credentials.nodeId,
                    workspaces: [],
                };
                config.profiles[config.centralId] = profile;
            }
            if (profile.nodeId !== credentials.nodeId)
                throw new Error('节点身份不匹配，拒绝复用原工作副本绑定');
            await this.persist();
            centralReady = true;
            await this.connectNode();
            if (config.forcedStopped) {
                const restored = { ...config };
                delete restored.forcedStopped;
                await saveJson(path.join(this.options.directory, 'connection.json'), restored);
                this.config = restored;
            } else await this.persist();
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
                    if (!this.disposed && this.phase === 'ready' && this.generation === generation)
                        this.runtimeUpdate = update;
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
        const config = this.config!;
        // 已缓存的旧版运行包仍依赖网关代登录。
        this.gateway.connect(
            config.centerUrl,
            config.centralId,
            config.mode === 'local' && !this.localAccess
                ? async () => {
                      const response = await fetch(new URL('api/v1/auth/login', config.centerUrl), {
                          method: 'POST',
                          headers: { 'content-type': 'application/json' },
                          body: JSON.stringify({
                              username: 'local',
                              password: this.secrets.password,
                          }),
                          redirect: 'error',
                          signal: AbortSignal.timeout(5000),
                      });
                      if (!response.ok) throw new Error('本机审核会话初始化失败');
                      return (
                          response.headers
                              .getSetCookie()
                              .find((value) => value.startsWith('dsh_review_session='))
                              ?.split(';')[0] ?? ''
                      );
                  }
                : undefined,
        );
    }

    auditStageApi(sessionId: string) {
        return this.node?.auditStageApi(sessionId);
    }

    private async connectNode(change?: { workspaceId: string; enabled: boolean }): Promise<void> {
        const config = this.config!;
        const credentials = this.secrets.nodes[config.centralId]!;
        const profile = config.profiles[config.centralId]!;
        const state = (await this.request(
            config.centerUrl,
            'node-api/v1/status',
            credentials.token,
            {},
        )) as NodeStatus;
        if (state.centralId !== config.centralId || state.nodeId !== credentials.nodeId)
            throw new Error('中央或节点身份不匹配');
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
        if (this.staticManaged)
            throw new Error(
                '当前节点处于静态托管模式（managed-node.json）；请先在原中央处理未决任务，停用静态托管配置并重启插件，再应用新的交互连接。静态托管执行记录不会自动迁移',
            );
        if (!this.config?.centralId) return null;
        const { centralId, centerUrl, enabled } = this.config;
        const local = this.localBlockers(centralId);
        if (local && (!includeCentral || !enabled)) throw local;
        if (!enabled) return null;
        const credentials = this.secrets.nodes[centralId];
        if (!credentials) throw local ?? new Error('无法核验原中央节点状态，请恢复原连接');
        const checkStatus = async (): Promise<NodeStatus> => {
            const status = (await this.request(
                centerUrl,
                'node-api/v1/status',
                credentials.token,
                {},
            )) as NodeStatus;
            if (status.centralId !== centralId || status.nodeId !== credentials.nodeId)
                throw new Error('原中央或节点身份已变化，请核对原连接');
            return status;
        };
        let status: NodeStatus;
        try {
            const verified = await this.inspectCentral(centerUrl);
            if (verified.centralId !== centralId) {
                throw new ConnectionIssueError(
                    'server',
                    'central_identity_changed',
                    '该地址已属于另一中央，请核对原中央地址',
                );
            }
            status = await checkStatus();
        } catch (error) {
            throw local ?? error;
        }
        const issue = this.pendingIssue(status, this.localBlockers(centralId));
        if (issue) throw issue;
        if (!this.node) {
            if (typeof status.activeInstance !== 'boolean' || typeof status.instanceId !== 'string')
                throw new Error('中央缺少实例恢复状态，请升级后重试');
            if (status.activeInstance) throw new Error('原节点仍有活动实例，请先确认旧节点已停止');
        }
        const instanceId = this.node?.instanceId ?? status.instanceId;
        if (instanceId) {
            try {
                await this.request(centerUrl, 'node-api/v1/quiesce', credentials.token, {
                    instanceId,
                });
            } catch (error) {
                if (!(error instanceof CentralRequestError) || error.code !== 'node_busy')
                    throw error;
                const updated = await checkStatus().catch(() => null);
                throw (
                    (updated && this.pendingIssue(updated, this.localBlockers(centralId))) || error
                );
            }
        }
        return status;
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
        if (input.mode !== 'local' && input.mode !== 'external')
            throw new Error('请选择中央连接方式');
        if (this.staticManaged) await this.idle();
        const mode = input.mode;
        const reviewIdentity =
            typeof input.reviewIdentity === 'string'
                ? input.reviewIdentity.trim()
                : (this.secrets.localReviewIdentity ?? this.config?.reviewIdentity ?? '');
        if (mode === 'local' && (!reviewIdentity || reviewIdentity.length > 160))
            throw new Error('请填写有效的本机审核身份');
        if (
            mode === 'local' &&
            this.secrets.localReviewIdentity &&
            reviewIdentity !== this.secrets.localReviewIdentity
        ) {
            throw new Error('本机审核身份已初始化，不能通过修改连接配置更换操作者');
        }
        const centerUrl =
            mode === 'external' ? this.address(input.centerUrl ?? this.config?.centerUrl) : '';
        let centralId =
            mode === 'local'
                ? (this.secrets.localCentralId ??
                  (this.config?.mode === 'local' ? this.config.centralId : ''))
                : '';
        let credentials: { nodeId: string; token: string } | undefined;
        const label = typeof input.label === 'string' ? input.label.trim() : undefined;
        if (label && label.length > 80) throw new Error('连接名称不能超过 80 个字符');
        if (mode === 'external') {
            const info = await this.inspectCentral(centerUrl);
            this.checkExpectedCentral(input, info);
            centralId = info.centralId;
            const previous = this.savedCredentials(centralId, centerUrl);
            const supplied = typeof input.token === 'string' ? input.token.trim() : '';
            const nodeId =
                (typeof input.nodeId === 'string' ? input.nodeId.trim() : '') ||
                previous?.nodeId ||
                '';
            const token = supplied || (nodeId === previous?.nodeId ? previous.token : '');
            if (!/^[\w-]{16,128}$/.test(nodeId))
                throw new ConnectionIssueError(
                    'credentials',
                    'invalid_node_id',
                    '请填写中央签发的节点 ID',
                    undefined,
                    info.registrationCompatibility,
                );
            if (!/^[\w-]{20,256}$/.test(token))
                throw new ConnectionIssueError(
                    'credentials',
                    'invalid_token',
                    '请填写中央签发的节点 Token',
                    undefined,
                    info.registrationCompatibility,
                );
            credentials = { nodeId, token };
            const target = await this.verifyCredentials(centerUrl, info, token, nodeId);
            this.requireRegistrationSupport(info);
            const saved = this.config?.profiles[centralId];
            if (saved && saved.nodeId !== credentials.nodeId)
                throw new Error('该中央已有另一节点绑定，拒绝替换现有节点身份');
            if (
                this.config?.enabled &&
                this.config.centralId !== centralId &&
                target.activeInstance === true
            ) {
                throw new ConnectionIssueError(
                    'registration',
                    'instance_conflict',
                    '目标中央已连接相同节点的活动实例',
                );
            }
        }
        const same = Boolean(
            this.config &&
                this.config.mode === mode &&
                (mode === 'local' || this.config.centralId === centralId),
        );
        if (
            same &&
            this.phase === 'ready' &&
            (mode === 'local' || this.config!.centerUrl === centerUrl)
        ) {
            const profile = this.config!.profiles[centralId];
            if (
                mode === 'external' &&
                profile &&
                label !== undefined &&
                profile.label !== (label || undefined)
            ) {
                const previousLabel = profile.label;
                profile.label = label || undefined;
                try {
                    await this.persist();
                } catch (error) {
                    profile.label = previousLabel;
                    throw error;
                }
            }
            return;
        }
        if (
            this.config?.forcedStopped &&
            (!same || (mode === 'external' && this.config.centerUrl !== centerUrl))
        ) {
            throw new ConnectionIssueError(
                'startup',
                'connection_busy',
                '请先恢复强制退出的原连接，再切换中央或修改地址',
            );
        }
        if (mode === 'local') this.runtimeProgress = { stage: 'preparing' };
        const entry =
            mode === 'local'
                ? ((await this.localEntry(true)) ??
                  (await this.runtime.download(input.confirmRuntimeDownload, (progress) => {
                      this.runtimeProgress = progress;
                  })))
                : undefined;
        if (this.disposed) throw new Error('插件正在停止');
        if (mode === 'local') this.runtimeProgress = { stage: 'switching' };
        if (!same || this.phase === 'ready') {
            try {
                await this.idle();
            } catch (error) {
                if (
                    mode !== 'local' ||
                    this.config?.mode !== 'external' ||
                    !isCentralOffline(error)
                )
                    throw error;
                await this.shutdown(false, false);
                try {
                    const issue = this.localBlockers(this.config.centralId);
                    if (issue) throw issue;
                } catch (journalError) {
                    this.phase = 'error';
                    this.fail(journalError, '无法核验原连接的本机执行记录');
                    throw journalError;
                }
                this.record('原中央不可达，保留原连接配置和执行记录，继续启动本机中央');
            }
        }
        const profiles = this.config?.profiles ?? {};
        const prior = this.config;
        if (prior?.mode === 'external') {
            const priorNode = this.secrets.nodes[prior.centralId];
            let priorProfile = profiles[prior.centralId];
            if (!priorProfile && priorNode) {
                priorProfile = { nodeId: priorNode.nodeId, workspaces: [] };
                profiles[prior.centralId] = priorProfile;
            }
            if (priorProfile) priorProfile.centerUrl = prior.centerUrl;
        }
        this.claimed = true;
        await this.shutdown(false);
        await this.runtime.discardReplaced();
        this.config = {
            version: 1,
            enabled: true,
            mode,
            centerUrl,
            centralId,
            reviewIdentity: mode === 'local' ? reviewIdentity : '',
            ...(prior?.executionSettings ? { executionSettings: prior.executionSettings } : {}),
            profiles,
            ...(prior?.forcedStopped ? { forcedStopped: true } : {}),
        };
        if (credentials) {
            this.secrets.nodes[centralId] = credentials;
            let profile = profiles[centralId];
            if (!profile) {
                profile = {
                    nodeId: credentials.nodeId,
                    workspaces: [],
                };
                profiles[centralId] = profile;
            }
            profile.centerUrl = centerUrl;
            if (label !== undefined) profile.label = label || undefined;
        } else {
            this.runtimeProgress = { stage: 'starting' };
        }
        await this.persist();
        await this.resume(entry);
    }

    async disable(forceCentralId?: string): Promise<void> {
        return this.run(() =>
            this.withOwnership(async () => {
                if (!this.config) return;
                if (forceCentralId !== undefined) {
                    if (
                        this.staticManaged ||
                        !forceCentralId ||
                        this.config.centralId !== forceCentralId
                    )
                        throw new Error('当前连接已变化，请重新确认强制退出');
                    if (!this.config.enabled) return;
                    const stopped: ConnectionConfig = {
                        ...this.config,
                        enabled: false,
                        forcedStopped: true,
                    };
                    await saveJson(path.join(this.options.directory, 'connection.json'), stopped);
                    this.config = stopped;
                    await this.shutdown(false);
                } else {
                    if (!this.config.enabled && this.config.forcedStopped) return;
                    await this.idle(true);
                    await this.shutdown(false);
                    this.config.enabled = false;
                    await this.persist();
                }
                this.phase = 'stopped';
                this.runtimeProgress = undefined;
                this.error = '';
                this.issue = undefined;
                this.generation++;
            }),
        );
    }

    private async verifySavedExternalCentralForForget(
        centralId: string,
        centerUrl: string,
        force: boolean,
    ): Promise<void> {
        // 删除仍持凭据的已保存外部中央前，必须核验本地日志与远端未决指令（AC-PLUGIN-CENTRAL-04）。
        const local = this.localBlockers(centralId);
        const credentials = this.secrets.nodes[centralId];
        if (!credentials) {
            if (local) throw local;
            return;
        }
        let status: NodeStatus;
        try {
            const verified = await this.inspectCentral(centerUrl);
            if (verified.centralId !== centralId) {
                throw new ConnectionIssueError(
                    'server',
                    'central_identity_changed',
                    '该地址已属于另一中央，请核对原中央地址',
                );
            }
            status = (await this.request(
                centerUrl,
                'node-api/v1/status',
                credentials.token,
                {},
            )) as NodeStatus;
            if (status.centralId !== centralId || status.nodeId !== credentials.nodeId) {
                throw new ConnectionIssueError(
                    'server',
                    'central_identity_changed',
                    '原中央或节点身份已变化，请核对原连接',
                );
            }
        } catch (error) {
            if (local) throw local;
            // 仅在本地日志无未决阻塞且用户显式强制确认时，允许在远端不可达或凭据校验失败时继续删除（AC-PLUGIN-CENTRAL-04）。
            const unreachableOrRejected =
                isCentralOffline(error) ||
                error instanceof CentralRequestError ||
                (error instanceof ConnectionIssueError && error.code === 'server_unavailable');
            if (force && unreachableOrRejected) {
                this.record('原中央不可达或无法核验，已按显式强制确认继续删除已保存配置');
                return;
            }
            throw error;
        }
        const issue = this.pendingIssue(status, this.localBlockers(centralId));
        if (issue) {
            if (!force) throw issue;
            const currentLocal = this.localBlockers(centralId);
            if (currentLocal) throw currentLocal;
            this.record('已按显式强制确认删除仍有远端未决任务的外部中央配置');
            return;
        }
        if (status.activeInstance === true && !force) {
            throw new ConnectionIssueError(
                'startup',
                'connection_busy',
                '原节点仍有活动实例，请先确认旧节点已停止',
            );
        }
    }

    async forget(input: Record<string, unknown>): Promise<void> {
        return this.run(() =>
            this.withOwnership(async () => {
                const centralId = typeof input.centralId === 'string' ? input.centralId : '';
                const config = this.config;
                const centerUrl = this.savedAddress(centralId);
                if (!config || !centerUrl) throw new Error('已保存的连接不存在，请刷新连接列表');
                const configFile = path.join(this.options.directory, 'connection.json');
                const current = config.mode === 'external' && config.centralId === centralId;
                const force = input.force === true;
                if (current) {
                    if (config.forcedStopped)
                        throw new Error('请先恢复强制退出的原连接，再删除配置');
                    if (config.enabled && input.stopCurrent !== true)
                        throw new Error('该连接正在使用，请刷新后确认停止并删除');
                    if (config.enabled) {
                        await this.idle();
                    } else {
                        await this.verifySavedExternalCentralForForget(centralId, centerUrl, force);
                    }
                    await this.shutdown(false);
                    if (config.enabled) {
                        const stopped = { ...config, enabled: false };
                        await saveJson(configFile, stopped);
                        this.config = stopped;
                    }
                    this.runtimeProgress = undefined;
                    this.error = '';
                    this.issue = undefined;
                    this.generation++;
                } else {
                    await this.verifySavedExternalCentralForForget(centralId, centerUrl, force);
                }

                const next = structuredClone(config);
                const profile = next.profiles[centralId];
                if (profile) {
                    delete profile.centerUrl;
                    delete profile.label;
                }
                if (current) {
                    next.enabled = false;
                    next.centerUrl = '';
                    next.centralId = '';
                    next.reviewIdentity = '';
                }
                const nextSecrets = { ...this.secrets, nodes: { ...this.secrets.nodes } };
                delete nextSecrets.nodes[centralId];
                // 凭据移除后才隐藏配置，中断后仍可从列表继续删除。
                await saveJson(
                    path.join(this.options.directory, 'connection-secrets.json'),
                    nextSecrets,
                );
                this.secrets = nextSecrets;
                await saveJson(configFile, next);
                this.config = next;
            }),
        );
    }

    async project(input: Record<string, unknown>, sessionId?: string): Promise<void> {
        return this.run(() =>
            this.withOwnership(async () => {
                if (
                    !this.config?.enabled ||
                    (this.phase !== 'ready' &&
                        !(
                            this.phase === 'error' &&
                            input.enabled === false &&
                            typeof input.workspaceId === 'string'
                        ))
                )
                    throw new Error('请先启用中央连接');
                if (typeof input.enabled !== 'boolean') throw new Error('项目接入状态无效');
                const profile = this.config.profiles[this.config.centralId]!;
                const workspaces = structuredClone(profile.workspaces);
                let workspace = workspaces.find((value) => value.workspaceId === input.workspaceId);
                if (!workspace && typeof input.candidateId === 'string') {
                    const candidate = (await this.options.candidates(sessionId)).find(
                        (value) => value.id === input.candidateId,
                    );
                    if (!candidate || candidate.error || !candidate.vcsType || !candidate.target)
                        throw new Error(candidate?.error ?? '项目候选已变化，请刷新后重新选择');
                    // 防御性校验：即使候选列表未报错，共存 .svn/.git 目录也必须阻断接入（AC-APPROVE-MERGE-01）。
                    if (inspectVcsDirectory(candidate.root).ambiguous) {
                        throw new Error(AMBIGUOUS_VCS_ERROR);
                    }
                    const normalizeRoot = (value: string): string => {
                        const resolved = path.resolve(value);
                        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
                    };
                    workspace = workspaces.find(
                        (value) => normalizeRoot(value.root) === normalizeRoot(candidate.root),
                    );
                    if (!workspace) {
                        workspace = {
                            workspaceId: `ws-${candidate.id}`,
                            root: candidate.root,
                            label: candidate.label,
                            vcsType: candidate.vcsType,
                            target: candidate.target,
                            enabled: true,
                        };
                        workspaces.push(workspace);
                    }
                }
                if (!workspace) throw new Error('项目接入记录不存在');
                workspace.enabled = input.enabled;
                const state = await this.idle();
                this.clearRemoteStatusCache();
                this.phase = 'starting';
                try {
                    const project = state?.projects.find(
                        (project) => project.workspaceId === workspace.workspaceId,
                    );
                    if (!input.enabled && project?.enabled) {
                        await this.request(
                            this.config.centerUrl,
                            'node-api/v1/projects/ensure',
                            this.secrets.nodes[this.config.centralId]!.token,
                            {
                                instanceId: this.node?.instanceId ?? state!.instanceId,
                                workspaceId: workspace.workspaceId,
                                name: project.name,
                                enabled: false,
                            },
                        );
                    }
                    const node = this.node;
                    this.node = null;
                    if (node) await node.stop();
                    else if (state?.instanceId)
                        await this.request(
                            this.config.centerUrl,
                            'node-api/v1/disconnect',
                            this.secrets.nodes[this.config.centralId]!.token,
                            { instanceId: state.instanceId },
                        );
                    profile.workspaces = workspaces;
                    await this.persist();
                    await this.connectNode({
                        workspaceId: workspace.workspaceId,
                        enabled: input.enabled,
                    });
                    await this.persist();
                    this.connectGateway();
                    this.phase = 'ready';
                    this.error = '';
                    this.issue = undefined;
                } catch (error) {
                    this.phase = 'error';
                    this.fail(error, '项目接入失败');
                    throw error;
                }
            }),
        );
    }

    /** 更新节点默认执行配置或单工作副本覆盖配置（SPEC §6.4 / AC-SETTINGS-01），不经中央下发。 */
    async updateSettings(input: Record<string, unknown>): Promise<void> {
        return this.run(() =>
            this.withOwnership(async () => {
                if (this.staticManaged) await this.idle();
                if (!this.config) throw new Error('请先保存或启用中央连接后再配置节点执行参数');
                const scope = input.scope === 'workspace' ? 'workspace' : 'node';
                const currentDefaults = normalizeNodeExecutionSettings(
                    this.config.executionSettings,
                );
                const profile = this.config.profiles[this.config.centralId];

                let nextDefaults = currentDefaults;
                let nextWorkspaces = profile ? structuredClone(profile.workspaces) : undefined;

                if (scope === 'node') {
                    if (!input.settings || typeof input.settings !== 'object') {
                        throw new Error('节点执行配置格式无效');
                    }
                    nextDefaults = normalizeNodeExecutionSettings(
                        input.settings as Partial<NodeExecutionSettings>,
                        currentDefaults,
                    );
                    const allRoots = Object.values(this.config.profiles).flatMap((p) =>
                        p.workspaces.filter((w) => !w.settings?.shadowGitRoot).map((w) => w.root),
                    );
                    const errors = await validateNodeExecutionSettings(nextDefaults, allRoots);
                    if (errors.length > 0) throw new Error(errors.join('；'));
                } else {
                    const workspaceId =
                        typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
                    if (!workspaceId || !nextWorkspaces) throw new Error('目标工作副本不存在');
                    const target = nextWorkspaces.find((w) => w.workspaceId === workspaceId);
                    if (!target) throw new Error('目标工作副本不存在');
                    if (input.settings === null) {
                        delete target.settings;
                    } else if (input.settings && typeof input.settings === 'object') {
                        const partial = normalizePartialNodeExecutionSettings(
                            input.settings as Partial<NodeExecutionSettings>,
                        );
                        const effective = { ...currentDefaults, ...partial };
                        const errors = await validateNodeExecutionSettings(effective, [
                            target.root,
                        ]);
                        if (errors.length > 0) throw new Error(errors.join('；'));
                        target.settings = Object.keys(partial).length > 0 ? partial : undefined;
                    } else {
                        throw new Error('工作副本执行配置格式无效');
                    }
                }

                const shouldReconnect = Boolean(this.config.enabled && this.phase === 'ready');
                let state: NodeStatus | null = null;
                if (shouldReconnect) {
                    state = await this.idle();
                    this.clearRemoteStatusCache();
                    this.phase = 'starting';
                }

                const previousDefaults = this.config.executionSettings;
                const previousWorkspaces = profile?.workspaces;
                try {
                    if (shouldReconnect) {
                        const node = this.node;
                        this.node = null;
                        if (node) await node.stop();
                        else if (state?.instanceId) {
                            await this.request(
                                this.config.centerUrl,
                                'node-api/v1/disconnect',
                                this.secrets.nodes[this.config.centralId]!.token,
                                { instanceId: state.instanceId },
                            );
                        }
                    }
                    this.config.executionSettings = nextDefaults;
                    if (profile && nextWorkspaces) profile.workspaces = nextWorkspaces;
                    await this.persist();
                    if (shouldReconnect) {
                        await this.connectNode();
                        await this.persist();
                        this.connectGateway();
                        this.phase = 'ready';
                        this.error = '';
                        this.issue = undefined;
                    }
                } catch (error) {
                    if (!shouldReconnect) {
                        this.config.executionSettings = previousDefaults;
                        if (profile && previousWorkspaces) profile.workspaces = previousWorkspaces;
                    } else {
                        this.phase = 'error';
                        this.fail(error, '应用节点执行配置失败');
                    }
                    throw error;
                }
            }),
        );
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
            // 显式实时探测使既有轮询复用失效，避免后续轮询附着到已被覆盖的旧请求（AC-PLUGIN-CENTRAL-07）。
            this.inflightPollStatus = undefined;
        }

        const seq = ++this.remoteStatusSeq;
        const probe = (async (): Promise<{ status: NodeStatus | null; reachable: boolean }> => {
            try {
                const remote = (await this.request(
                    config.centerUrl,
                    'node-api/v1/status',
                    token,
                    {},
                )) as NodeStatus;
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
        options?: { allowCachedRemote?: boolean },
    ): Promise<Record<string, unknown>> {
        const config = this.config;
        const profile = config?.profiles[config.centralId];
        const projects = structuredClone(profile?.workspaces ?? []);
        let serverReachable: boolean | undefined;
        let nodeOnline = false;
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
            const status = remote.status;
            nodeOnline = Boolean(
                status &&
                    serverReachable &&
                    status.nodeId === credentials?.nodeId &&
                    status.online === true &&
                    status.activeInstance === true &&
                    this.node?.instanceId === instanceId &&
                    status.instanceId === instanceId,
            );
            if (nodeOnline && status && Array.isArray(status.projects)) {
                for (const workspace of projects) {
                    const project = status.projects.find(
                        (value: { workspaceId: string }) =>
                            value.workspaceId === workspace.workspaceId,
                    );
                    if (project) {
                        workspace.enabled = project.enabled;
                        workspace.label = project.name;
                    }
                }
            }
        }
        const localAvailable = Boolean(await this.localEntry(false));
        const localRuntimeDownload = localAvailable ? undefined : await this.runtime.offer();
        const localCentralId =
            this.secrets.localCentralId ??
            (config?.mode === 'local' ? config.centralId : undefined);
        const localReviewIdentity =
            this.secrets.localReviewIdentity ??
            (config?.mode === 'local' && config.centralId ? config.reviewIdentity : undefined);
        const savedConnections = Object.entries(config?.profiles ?? {}).flatMap(
            ([centralId, profile]) => {
                const centerUrl =
                    config?.mode === 'external' && config.centralId === centralId
                        ? config.centerUrl
                        : profile.centerUrl;
                return centralId !== localCentralId && centerUrl
                    ? [{ centralId, centerUrl, label: profile.label, nodeId: profile.nodeId }]
                    : [];
            },
        );
        const executionSettings = normalizeNodeExecutionSettings(
            config?.executionSettings ?? this.staticManagedConnection?.settings,
        );
        const staticProjects =
            this.staticManaged && this.staticManagedConnection
                ? this.staticManagedConnection.workspaces.map((ws) => {
                      const workspaceIssue = this.staticNode?.workspaceIssue(ws.workspaceId);
                      const effectiveSettings = {
                          ...executionSettings,
                          ...normalizePartialNodeExecutionSettings(ws.settings),
                      };
                      return {
                          projectId: ws.workspaceId,
                          workspaceId: ws.workspaceId,
                          label: ws.label,
                          root: ws.root,
                          vcsType: ws.vcsType ?? 'git',
                          target: ws.target ?? '',
                          enabled: true,
                          ...(ws.settings ? { settings: ws.settings } : {}),
                          effectiveSettings,
                          ...(workspaceIssue ? { workspaceIssue } : {}),
                      };
                  })
                : [];
        const effectivePhase =
            this.staticManaged && !config
                ? this.staticNode
                    ? 'ready'
                    : this.staticManagedError
                      ? 'error'
                      : 'stopped'
                : this.phase;
        const effectiveNodeOnline =
            this.staticManaged && !config ? Boolean(this.staticNode) : nodeOnline;
        const effectiveReachable =
            this.staticManaged && !config
                ? this.staticNode
                    ? true
                    : this.staticManagedError
                      ? false
                      : undefined
                : serverReachable;
        const effectiveError =
            this.staticManaged && !config ? this.staticManagedError || this.error : this.error;
        return {
            controlToken: this.controlToken,
            configured: this.configured,
            staticManaged: this.staticManaged,
            enabled: config?.enabled ?? Boolean(this.staticManaged && this.staticNode),
            mode: config?.mode ?? (this.staticManaged ? 'external' : 'local'),
            centerUrl: config?.centerUrl ?? this.staticManagedConnection?.centerUrl ?? '',
            centralId: config?.centralId ?? '',
            nodeId: profile?.nodeId ?? this.staticManagedConnection?.nodeId ?? '',
            reviewIdentity: config?.reviewIdentity ?? '',
            executionSettings,
            phase: effectivePhase,
            serverReachable: effectiveReachable,
            nodeOnline: effectiveNodeOnline,
            error: effectiveError,
            issue: this.issue,
            generation: this.generation,
            candidates: await this.options.candidates(sessionId),
            projects:
                this.staticManaged && !config
                    ? staticProjects
                    : projects.map((workspace) => {
                          const workspaceIssue = this.node?.workspaceIssue(workspace.workspaceId);
                          const effectiveSettings = {
                              ...executionSettings,
                              ...normalizePartialNodeExecutionSettings(workspace.settings),
                          };
                          return {
                              ...workspace,
                              effectiveSettings,
                              ...(workspaceIssue ? { workspaceIssue } : {}),
                          };
                      }),
            logs: [...this.logs],
            hasCredentials: Boolean(config && this.secrets.nodes[config.centralId]),
            localAvailable,
            localRuntimeDownload,
            runtimeProgress: this.runtimeProgress,
            localReviewIdentity,
            savedConnections,
            localRuntimeUpdate:
                config?.mode === 'local' && this.phase === 'ready' ? this.runtimeUpdate : undefined,
        };
    }

    async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
                if (this.phase !== 'ready') throw new Error('中央尚未就绪，请先检查连接');
                await this.gateway.handle(req, res);
                return;
            }
            if (
                url.pathname !== CONNECTION_PREFIX &&
                !url.pathname.startsWith(`${CONNECTION_PREFIX}/`)
            ) {
                res.writeHead(404, {
                    'cache-control': 'no-store',
                    'content-type': 'application/json; charset=utf-8',
                });
                res.end(JSON.stringify({ error: { code: 'not_found', message: '未找到路由' } }));
                return;
            }
            const endpoint = url.pathname.slice(CONNECTION_PREFIX.length).replace(/\/$/, '');
            if (req.method === 'GET' && endpoint === '/progress') {
                res.writeHead(200, {
                    'cache-control': 'no-store',
                    'content-type': 'application/json; charset=utf-8',
                });
                res.end(JSON.stringify(this.runtimeProgress ?? null));
                return;
            }
            if (req.method === 'GET' && !endpoint) {
                res.setHeader('cache-control', 'no-store');
                res.setHeader('content-type', 'application/json; charset=utf-8');
                const allowCachedRemote = url.searchParams.get('poll') === '1';
                res.end(
                    JSON.stringify(
                        await this.status(url.searchParams.get('sessionId') ?? undefined, {
                            allowCachedRemote,
                        }),
                    ),
                );
                return;
            }
            const headerToken = req.headers['x-dsh-review-control'];
            const provided =
                typeof headerToken === 'string' ? Buffer.from(headerToken, 'utf8') : null;
            const expected = Buffer.from(this.controlToken, 'utf8');
            const tokenMatches =
                provided !== null &&
                provided.length === expected.length &&
                timingSafeEqual(provided, expected);
            if (req.method !== 'POST' || !tokenMatches) {
                res.writeHead(403, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: '插件管理请求校验失败，请刷新页面' } }));
                return;
            }
            const input = JSON.parse((await requestBody(req)).toString('utf8') || '{}') as Record<
                string,
                unknown
            >;
            draftToken = typeof input?.token === 'string' ? input.token.trim() : undefined;
            let result: unknown = { ok: true };
            if (endpoint === '/test') result = await this.test(input);
            else if (endpoint === '/apply') await this.apply(input);
            else if (endpoint === '/stop') await this.disable();
            else if (endpoint === '/force-stop') {
                if (input.confirm !== true || typeof input.centralId !== 'string')
                    throw new Error('请确认强制退出当前连接');
                await this.disable(input.centralId);
            } else if (endpoint === '/forget') await this.forget(input);
            else if (endpoint === '/projects')
                await this.project(input, url.searchParams.get('sessionId') ?? undefined);
            else if (endpoint === '/settings') await this.updateSettings(input);
            else if (endpoint === '/client-error') this.recordClientError(input);
            else {
                res.writeHead(404);
                res.end();
                return;
            }
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify(result));
        } catch (error) {
            if (res.headersSent) {
                res.end();
                return;
            }
            if (error instanceof PayloadTooLargeError) {
                res.writeHead(413, {
                    'content-type': 'application/json; charset=utf-8',
                    'cache-control': 'no-store',
                });
                res.end(
                    JSON.stringify({
                        error: { code: 'bad_request', message: error.message },
                    }),
                );
                return;
            }
            if (error instanceof URIError) {
                res.writeHead(400, {
                    'content-type': 'application/json; charset=utf-8',
                    'cache-control': 'no-store',
                });
                res.end(
                    JSON.stringify({
                        error: { code: 'bad_request', message: '请求路径编码无效' },
                    }),
                );
                return;
            }
            const { message, issue } = this.describe(error, '插件中央操作失败', draftToken);
            this.record(message, issue?.detail);
            res.writeHead(409, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
            });
            res.end(JSON.stringify({ error: { message, ...issue } }));
        }
    }

    private recordClientError(input: Record<string, unknown>): void {
        const source =
            typeof input.source === 'string' && input.source.trim()
                ? input.source.trim().slice(0, 64)
                : 'client';
        const message =
            typeof input.message === 'string' && input.message.trim()
                ? input.message.trim().slice(0, 500)
                : '未知前端渲染异常';
        const route =
            typeof input.route === 'string' && input.route.trim()
                ? input.route.trim().slice(0, 256)
                : '';
        const stack =
            typeof input.stack === 'string' && input.stack.trim()
                ? input.stack.trim().slice(0, 2000)
                : '';
        debugLog('client-error', `${source}: ${message}`, {
            ...(route ? { route } : {}),
            ...(stack ? { stack } : {}),
        });
        this.record(`前端渲染异常（${source}）：${message}`, stack || route || undefined);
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
        await this.queue.catch(() => {});
        await this.shutdown();
    }
}
