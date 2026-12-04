/**
 * 连接状态视图投影与静态托管配置解析：
 * 从 `controller.ts` 抽离只读状态装配与 `managed-node.json` 静态视图解析。
 */

import path from 'node:path';
import type { NodeExecutionSettings } from '../host/domain/types.js';
import {
    normalizeNodeExecutionSettings,
    normalizePartialNodeExecutionSettings,
} from '../host/runtime/settings.js';
import type { ManagedHandle } from '../managed/managed-config.js';
import {
    normalizeCenterUrl,
    readJson,
    type Candidate,
    type ConnectionConfig,
    type ConnectionSecrets,
} from './config.js';
import type { LocalCentralRuntime, RuntimeProgress } from './local-runtime.js';
import type { ConnectionIssue, NodeStatus } from './ownership.js';

export interface StaticManagedConnection {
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
}

export async function loadStaticManagedConnection(
    directory: string,
    onInvalidAddress: () => void,
): Promise<StaticManagedConnection | null> {
    const saved = await readJson<{
        centerUrl?: unknown;
        nodeId?: unknown;
        settings?: unknown;
        workspaces?: unknown;
    }>(path.join(directory, 'managed-node.json'));
    try {
        if (!saved || typeof saved.nodeId !== 'string') return null;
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
                    ? { settings: normalizePartialNodeExecutionSettings(item.settings) }
                    : {}),
            }));
        return {
            centerUrl: normalizeCenterUrl(saved.centerUrl),
            nodeId: saved.nodeId,
            ...(saved.settings && typeof saved.settings === 'object'
                ? { settings: normalizePartialNodeExecutionSettings(saved.settings) }
                : {}),
            workspaces,
        };
    } catch {
        onInvalidAddress();
        return null;
    }
}

export function buildConnectionStatusView(params: {
    controlToken: string;
    configured: boolean;
    staticManaged: boolean;
    staticManagedConnection: StaticManagedConnection | null;
    staticNode: ManagedHandle | null;
    staticManagedError: string;
    config: ConnectionConfig | null;
    secrets: ConnectionSecrets;
    node: ManagedHandle | null;
    phase: 'stopped' | 'starting' | 'ready' | 'error';
    error: string;
    issue?: ConnectionIssue;
    generation: number;
    serverReachable?: boolean;
    nodeOnline: boolean;
    remoteStatus: NodeStatus | null;
    candidates: Candidate[];
    logs: readonly string[];
    localAvailable: boolean;
    localRuntimeDownload?: Awaited<ReturnType<LocalCentralRuntime['offer']>>;
    runtimeProgress?: RuntimeProgress;
    runtimeUpdate?: Awaited<ReturnType<LocalCentralRuntime['newerVersion']>>;
}): Record<string, unknown> {
    const {
        controlToken,
        configured,
        staticManaged,
        staticManagedConnection,
        staticNode,
        staticManagedError,
        config,
        secrets,
        node,
        phase,
        error,
        issue,
        generation,
        serverReachable,
        nodeOnline,
        remoteStatus,
        candidates,
        logs,
        localAvailable,
        localRuntimeDownload,
        runtimeProgress,
        runtimeUpdate,
    } = params;

    const profile = config?.profiles[config.centralId];
    const projects = structuredClone(profile?.workspaces ?? []);
    if (nodeOnline && remoteStatus && Array.isArray(remoteStatus.projects)) {
        for (const workspace of projects) {
            const project = remoteStatus.projects.find(
                (value) => value.workspaceId === workspace.workspaceId,
            );
            if (project) {
                workspace.enabled = project.enabled;
                workspace.label = project.name;
            }
        }
    }

    const localCentralId =
        secrets.localCentralId ?? (config?.mode === 'local' ? config.centralId : undefined);
    const localReviewIdentity =
        secrets.localReviewIdentity ??
        (config?.mode === 'local' && config.centralId ? config.reviewIdentity : undefined);
    const savedConnections = Object.entries(config?.profiles ?? {}).flatMap(
        ([centralId, savedProfile]) => {
            const centerUrl =
                config?.mode === 'external' && config.centralId === centralId
                    ? config.centerUrl
                    : savedProfile.centerUrl;
            return centralId !== localCentralId && centerUrl
                ? [
                      {
                          centralId,
                          centerUrl,
                          label: savedProfile.label,
                          nodeId: savedProfile.nodeId,
                      },
                  ]
                : [];
        },
    );

    const executionSettings = normalizeNodeExecutionSettings(
        config?.executionSettings ?? staticManagedConnection?.settings,
    );
    const staticProjects =
        staticManaged && staticManagedConnection
            ? staticManagedConnection.workspaces.map((ws) => {
                  const workspaceIssue = staticNode?.workspaceIssue(ws.workspaceId);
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
        staticManaged && !config
            ? staticNode
                ? 'ready'
                : staticManagedError
                  ? 'error'
                  : 'stopped'
            : phase;
    const effectiveNodeOnline = staticManaged && !config ? Boolean(staticNode) : nodeOnline;
    const effectiveReachable =
        staticManaged && !config
            ? staticNode
                ? true
                : staticManagedError
                  ? false
                  : undefined
            : serverReachable;
    const effectiveError = staticManaged && !config ? staticManagedError || error : error;

    return {
        controlToken,
        configured,
        staticManaged,
        enabled: config?.enabled ?? Boolean(staticManaged && staticNode),
        mode: config?.mode ?? (staticManaged ? 'external' : 'local'),
        centerUrl: config?.centerUrl ?? staticManagedConnection?.centerUrl ?? '',
        centralId: config?.centralId ?? '',
        nodeId: profile?.nodeId ?? staticManagedConnection?.nodeId ?? '',
        reviewIdentity: config?.reviewIdentity ?? '',
        executionSettings,
        phase: effectivePhase,
        serverReachable: effectiveReachable,
        nodeOnline: effectiveNodeOnline,
        error: effectiveError,
        issue,
        generation,
        candidates,
        projects:
            staticManaged && !config
                ? staticProjects
                : projects.map((workspace) => {
                      const workspaceIssue = node?.workspaceIssue(workspace.workspaceId);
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
        logs: [...logs],
        hasCredentials: Boolean(config && secrets.nodes[config.centralId]),
        localAvailable,
        localRuntimeDownload,
        runtimeProgress,
        localReviewIdentity,
        savedConnections,
        localRuntimeUpdate:
            config?.mode === 'local' && phase === 'ready' ? runtimeUpdate : undefined,
    };
}
