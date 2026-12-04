/**
 * 托管节点操作统一门面：
 * 委托 `workspace-registry.ts`、`command-executor.ts`、`command-recovery.ts` 与 `snapshot-reader.ts`，
 * 保持对外类接口与导出符号完全稳定。
 */

import type {
    ManagedCommand,
    ManagedQuery,
    ManagedQueryResult,
    ManagedResult,
    ProjectRecord,
    WorkspaceRegistration,
} from '@dsh-review/protocol';
import type { ReviewApi } from '../host/api/api.js';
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

    constructor(
        private readonly options: {
            dataDir: string;
            journal: ManagedJournal;
            workspaces: ManagedWorkspace[];
            resolveCredential?: (reference: string) => Promise<string | undefined>;
            auditSessions?: ManagedAuditSessions;
        },
    ) {
        this.registry = new WorkspaceRegistry(options);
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

    stop(): Promise<void> {
        return this.registry.stop();
    }
}
