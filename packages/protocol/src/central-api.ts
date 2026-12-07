/**
 * 中央服务端（apps/server）与中央前端（apps/web）共享的 HTTP API 响应视图 DTO。
 * 作为单一契约真源，防止服务端匿名投影对象与前端手写接口发生字段漂移。
 */

import type {
    AuditAutoFixSummary,
    PatchEntry,
    RepairOption,
    ReviewCandidate,
    ReviewComment,
} from './domain.js';
import type {
    AuditPlanSettings,
    CommandRecord,
    ProjectRecord,
    TaskDebugLogEntry,
} from './execution.js';
import type {
    CandidateSummary,
    IssueFindingView,
    OptionPatchCheck,
    ProjectSnapshot,
} from './views.js';

export interface Session {
    user: { userId: string; username: string; reviewIdentity: string };
    csrfToken: string;
    localAccess?: true;
}

export interface ReviewUser {
    reviewIdentity: string;
}

export interface ProjectView {
    project: ProjectRecord;
    online: boolean;
    compatible: boolean;
    freshness: 'not_synced' | 'synced' | 'offline' | 'stale';
    writable: boolean;
    workspaceIssue?: string;
    syncError?: string;
    recoveryCommand?: { commandId: string; operation: string };
    lastSyncedAt: string | null;
    vcsSnapshot: string | null;
    supportsAuditAutoFix?: boolean;
    snapshot?: ProjectSnapshot | null;
}

export interface AuditPlanRun {
    scheduledAt: string;
    state: CommandRecord['state'] | 'waiting' | 'skipped';
    reason: string | null;
    commandId: string | null;
}

export interface AuditPlan extends AuditPlanSettings {
    planId: string;
    version: number;
    nextRunAt: string | null;
    lastRun: AuditPlanRun | null;
    autoFixUnsupported?: boolean;
}

export interface ProjectDetail extends ProjectView {
    auditPlans: AuditPlan[];
}

export type QueueItem = CandidateSummary & { projectId: string; projectName: string };

export interface CandidateView {
    selection?: { optionId: string; patchId: number };
    selectedOption?: RepairOption;
    selectedPatch?: PatchEntry;
    selectedPatchBanned?: boolean;
    candidate: ReviewCandidate;
    finding: IssueFindingView;
    patchText: string;
    currentBase: string | null;
    isBaseBehind: boolean;
    comments: ReviewComment[];
    validation: string[];
    patchCheck?: OptionPatchCheck;
    approvalCommitRevision?: string;
    approvalCommitLookup?: 'found' | 'ambiguous' | 'unknown';
}

export interface AuditReportDetail {
    body: string;
    meta: {
        auditId: string;
        scope: string;
        baseRevision: string;
        trigger: string;
        issues: string[];
        autoFix?: boolean;
        autoFixes?: AuditAutoFixSummary[];
    };
}

export interface TaskLogsResponse {
    log: string[];
    logOffset: number;
    totalLogLines: number;
    earliestLogOffset: number;
    logResetRequired: boolean;
}

export interface TaskDebugLogsResponse extends TaskLogsResponse {
    entries?: TaskDebugLogEntry[];
    available: boolean;
    hasMore?: boolean;
    message?: string;
}
