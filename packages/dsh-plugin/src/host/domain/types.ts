/**
 * Host 领域与执行引擎类型定义：
 * 公共协议 DTO 与节点执行参数均转引 `@dsh-review/protocol`，本地仅保留 Host 内部事务/错误类型。
 */

import {
    ISSUE_RESOLUTIONS,
    ISSUE_VERIFICATIONS,
    REVIEW_STATUSES,
    type ApprovalInfo,
    type ApprovalMode,
    type ApprovalStage,
    type ApprovalStageEntry,
    type ApprovalStageStatus,
    type AuditAutoFixOutcome,
    type AuditAutoFixSummary,
    type AuditLeasePhase,
    type AuditStage,
    type AuditType,
    type CandidateHealth,
    type CandidateSummary,
    type CommandStage,
    type CommandStageEntry,
    type CommentAnchor,
    type CommentSide,
    type CommentStatus,
    type GateCheckResult,
    type HumanDecision,
    type HumanJudgmentItem,
    type IssueDecision,
    type IssueDecisionAction,
    type IssueEvidence,
    type IssueFindingView,
    type IssueKind,
    type IssueLifecycle,
    type IssueObservation,
    type IssueResolution,
    type IssueSelection,
    type IssueVerification,
    type NodeExecutionSettings,
    type OptionPatchCheck,
    type OptionSummary,
    type PatchEntry,
    type PatchFileStat,
    type PatchStats,
    type PauseInfo,
    type RejectionInfo,
    type RepairApplyMode,
    type RepairAttempt,
    type RepairAttemptResult,
    type RepairAttemptTrigger,
    type RepairOption,
    type ReviewCandidate,
    type ReviewComment,
    type ReviewFrontmatter,
    type ReviewPriority,
    type ReviewSections,
    type ReviewStatus,
    type StageFallbackPolicy,
    type SvnApprovalSource,
    type WaivedDecision,
} from '@dsh-review/protocol';

export type VcsType = 'git' | 'svn';
export type RunnerType = 'dsh' | 'manual' | 'external';

export { ISSUE_RESOLUTIONS, ISSUE_VERIFICATIONS, REVIEW_STATUSES };
export type {
    ApprovalInfo,
    ApprovalMode,
    ApprovalStage,
    ApprovalStageEntry,
    ApprovalStageStatus,
    AuditAutoFixOutcome,
    AuditAutoFixSummary,
    AuditLeasePhase,
    AuditStage,
    AuditType,
    CandidateHealth,
    CandidateSummary,
    CommandStage,
    CommandStageEntry,
    CommentAnchor,
    CommentSide,
    CommentStatus,
    GateCheckResult,
    HumanDecision,
    HumanJudgmentItem,
    IssueDecision,
    IssueDecisionAction,
    IssueEvidence,
    IssueFindingView,
    IssueKind,
    IssueLifecycle,
    IssueObservation,
    IssueResolution,
    IssueSelection,
    IssueVerification,
    NodeExecutionSettings,
    OptionPatchCheck,
    OptionSummary,
    PatchEntry,
    PatchFileStat,
    PatchStats,
    PauseInfo,
    RejectionInfo,
    RepairApplyMode,
    RepairAttempt,
    RepairAttemptResult,
    RepairAttemptTrigger,
    RepairOption,
    ReviewCandidate,
    ReviewComment,
    ReviewFrontmatter,
    ReviewPriority,
    ReviewSections,
    ReviewStatus,
    StageFallbackPolicy,
    SvnApprovalSource,
    WaivedDecision,
};

/** 单工作副本内部执行引擎配置（由托管节点按工作副本绑定元数据 + 节点执行配置拼装）。 */
export interface AppSettings extends NodeExecutionSettings {
    repoRoot: string;
    owner: string;
    vcsType: 'auto' | VcsType;
    baseBranch: string;
}

export interface ReviewFilter {
    owner?: string;
    statuses?: ReviewStatus[];
    resolution?: IssueResolution;
    tag?: string;
    dir?: string;
    text?: string;
    createdAfter?: string;
    createdBefore?: string;
}

export interface ConcurrencyGuard {
    expectedRevision: number;
    expectedOwner: string;
    expectedUpdatedAt: string;
}

export interface InterRevisionDiff {
    resolutionMode: 'same_base_direct' | 'cross_base_3way_clean' | 'cross_base_hunk_fallback';
    unifiedDiff: string;
    fromRevision: number;
    toRevision: number;
    fromBase: string;
    toBase: string;
    notes: string[];
}

export interface ApplyPatchResult {
    ok: boolean;
    conflict: boolean;
    message: string;
}

export interface AuthorStatBucket {
    name: string;
    email: string;
    commits: number;
}

export interface AuthorStats {
    buckets: AuthorStatBucket[];
    historyCommits: number;
    pendingFiles: number;
    diagnostic?: string;
    scope: 'tracked' | 'repo';
}

export interface ApprovalCommitLookup {
    revision: string | null;
    lookup: 'found' | 'ambiguous' | 'unknown';
    diagnostic?: string;
}

