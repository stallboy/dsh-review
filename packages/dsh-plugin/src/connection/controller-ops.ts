/**
 * 连接变更与项目/配置管理操作集（从 `controller.ts` 拆离）：
 * - `runForgetConnection`（AC-PLUGIN-CENTRAL-04：删除已保存外部中央前的本地+远端双核验）；
 * - `runProjectUpdate`（工作副本接入/停用，先重连后落盘，失败回滚快照并关闭网关）；
 * - `runSettingsUpdate`（AC-SETTINGS-01：节点默认/单工作副本执行配置更新，先重连后落盘与失败回滚）。
 */

import path from 'node:path';
import type { NodeExecutionSettings } from '../host/domain/types.js';
import { debugLog } from '../host/runtime/debug-log.js';
import {
    inspectVcsDirectory,
    normalizeNodeExecutionSettings,
    normalizePartialNodeExecutionSettings,
    validateNodeExecutionSettings,
} from '../host/runtime/settings.js';
import type { ManagedHandle } from '../managed/managed-config.js';
import {
    AMBIGUOUS_VCS_ERROR,
    saveJson,
    type Candidate,
    type ConnectionConfig,
    type ConnectionSecrets,
} from './config.js';
import {
    CentralRequestError,
    ConnectionIssueError,
    isCentralOffline,
    type CentralCheck,
    type ConnectionIssue,
    type NodeStatus,
} from './ownership.js';

export interface ControllerOpsContext {
    readonly directory: string;
    readonly staticManaged: boolean;
    getConfig(): ConnectionConfig | null;
    setConfig(next: ConnectionConfig | null): void;
    getSecrets(): ConnectionSecrets;
    setSecrets(next: ConnectionSecrets): void;
    getPhase(): 'stopped' | 'starting' | 'ready' | 'error';
    setPhase(next: 'stopped' | 'starting' | 'ready' | 'error'): void;
    getNode(): ManagedHandle | null;
    setNode(next: ManagedHandle | null): void;
    clearFailure(): void;
    bumpGeneration(): void;
    clearRuntimeProgress(): void;
    clearRemoteStatusCache(): void;
    closeGateway(): void;
    connectGateway(): void;
    persist(): Promise<void>;
    record(message: string, detail?: string): void;
    fail(error: unknown, fallback: string): void;
    savedAddress(centralId: string): string | undefined;
    localBlockers(centralId: string): ConnectionIssueError | undefined;
    pendingIssue(
        status: NodeStatus,
        local?: ConnectionIssueError,
    ): ConnectionIssueError | undefined;
    inspectCentral(centerUrl: string): Promise<CentralCheck>;
    request<T = Record<string, unknown>>(
        centerUrl: string,
        pathname: string,
        token?: string,
        payload?: unknown,
    ): Promise<T>;
    idle(includeCentral?: boolean): Promise<NodeStatus | null>;
    shutdown(releaseLock?: boolean, disconnectNode?: boolean): Promise<void>;
    connectNode(change?: { workspaceId: string; enabled: boolean }): Promise<void>;
    listCandidates(sessionId?: string): Promise<Candidate[]>;
    describe(
        error: unknown,
        fallback: string,
        extraSecret?: string,
    ): { message: string; issue?: ConnectionIssue };
}

