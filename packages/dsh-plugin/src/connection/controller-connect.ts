/**
 * 插件节点连接装配与远端状态轮询缓存（从 `controller.ts` 拆离）：
 * - `connectManagedNode`：同步远端项目态、启动托管节点、逐项 ensure 激活项目并放开派发；
 * - `RemoteStatusTracker`：防抖缓存与在途去重远端 `node-api/v1/status` 探活请求。
 */

import path from 'node:path';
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
import type { ConnectionConfig, ConnectionSecrets } from './config.js';
import { type ConnectionIssue, type NodeStatus, registrationIssue } from './ownership.js';

const REMOTE_STATUS_POLL_TTL_MS = 10_000;

export interface ConnectManagedNodeContext {
    readonly directory: string;
    readonly config: ConnectionConfig;
    readonly secrets: ConnectionSecrets;
    readonly resolveCredential?: (reference: string) => Promise<string | undefined>;
    readonly auditSessions?: ManagedConfiguration['auditSessions'];
    readonly pollIntervalMs?: number;
    isStarting(): boolean;
    describe(error: unknown, fallback: string): { message: string; issue?: ConnectionIssue };
    record(message: string, detail?: string): void;
    request<T>(
        centerUrl: string,
        endpoint: string,
        token: string | undefined,
        body: Record<string, unknown>,
    ): Promise<T>;
}

export async function connectManagedNode(
    ctx: ConnectManagedNodeContext,
    change?: { workspaceId: string; enabled: boolean },
): Promise<ManagedHandle> {
    const { config } = ctx;
    const credentials = ctx.secrets.nodes[config.centralId];
    const profile = config.profiles[config.centralId];
    if (!credentials || !profile) throw new Error('节点凭据或配置档案缺失');

    const state = await ctx.request<NodeStatus>(
        config.centerUrl,
        'node-api/v1/status',
        credentials.token,
        {},
    );
    if (state.centralId !== config.centralId || state.nodeId !== credentials.nodeId) {
        throw new Error('中央或节点身份不匹配');
    }
    for (const workspace of profile.workspaces) {
        const project = state.projects.find((p) => p.workspaceId === workspace.workspaceId);
        if (project && change?.workspaceId !== workspace.workspaceId) {
            workspace.label = project.name;
            workspace.enabled = project.enabled;
            workspace.projectId = project.projectId;
        }
    }
    const active = profile.workspaces.filter((workspace) => workspace.enabled);
    const nodeDefaults = normalizeNodeExecutionSettings(config.executionSettings);
    const node = await startManagedNode(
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
            ...(ctx.auditSessions ? { auditSessions: ctx.auditSessions } : {}),
            ...(ctx.pollIntervalMs !== undefined ? { pollIntervalMs: ctx.pollIntervalMs } : {}),
        },
        path.join(ctx.directory, 'connections', config.centralId),
        ctx.resolveCredential ?? (async () => undefined),
        (error) => {
            if (ctx.isStarting()) return;
            const failure = ctx.describe(error, '节点连接异常');
            ctx.record(failure.message, failure.issue?.detail);
        },
    ).catch((error) => {
        throw error instanceof NodeRegistrationError ? registrationIssue(error) : error;
    });

    try {
        for (const workspace of active) {
            if (node.workspaceIssue(workspace.workspaceId)) continue;
            let result = await ctx.request<{
                project: { projectId: string; name: string; enabled: boolean };
            }>(config.centerUrl, 'node-api/v1/projects/ensure', credentials.token, {
                instanceId: node.instanceId,
                workspaceId: workspace.workspaceId,
                name: workspace.label,
                enabled: workspace.enabled,
                restore: true,
            });
            if (
                change?.workspaceId === workspace.workspaceId &&
                change.enabled !== result.project.enabled
            ) {
                result = await ctx.request<{
                    project: { projectId: string; name: string; enabled: boolean };
                }>(config.centerUrl, 'node-api/v1/projects/ensure', credentials.token, {
                    instanceId: node.instanceId,
                    workspaceId: workspace.workspaceId,
                    name: result.project.name,
                    enabled: change.enabled,
                });
            }
            workspace.projectId = result.project.projectId;
            workspace.label = result.project.name;
            workspace.enabled = result.project.enabled;
        }
        await ctx.request(config.centerUrl, 'node-api/v1/activate', credentials.token, {
            instanceId: node.instanceId,
        });
        node.completeConfiguration();
        return node;
    } catch (error) {
        await node.stop().catch(() => undefined);
        throw error;
    }
}

export class RemoteStatusTracker {
    private seq = 0;
    private cache?: {
        centralId: string;
        instanceId: string;
        generation: number;
        expiresAt: number;
        status: NodeStatus | null;
        reachable: boolean;
    };
    private inflight?: Promise<{ status: NodeStatus | null; reachable: boolean }>;

    clear(): void {
        this.seq += 1;
        this.cache = undefined;
        this.inflight = undefined;
    }

    async fetch(params: {
        config: ConnectionConfig;
        token: string | undefined;
        instanceId: string;
        generation: number;
        allowCachedRemote: boolean;
        getGeneration(): number;
        getActiveInstanceId(): string | undefined;
        request: ConnectManagedNodeContext['request'];
    }): Promise<{ status: NodeStatus | null; reachable: boolean }> {
        const { config, token, instanceId, generation, allowCachedRemote } = params;
        if (allowCachedRemote) {
            const cached = this.cache;
            if (
                cached &&
                cached.centralId === config.centralId &&
                cached.instanceId === instanceId &&
                cached.generation === generation &&
                Date.now() < cached.expiresAt
            ) {
                return { status: cached.status, reachable: cached.reachable };
            }
            if (this.inflight) return this.inflight;
        } else {
            this.inflight = undefined;
        }

        const seq = ++this.seq;
        const probe = (async (): Promise<{ status: NodeStatus | null; reachable: boolean }> => {
            try {
                const remote = await params.request<NodeStatus>(
                    config.centerUrl,
                    'node-api/v1/status',
                    token,
                    {},
                );
                const reachable = remote?.centralId === config.centralId;
                if (
                    seq === this.seq &&
                    params.getGeneration() === generation &&
                    params.getActiveInstanceId() === instanceId
                ) {
                    this.cache = {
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
                if (seq === this.seq) this.cache = undefined;
                return { status: null, reachable: false };
            }
        })();

        if (!allowCachedRemote) return probe;
        this.inflight = probe;
        try {
            return await probe;
        } finally {
            if (this.inflight === probe) this.inflight = undefined;
        }
    }
}
