/**
 * 只读投影与运行期诊断探针模型（队列摘要、发现视图、补丁预检、快照聚合）。
 * 损坏诊断（health: 'broken'）与补丁探测（OptionPatchCheck）严格与业务 status 隔离。
 */

import type {
    AuditType,
    IssueDecisionAction,
    IssueKind,
    IssueResolution,
    IssueVerification,
    PauseInfo,
    RepairAttempt,
    ReviewPriority,
    ReviewStatus,
} from './domain.js';
import type { AuditLeaseSummary, AuditSummary } from './execution.js';

export type CandidateHealth = 'ok' | 'broken';

export interface PatchFileStat {
    path: string;
    additions: number;
    deletions: number;
    binary: boolean;
}

export interface PatchStats {
    files: number;
    additions: number;
    deletions: number;
    entries: PatchFileStat[];
}

export interface OptionPatchCheck {
    optionId: string;
    patchId: number;
    state: 'clean' | 'conflicted' | 'unknown';
    checkedBase: string;
    checkedAt: string;
}

export interface OptionSummary {
    id: string;
    title: string;
    tradeoff: string;
    confidence: number;
    currentPatch: number;
    banned: boolean;
    patchStats: PatchStats;
    patchCheck?: OptionPatchCheck;
}

export interface CandidateSummary {
    id: string;
    findingId: string;
    title: string;
    module: string;
    auditType: AuditType | null;
    issueKind: IssueKind;
    dependsOn: string | null;
    priority: ReviewPriority;
    owner: string;
    /** 工具解析/校验诊断态：'broken' 时 status 必为 null，不污染业务状态枚举。 */
    health: CandidateHealth;
    status: ReviewStatus | null;
    pause: PauseInfo | null;
    verification: IssueVerification | null;
    resolution: IssueResolution | null;
    hasFailedAttempt: boolean;
    allOptionsBanned: boolean;
    tags: string[];
    targetFiles?: string[];
    ticket: string | null;
    /** API 统一暴露的记录版本，等价于 record_revision。 */
    currentRevision: number;
    recordRevision: number;
    createdAt: string;
    updatedAt: string;
    baseRevision: string;
    patchStats: PatchStats;
    unresolvedComments: number;
    humanJudgmentCount: number;
    humanJudgmentDeclared: boolean;
    isBaseBehind: boolean;
    lastFeedback: string;
    options: OptionSummary[];
    patchCheck?: OptionPatchCheck;
    approvalCommitRevision?: string;
    approvalCommitLookup?: 'found' | 'ambiguous' | 'unknown';
    parseError?: string;
    /** 本地视图只供诊断，不参与共享统计与写裁决。 */
    local?: boolean;
    /** 尚未进入共享快照的候选没有可打开的共享详情。 */
    localOnly?: boolean;
    isStale?: boolean;
    duplicateOf?: string;
}

export interface IssueFindingView {
    id: string;
    findingId: string;
    recordRevision: number;
    owner: string;
    updatedAt: string;
    title: string;
    summary: string;
    module: string;
    auditType: AuditType;
    priority: ReviewPriority;
    status: ReviewStatus;
    pause: PauseInfo | null;
    verification: IssueVerification | null;
    resolution: IssueResolution | null;
    hasFailedAttempt: boolean;
    allOptionsBanned: boolean;
    issueKind: IssueKind;
    dependsOn: string | null;
    baseRevision: string;
    targetFiles: string[];
    repairPlan: string;
    options: Array<{
        optionId: string;
        title: string;
        tradeoff: string;
        confidence: number;
        patchId: number;
        banned: boolean;
        gateChecks: string[];
    }>;
    decision?: {
        action: IssueDecisionAction;
        actor: string;
        at: string;
        reason: string;
        reviewAfter?: string;
        reviewWhen?: string;
        category?: string;
    };
    repairHints: string[];
    repairAttempts: RepairAttempt[];
}

export interface ProjectSnapshot {
    projectId: string;
    bindingGeneration: number;
    projectConfigRevision: number;
    vcsSnapshot: string;
    snapshotSequence: number;
    collectedAt: string;
    currentBase: string | null;
    counts: Record<string, number>;
    queue: CandidateSummary[];
    audits: AuditSummary[];
    findings: IssueFindingView[];
    errors: string[];
    auditLease?: AuditLeaseSummary;
    artifacts?: { hash: string; size: number }[];
}