async function verifySavedExternalCentralForForget(
    ctx: ControllerOpsContext,
    centralId: string,
    centerUrl: string,
    force: boolean,
): Promise<void> {
    // 删除仍持凭据的已保存外部中央前，必须核验本地日志与远端未决指令（AC-PLUGIN-CENTRAL-04）。
    const local = ctx.localBlockers(centralId);
    const credentials = ctx.getSecrets().nodes[centralId];
    if (!credentials) {
        if (local) throw local;
        return;
    }
    let status: NodeStatus;
    try {
        const verified = await ctx.inspectCentral(centerUrl);
        if (verified.centralId !== centralId) {
            throw new ConnectionIssueError(
                'server',
                'central_identity_changed',
                '该地址已属于另一中央，请核对原中央地址',
            );
        }
        status = await ctx.request<NodeStatus>(
            centerUrl,
            'node-api/v1/status',
            credentials.token,
            {},
        );
        if (status.centralId !== centralId || status.nodeId !== credentials.nodeId) {
            throw new ConnectionIssueError(
                'server',
                'central_identity_changed',
                '原中央或节点身份已变化，请核对原连接',
            );
        }
    } catch (error) {
        if (local) throw local;
        const unreachableOrRejected =
            isCentralOffline(error) ||
            error instanceof CentralRequestError ||
            (error instanceof ConnectionIssueError && error.code === 'server_unavailable');
        if (force && unreachableOrRejected) {
            ctx.record('原中央不可达或无法核验，已按显式强制确认继续删除已保存配置');
            return;
        }
        throw error;
    }
    const issue = ctx.pendingIssue(status, ctx.localBlockers(centralId));
    if (issue) {
        if (!force) throw issue;
        const currentLocal = ctx.localBlockers(centralId);
        if (currentLocal) throw currentLocal;
        ctx.record('已按显式强制确认删除仍有远端未决任务的外部中央配置');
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

export async function runForgetConnection(
    ctx: ControllerOpsContext,
    input: Record<string, unknown>,
): Promise<void> {
    const centralId = typeof input.centralId === 'string' ? input.centralId : '';
    const config = ctx.getConfig();
    const centerUrl = ctx.savedAddress(centralId);
    if (!config || !centerUrl) throw new Error('已保存的连接不存在，请刷新连接列表');
    const configFile = path.join(ctx.directory, 'connection.json');
    const current = config.mode === 'external' && config.centralId === centralId;
    const force = input.force === true;
    if (current) {
        if (config.forcedStopped) {
            throw new Error('请先恢复强制退出的原连接，再删除配置');
        }
        if (config.enabled && input.stopCurrent !== true) {
            throw new Error('该连接正在使用，请刷新后确认停止并删除');
        }
        if (config.enabled) {
            await ctx.idle();
        } else {
            await verifySavedExternalCentralForForget(ctx, centralId, centerUrl, force);
        }
        await ctx.shutdown(false);
        if (config.enabled) {
            const stopped = { ...config, enabled: false };
            await saveJson(configFile, stopped);
            ctx.setConfig(stopped);
        }
        ctx.clearRuntimeProgress();
        ctx.clearFailure();
        ctx.bumpGeneration();
    } else {
        await verifySavedExternalCentralForForget(ctx, centralId, centerUrl, force);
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
    const secrets = ctx.getSecrets();
    const nextSecrets = { ...secrets, nodes: { ...secrets.nodes } };
    delete nextSecrets.nodes[centralId];
    // 凭据移除后才隐藏配置，中断后仍可从列表继续删除。
    await saveJson(path.join(ctx.directory, 'connection-secrets.json'), nextSecrets);
    ctx.setSecrets(nextSecrets);
    await saveJson(configFile, next);
    ctx.setConfig(next);
}

export async function runProjectUpdate(
    ctx: ControllerOpsContext,
    input: Record<string, unknown>,
    sessionId?: string,
): Promise<void> {
    const config = ctx.getConfig();
    const phase = ctx.getPhase();
    if (
        !config?.enabled ||
        (phase !== 'ready' &&
            !(
                phase === 'error' &&
                input.enabled === false &&
                typeof input.workspaceId === 'string'
            ))
    ) {
        throw new Error('请先启用中央连接');
    }
    if (typeof input.enabled !== 'boolean') throw new Error('项目接入状态无效');
    const profile = config.profiles[config.centralId];
    if (!profile) throw new Error('中央配置档案缺失，请重新连接');
    const previousWorkspaces = structuredClone(profile.workspaces);
    const workspaces = structuredClone(profile.workspaces);
    let workspace = workspaces.find((value) => value.workspaceId === input.workspaceId);
    if (!workspace && typeof input.candidateId === 'string') {
        const candidate = (await ctx.listCandidates(sessionId)).find(
            (value) => value.id === input.candidateId,
        );
        if (!candidate || candidate.error || !candidate.vcsType || !candidate.target) {
            throw new Error(candidate?.error ?? '项目候选已变化，请刷新后重新选择');
        }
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
    const state = await ctx.idle();
    ctx.clearRemoteStatusCache();
    ctx.setPhase('starting');
    const secrets = ctx.getSecrets();
    const nodeSecret = secrets.nodes[config.centralId];
    if (!nodeSecret) throw new Error('节点凭据缺失，请重新连接');
    try {
        const project = state?.projects.find((item) => item.workspaceId === workspace.workspaceId);
        if (!input.enabled && project?.enabled) {
            await ctx.request(config.centerUrl, 'node-api/v1/projects/ensure', nodeSecret.token, {
                instanceId: ctx.getNode()?.instanceId ?? state?.instanceId ?? '',
                workspaceId: workspace.workspaceId,
                name: project.name,
                enabled: false,
            });
        }
        const node = ctx.getNode();
        ctx.setNode(null);
        if (node) await node.stop();
        else if (state?.instanceId) {
            await ctx.request(config.centerUrl, 'node-api/v1/disconnect', nodeSecret.token, {
                instanceId: state.instanceId,
            });
        }
        profile.workspaces = workspaces;
        await ctx.connectNode({
            workspaceId: workspace.workspaceId,
            enabled: input.enabled,
        });
        await ctx.persist();
        ctx.connectGateway();
        ctx.setPhase('ready');
        ctx.clearFailure();
    } catch (error) {
        profile.workspaces = previousWorkspaces;
        const failedNode = ctx.getNode();
        ctx.setNode(null);
        await failedNode?.stop().catch(() => undefined);
        ctx.closeGateway();
        ctx.setPhase('error');
        ctx.fail(error, '项目接入失败');
        throw error;
    }
}

export async function runSettingsUpdate(
    ctx: ControllerOpsContext,
    input: Record<string, unknown>,
): Promise<void> {
    if (ctx.staticManaged) await ctx.idle();
    const config = ctx.getConfig();
    if (!config) throw new Error('请先保存或启用中央连接后再配置节点执行参数');
    const scope = input.scope === 'workspace' ? 'workspace' : 'node';
    const currentDefaults = normalizeNodeExecutionSettings(config.executionSettings);
    const profile = config.profiles[config.centralId];

    let nextDefaults = currentDefaults;
    const nextWorkspaces = profile ? structuredClone(profile.workspaces) : undefined;

    if (scope === 'node') {
        if (!input.settings || typeof input.settings !== 'object') {
            throw new Error('节点执行配置格式无效');
        }
        nextDefaults = normalizeNodeExecutionSettings(
            input.settings as Partial<NodeExecutionSettings>,
            currentDefaults,
        );
        const allRoots = Object.values(config.profiles).flatMap((p) =>
            p.workspaces.filter((w) => !w.settings?.shadowGitRoot).map((w) => w.root),
        );
        const errors = await validateNodeExecutionSettings(nextDefaults, allRoots);
        if (errors.length > 0) throw new Error(errors.join('；'));
    } else {
        const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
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
            const errors = await validateNodeExecutionSettings(effective, [target.root]);
            if (errors.length > 0) throw new Error(errors.join('；'));
            target.settings = Object.keys(partial).length > 0 ? partial : undefined;
        } else {
            throw new Error('工作副本执行配置格式无效');
        }
    }

    const shouldReconnect = Boolean(config.enabled && ctx.getPhase() === 'ready');
    let state: NodeStatus | null = null;
    if (shouldReconnect) {
        state = await ctx.idle();
        ctx.clearRemoteStatusCache();
        ctx.setPhase('starting');
    }

    const previousDefaults = config.executionSettings
        ? structuredClone(config.executionSettings)
        : undefined;
    const previousWorkspaces = profile ? structuredClone(profile.workspaces) : undefined;
    const secrets = ctx.getSecrets();
    try {
        if (shouldReconnect) {
            const node = ctx.getNode();
            ctx.setNode(null);
            if (node) await node.stop();
            else if (state?.instanceId && secrets.nodes[config.centralId]) {
                const token = secrets.nodes[config.centralId]?.token;
                if (token) {
                    await ctx.request(config.centerUrl, 'node-api/v1/disconnect', token, {
                        instanceId: state.instanceId,
                    });
                }
            }
        }
        config.executionSettings = nextDefaults;
        if (profile && nextWorkspaces) profile.workspaces = nextWorkspaces;
        if (shouldReconnect) {
            await ctx.connectNode();
            await ctx.persist();
            ctx.connectGateway();
            ctx.setPhase('ready');
            ctx.clearFailure();
        } else {
            await ctx.persist();
        }
    } catch (error) {
        config.executionSettings = previousDefaults;
        if (profile && previousWorkspaces) profile.workspaces = previousWorkspaces;
        if (shouldReconnect) {
            const failedNode = ctx.getNode();
            ctx.setNode(null);
            await failedNode?.stop().catch(() => undefined);
            ctx.closeGateway();
            ctx.setPhase('error');
            ctx.fail(error, '应用节点执行配置失败');
        }
        throw error;
    }
}

export async function runIdleCheck(
    ctx: ControllerOpsContext,
    includeCentral = false,
): Promise<NodeStatus | null> {
    if (ctx.staticManaged) {
        throw new Error(
            '当前节点处于静态托管模式（managed-node.json）；请先在原中央处理未决任务，停用静态托管配置并重启插件，再应用新的交互连接。静态托管执行记录不会自动迁移',
        );
    }
    const config = ctx.getConfig();
    if (!config?.centralId) return null;
    const { centralId, centerUrl, enabled } = config;
    const local = ctx.localBlockers(centralId);
    if (local && (!includeCentral || !enabled)) throw local;
    if (!enabled) return null;
    const credentials = ctx.getSecrets().nodes[centralId];
    if (!credentials) throw local ?? new Error('无法核验原中央节点状态，请恢复原连接');
    const checkStatus = async (): Promise<NodeStatus> => {
        const status = await ctx.request<NodeStatus>(
            centerUrl,
            'node-api/v1/status',
            credentials.token,
            {},
        );
        if (status.centralId !== centralId || status.nodeId !== credentials.nodeId) {
            throw new Error('原中央或节点身份已变化，请核对原连接');
        }
        return status;
    };
    let status: NodeStatus;
    try {
        const verified = await ctx.inspectCentral(centerUrl);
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
    const issue = ctx.pendingIssue(status, ctx.localBlockers(centralId));
    if (issue) throw issue;
    const node = ctx.getNode();
    if (!node) {
        if (typeof status.activeInstance !== 'boolean' || typeof status.instanceId !== 'string') {
            throw new Error('中央缺少实例恢复状态，请升级后重试');
        }
        if (status.activeInstance) throw new Error('原节点仍有活动实例，请先确认旧节点已停止');
    }
    const instanceId = node?.instanceId ?? status.instanceId;
    if (instanceId) {
        try {
            await ctx.request(centerUrl, 'node-api/v1/quiesce', credentials.token, {
                instanceId,
            });
        } catch (error) {
            if (!(error instanceof CentralRequestError) || error.code !== 'node_busy') {
                throw error;
            }
            const updated = await checkStatus().catch(() => null);
            throw (updated && ctx.pendingIssue(updated, ctx.localBlockers(centralId))) || error;
        }
    }
    return status;
}

export async function runDisableConnection(
    ctx: ControllerOpsContext,
    forceCentralId?: string,
): Promise<void> {
    const config = ctx.getConfig();
    if (!config) return;
    if (forceCentralId !== undefined) {
        if (ctx.staticManaged || !forceCentralId || config.centralId !== forceCentralId) {
            throw new Error('当前连接已变化，请重新确认强制退出');
        }
        if (!config.enabled) return;
        const stopped: ConnectionConfig = {
            ...config,
            enabled: false,
            forcedStopped: true,
        };
        await saveJson(path.join(ctx.directory, 'connection.json'), stopped);
        ctx.setConfig(stopped);
        await ctx.shutdown(false);
    } else {
        if (!config.enabled && config.forcedStopped) return;
        await ctx.idle(true);
        await ctx.shutdown(false);
        config.enabled = false;
        await ctx.persist();
    }
    ctx.setPhase('stopped');
    ctx.clearRuntimeProgress();
    ctx.clearFailure();
    ctx.bumpGeneration();
}

export function recordClientErrorLog(
    directory: string,
    record: (message: string, detail?: string) => void,
    input: Record<string, unknown>,
): void {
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
    debugLog(
        'client-error',
        `${source}: ${message}`,
        {
            ...(route ? { route } : {}),
            ...(stack ? { stack } : {}),
        },
        directory,
    );
    record(`前端渲染异常（${source}）：${message}`, stack || route || undefined);
}
