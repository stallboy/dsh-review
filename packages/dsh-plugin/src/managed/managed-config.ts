/**
 * 托管节点配置装配与启动入口：
 * 从独立 `managed/types.ts` 读取共享接口，彻底消除与 `managed-operations.ts` 的循环依赖。
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectRecord } from '@dsh-review/protocol';
import type { ReviewApi } from '../host/api/api.js';
import type { ApiDeps } from '../host/api/context.js';
import type { NodeExecutionSettings } from '../host/domain/types.js';
import {
    dshHome,
    normalizeNodeExecutionSettings,
    normalizePartialNodeExecutionSettings,
} from '../host/runtime/settings.js';
import type { ManagedJournal } from './managed-journal.js';
import type { ManagedAuditSessions, ManagedWorkspace } from './types.js';

export type { ManagedAuditSessions, ManagedWorkspace };

export interface ManagedHandle {
    centerUrl: string;
    nodeId: string;
    instanceId: string;
    auditStageApi(sessionId: string): ReviewApi | undefined;
    hasUnsettled(): boolean;
    unsettled(): ReturnType<ManagedJournal['unsettled']>;
    workspaceIssue(workspaceId: string): string | undefined;
    completeConfiguration(): void;
    stop(disconnect?: boolean): Promise<void>;
}

export interface ManagedConfiguration {
    centerUrl: string;
    nodeId: string;
    token: string;
    workspaces: ManagedWorkspace[];
    pauseAdmission?: boolean;
    boundProjects?: ProjectRecord[];
    auditSessions?: ManagedAuditSessions;
    pollIntervalMs?: number;
}

export async function startManagedNode(
    input: ManagedConfiguration,
    directory: string,
    resolveCredential: (reference: string) => Promise<string | undefined>,
    onError: (error: Error) => void,
    waitReady = true,
): Promise<ManagedHandle> {
    if (Number(process.versions.node.split('.')[0]) < 24) {
        throw new Error('托管节点需要 Node.js 24 或更新版本');
    }
    const { ManagedJournal } = await import('./managed-journal.js');
    const { ManagedNode, managedCenterUrl } = await import('./managed-node.js');
    const centerUrl = managedCenterUrl(input.centerUrl);
    const { ManagedOperations } = await import('./managed-operations.js');
    const journal = new ManagedJournal(path.join(directory, 'journal.sqlite'));
    const operations = new ManagedOperations({
        dataDir: directory,
        journal,
        workspaces: input.workspaces,
        resolveCredential,
        ...(input.auditSessions ? { auditSessions: input.auditSessions } : {}),
    });
    try {
        const initializeWorkspaces = async () => {
            const projects =
                input.boundProjects ??
                (await fetch(new URL('node-api/v1/status', centerUrl), {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${input.token}`,
                        'content-type': 'application/json',
                    },
                    body: '{}',
                    signal: AbortSignal.timeout(3000),
                    redirect: 'error',
                }).then(async (response) => {
                    if (!response.ok) {
                        throw new Error(
                            `暂时无法核验中央保存的项目绑定（HTTP ${String(response.status)}）`,
                        );
                    }
                    const status = (await response.json()) as {
                        nodeId?: string;
                        projects?: ProjectRecord[];
                    };
                    if (status.nodeId !== input.nodeId || !Array.isArray(status.projects)) {
                        throw new Error('无法确认中央保存的节点身份或项目绑定');
                    }
                    return status.projects;
                }));
            await operations.init(projects);
        };
        const node = new ManagedNode({
            config: {
                centerUrl: input.centerUrl,
                nodeId: input.nodeId,
                token: input.token,
                get workspaces() {
                    return operations.registrations();
                },
                pauseAdmission: input.pauseAdmission,
            },
            journal,
            execute: (...args) => operations.execute(...args),
            read: (query, project, signal) => operations.read(query, project, signal),
            readDebugLogs: (query) => operations.readDebugLogs(query),
            snapshot: (project, signal) => operations.snapshot(project, signal),
            recover: (...args) => operations.recover(...args),
            workspaceIssues: () => operations.workspaceIssues(),
            refreshWorkspaceIssues: (projects) => operations.refreshWorkspaceIssues(projects),
            initializeWorkspaces,
            ...(input.pollIntervalMs !== undefined ? { pollIntervalMs: input.pollIntervalMs } : {}),
            onError,
        });
        await node.start();
        try {
            if (waitReady) await node.tick();
        } catch (error) {
            await node.stop();
            throw error;
        }
        return {
            centerUrl: input.centerUrl,
            nodeId: input.nodeId,
            instanceId: node.instanceId,
            auditStageApi: (sessionId) => operations.auditStageApi(sessionId),
            hasUnsettled: () => journal.hasUnsettled(),
            unsettled: () => journal.unsettled(),
            workspaceIssue: (workspaceId) => operations.workspaceIssue(workspaceId),
            completeConfiguration: () => node.completeConfiguration(),
            stop: async (disconnect = true) => {
                await node.stop(disconnect);
                if (disconnect) {
                    await fetch(new URL('node-api/v1/disconnect', centerUrl), {
                        method: 'POST',
                        headers: {
                            authorization: `Bearer ${input.token}`,
                            'content-type': 'application/json',
                        },
                        body: JSON.stringify({ instanceId: node.instanceId }),
                        signal: AbortSignal.timeout(2000),
                    }).catch(() => undefined);
                }
                await operations.stop();
                journal.close();
            },
        };
    } catch (error) {
        await operations.stop();
        journal.close();
        throw error;
    }
}

export async function loadManagedNode(
    resolveCredential: (reference: string) => Promise<string | undefined>,
    onError: (error: Error) => void,
    stageCapabilities?: Pick<ApiDeps, 'auditStageExecutor' | 'auditStageGates'>,
): Promise<ManagedHandle | null> {
    const directory = path.join(dshHome(), 'dsh-code-review');
    let input: Record<string, unknown>;
    try {
        input = JSON.parse(await readFile(path.join(directory, 'managed-node.json'), 'utf8'));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new Error('无法读取 managed-node.json，请检查 JSON 格式与文件权限');
    }
    if (
        typeof input.centerUrl !== 'string' ||
        typeof input.nodeId !== 'string' ||
        typeof input.tokenReference !== 'string' ||
        !Array.isArray(input.workspaces) ||
        !input.workspaces.length
    ) {
        throw new Error('托管节点配置缺少中央地址、节点标识、凭据引用或工作副本');
    }
    const token =
        process.env[input.tokenReference] ?? (await resolveCredential(input.tokenReference));
    if (!token) throw new Error('托管节点凭据引用无法解析');
    const nodeDefaults =
        input.settings && typeof input.settings === 'object'
            ? normalizeNodeExecutionSettings(input.settings as Partial<NodeExecutionSettings>)
            : undefined;
    const workspaces = (input.workspaces as ManagedWorkspace[]).map((workspace) => {
        if (!nodeDefaults && !workspace.settings) return workspace;
        const base = nodeDefaults ?? normalizeNodeExecutionSettings(undefined);
        const override = normalizePartialNodeExecutionSettings(workspace.settings);
        return { ...workspace, settings: { ...base, ...override } };
    });
    return startManagedNode(
        {
            centerUrl: input.centerUrl,
            nodeId: input.nodeId,
            token,
            workspaces,
            ...(stageCapabilities ? { auditSessions: stageCapabilities } : {}),
        },
        path.join(directory, 'managed'),
        resolveCredential,
        onError,
        false,
    );
}
