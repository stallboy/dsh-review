/**
 * 托管节点操作统一门面：
 * 委托 `workspace-registry.ts`、`command-executor.ts`、`command-recovery.ts` 与 `snapshot-reader.ts`，
 * 保持对外类接口与导出符号完全稳定。
 */

import type {
    ManagedCommand,
    ManagedDebugLogQuery,
    ManagedDebugLogQueryResult,
    ManagedQuery,
    ManagedQueryResult,
    ManagedResult,
    ProjectRecord,
    WorkspaceRegistration,
} from '@dsh-review/protocol';
import type { ReviewApi } from '../host/api/api.js';
import { TaskDebugLogStore } from '../host/runtime/task-debug-log.js';
import { executeManagedCommand } from './command-executor.js';
import { recoverManagedCommand } from './command-recovery.js';
import type { ManagedJournal } from './managed-journal.js';
import {
    collectManagedSnapshot,
    readManagedQuery,
    type ManagedSnapshotData,
} from './snapshot-reader.js';
import type {
    ManagedAuditSessions,
    ManagedWorkspace,
    ProgressEmitter,
    RecoveryExecutionOptions,
} from './types.js';
import { readGitBranchFast, WorkspaceRegistry } from './workspace-registry.js';

export { readGitBranchFast, type ManagedWorkspace, type RecoveryExecutionOptions };

export class ManagedOperations {
    private readonly registry: WorkspaceRegistry;
    private readonly debugLogStore: TaskDebugLogStore;

    constructor(
        private readonly options: {
            dataDir: string;
            journal: ManagedJournal;
            workspaces: ManagedWorkspace[];
            resolveCredential?: (reference: string) => Promise<string | undefined>;
            auditSessions?: ManagedAuditSessions;
        },
    ) {
        this.debugLogStore = new TaskDebugLogStore(options.dataDir);
        this.registry = new WorkspaceRegistry({
            ...options,
            debugLogStore: this.debugLogStore,
        });
    }

    auditStageApi(sessionId: string): ReviewApi | undefined {
        return this.registry.auditStageApi(sessionId);
    }

    init(projects: ProjectRecord[] = []): Promise<void> {
        return this.registry.init(projects);
    }

    workspaceIssue(workspaceId: string): string | undefined {
        return this.registry.workspaceIssue(workspaceId);
    }

    workspaceIssues(): { workspaceId: string; message: string }[] {
        return this.registry.workspaceIssues();
    }

    refreshWorkspaceIssues(projects: ProjectRecord[]): Promise<void> {
        return this.registry.refreshWorkspaceIssues(projects);
    }

    registrations(): WorkspaceRegistration[] {
        return this.registry.registrations();
    }

    execute(
        command: ManagedCommand,
        signal: AbortSignal,
        emit: ProgressEmitter,
        project: ProjectRecord,
        reportStopping?: (line: string) => Promise<void>,
        nodeShutdown?: AbortSignal,
    ): Promise<ManagedResult> {
        return executeManagedCommand({
            registry: this.registry,
            journal: this.options.journal,
            debugLogStore: this.debugLogStore,
            ...(this.options.auditSessions ? { auditSessions: this.options.auditSessions } : {}),
            command,
            signal,
            emit,
            project,
            ...(reportStopping ? { reportStopping } : {}),
            ...(nodeShutdown ? { nodeShutdown } : {}),
        });
    }

    recover(
        command: ManagedCommand,
        previous: ManagedResult | undefined,
        project: ProjectRecord,
        options?: RecoveryExecutionOptions,
    ): Promise<ManagedResult> {
        return recoverManagedCommand({
            registry: this.registry,
            journal: this.options.journal,
            command,
            previous,
            project,
            ...(options ? { options } : {}),
        });
    }

    snapshot(project: ProjectRecord, signal?: AbortSignal): Promise<ManagedSnapshotData> {
        return collectManagedSnapshot(this.registry, project, signal);
    }

    read(
        query: ManagedQuery,
        project: ProjectRecord,
        signal?: AbortSignal,
    ): Promise<ManagedQueryResult> {
        return readManagedQuery(this.registry, query, project, signal);
    }

    /** 按需回源读取指定任务的本地调试日志（只读无锁，不依赖 VCS 或快照）。 */
    readDebugLogs(query: ManagedDebugLogQuery): ManagedDebugLogQueryResult {
        const data = this.debugLogStore.read(query.commandId, query.since);
        return {
            queryId: query.queryId,
            status: 'ready',
            data,
        };
    }

    stop(): Promise<void> {
        return this.registry.stop();
    }
}