export type ApprovalFallbackReason = 'PATCH_CONFLICT' | 'MATERIAL_CHANGE';

export type ApprovalAbortReason =
    | 'CONCURRENCY_MISMATCH'
    | 'STATE_CONFLICT'
    | 'UNRESOLVED_COMMENTS'
    | 'DUPLICATE_CANDIDATE'
    | 'DECISIONS_UNCONFIRMED'
    | 'COMMIT_MESSAGE_MISMATCH'
    | 'INVALID_CANDIDATE'
    | 'DIRTY_WORKSPACE'
    | 'SYNC_FAILED'
    | 'BUSINESS_CONTENT_CHANGED'
    | 'COMMIT_FAILED'
    | 'MAX_RETRIES_EXCEEDED'
    | 'RUNNER_FAILED';

export type ApprovalRecoveryReason =
    | 'COMMIT_OUTCOME_UNKNOWN'
    | 'SYNC_STATE_UNKNOWN'
    | 'RESTORE_INCOMPLETE';

export type ApprovalOutcome =
    | {
          status: 'COMMITTED';
          jobId: string;
          commitRevision: string;
          message: string;
          gateResults?: GateCheckResult[];
      }
    | {
          status: 'REPAIR_FAILED';
          jobId: string;
          reason: 'GATE_CHECK_FAILED';
          commitRevision: string;
          message: string;
          gateResults: GateCheckResult[];
      }
    | {
          status: 'FALLBACK_TO_OPEN';
          jobId: string;
          reason: ApprovalFallbackReason;
          newRevision?: number;
          manualPrompt?: string;
          message: string;
      }
    | {
          status: 'ABORTED';
          jobId: string;
          reason: ApprovalAbortReason;
          duplicateOf?: string;
          detail?: string;
          message: string;
      }
    | {
          status: 'RECOVERY_REQUIRED';
          jobId: string;
          reason: ApprovalRecoveryReason;
          detail: string;
          message: string;
      };

export type AiFixAbortReason =
    | 'REBASE_CONFLICT'
    | 'BASE_UNCHANGED'
    | 'DIRTY_WORKSPACE'
    | 'CONCURRENCY_MISMATCH'
    | 'STATE_CONFLICT'
    | 'INVALID_CANDIDATE'
    | 'SYNC_FAILED'
    | 'COMMIT_FAILED'
    | 'RUNNER_FAILED'
    | 'CANCELLED';

export type AiFixOutcome =
    | {
          status: 'COMMITTED';
          newRevision: number;
          newPatchId?: number;
          optionId?: string;
          commitRevision: string | null;
          message: string;
      }
    | { status: 'MANUAL_REQUIRED'; prompt: string; message: string }
    | { status: 'VALIDATION_FAILED'; errors: string[]; message: string }
    | { status: 'ABORTED'; reason: AiFixAbortReason; detail?: string; message: string }
    | {
          status: 'RECOVERY_REQUIRED';
          reason: 'COMMIT_OUTCOME_UNKNOWN' | 'SYNC_STATE_UNKNOWN' | 'RESTORE_INCOMPLETE';
          detail: string;
          message: string;
      };

export type AuditOutcomeStatus =
    | 'COMMITTED'
    | 'MANUAL_REQUIRED'
    | 'VALIDATION_FAILED'
    | 'ABORTED'
    | 'RECOVERY_REQUIRED';

export type AuditRecoveryReason =
    | 'COMMIT_OUTCOME_UNKNOWN'
    | 'SYNC_STATE_UNKNOWN'
    | 'RESTORE_INCOMPLETE';

export interface AuditCandidateResult {
    id: string;
    findingId?: string;
    title: string;
    owner: string;
    status: string;
    issueKind?: IssueKind;
    patch: string;
    baseRevision: string;
    patchStats: PatchStats;
    gateChecks: number;
    errors: string[];
}

export interface AuditReportInfo {
    path: string;
    text: string;
    issues: string[];
}

export interface ReviewDataFileValidation {
    path: string;
    errors: string[];
}

export interface AuditOutcome {
    manual: boolean;
    status: AuditOutcomeStatus;
    auditId: string;
    prompt?: string;
    created: AuditCandidateResult[];
    issues: string[];
    report: AuditReportInfo | null;
    commitRevision: string | null;
    baseRevision: string;
    targetPath: string;
    warnings: string[];
    dataValidation?: ReviewDataFileValidation[];
    reason?: AuditRecoveryReason;
    detail?: string;
    message: string;
    outputTail?: string;
    autoFix?: boolean;
    autoFixes?: AuditAutoFixSummary[];
}

export interface JobRecord {
    id: string;
    type: 'approve' | 'ai_fix' | 'audit';
    status: 'running' | 'succeeded' | 'failed';
    startedAt: string;
    finishedAt?: string;
    stage?: CommandStage;
    stages?: CommandStageEntry[];
    log: string[];
    logStartOffset?: number;
    result?: unknown;
    error?: string;
}

export { ApiError, type ApiErrorCode } from '../runtime/errors.js';
