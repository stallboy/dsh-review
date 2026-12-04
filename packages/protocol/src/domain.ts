/**
 * 持久化业务领域模型（落盘于 `.ai-review/YYYY-MM/<slug>/review.md`，SPEC §3.3 / §4.1）。
 * 仅承载纯业务事实、不可变账本与 4 态互斥生命周期；不含工具执行进度或只读投影诊断。
 */

export type ReviewStatus = 'open' | 'human_takeover' | 'rejected' | 'closed';

export const REVIEW_STATUSES: readonly ReviewStatus[] = [
    'open',
    'human_takeover',
    'rejected',
    'closed',
] as const;

export type IssueVerification = 'in_progress' | 'awaiting';

export const ISSUE_VERIFICATIONS: readonly IssueVerification[] = [
    'in_progress',
    'awaiting',
] as const;

export type IssueResolution = 'approved' | 'auto_fixed' | 'external_verified';

export const ISSUE_RESOLUTIONS: readonly IssueResolution[] = [
    'approved',
    'auto_fixed',
    'external_verified',
] as const;

export function isPatchClosedResolution(
    resolution: IssueResolution | null | undefined,
): resolution is 'approved' | 'auto_fixed' {
    return resolution === 'approved' || resolution === 'auto_fixed';
}

export type IssueKind = 'repair' | 'confirm';
export type ReviewPriority = 'P0' | 'P1' | 'P2' | 'P3';

export type CommentStatus = 'unresolved' | 'partial' | 'resolved';
export type CommentSide = 'LEFT' | 'RIGHT';

export type AuditType =
    | 'bugfix'
    | 'delete'
    | 'shrink'
    | 'reuse'
    | 'merge'
    | 'split'
    | 'stdlib'
    | 'native'
    | 'yagni';

export type IssueDecisionAction =
    | 'accept_as_is'
    | 'defer'
    | 'human_takeover'
    | 'add_repair_hint'
    | 'external_completed'
    | 'resume_review';

export type RepairApplyMode = 'program_strict' | 'program_3way' | 'agent_assisted';
export type RepairAttemptResult = 'applied' | 'verification_failed';
export type RepairAttemptTrigger = 'approval' | 'auto_fix';
export type ApprovalMode = 'human' | 'auto';

export const AUDIT_AUTO_FIX_OUTCOMES = [
    'committed',
    'fallback_conflict',
    'fallback_gate_failed',
    'fallback_guardrail',
    'fallback_triage',
    'fallback_skipped',
] as const;

export type AuditAutoFixOutcome = (typeof AUDIT_AUTO_FIX_OUTCOMES)[number];

export interface AuditAutoFixSummary {
    id: string;
    findingId: string;
    optionId: string;
    patchId: number;
    outcome: AuditAutoFixOutcome;
    commitRevision: string | null;
    reason: string;
}

export interface PauseInfo {
    actor: string;
    at: string;
    reason: string;
    reviewAfter?: string;
    reviewWhen?: string;
    extra?: Record<string, unknown>;
}

export interface SvnApprovalSource {
    uuid: string;
    relativeUrl: string;
    extra?: Record<string, unknown>;
}

export interface PatchEntry {
    id: number;
    patch: string;
    optionId: string;
    baseRevision: string;
    author: 'ai' | 'human';
    sha256: string;
    svnApprovalSource?: SvnApprovalSource;
    extra?: Record<string, unknown>;
}

export interface RepairOption {
    id: string;
    title: string;
    tradeoff: string;
    confidence: number;
    currentPatch: number;
    gateChecks: string[];
    extra?: Record<string, unknown>;
}

export interface IssueEvidence {
    path: string;
    line: number;
    excerpt: string;
    reason: string;
    extra?: Record<string, unknown>;
}

export interface IssueObservation {
    auditId: string;
    baseRevision: string;
    at: string;
    verdict: 'confirmed' | 'resolved' | 'unverified';
    reason: string;
    evidence: IssueEvidence[];
    extra?: Record<string, unknown>;
}

export interface IssueDecision {
    action: IssueDecisionAction;
    actor: string;
    at: string;
    reason: string;
    reviewAfter?: string;
    reviewWhen?: string;
    category?: string;
    relatedSymbols?: string[];
    extra?: Record<string, unknown>;
}

export interface RepairAttempt {
    id: number;
    trigger?: RepairAttemptTrigger;
    optionId: string;
    patchId: number;
    baseRevision: string;
    actor: string;
    at: string;
    applyMode: RepairApplyMode;
    result: RepairAttemptResult;
    restored: boolean;
    evidence: string;
    extra?: Record<string, unknown>;
}

export interface CommentAnchor {
    snippet: string;
    before?: string;
    after?: string;
    extra?: Record<string, unknown>;
}

export interface ReviewComment {
    id: string;
    revision: number;
    optionId?: string;
    patchId?: number;
    file: string;
    line: number;
    side?: CommentSide;
    author: string;
    content: string;
    status: CommentStatus;
    createdAt?: string;
    anchor?: CommentAnchor;
    extra?: Record<string, unknown>;
}

export interface HumanDecision {
    id: string;
    question: string;
    note?: string;
    extra?: Record<string, unknown>;
}

export interface WaivedDecision {
    id: string;
    reason: string;
    extra?: Record<string, unknown>;
}

export interface GateCheckResult {
    command: string;
    exitCode: number | null;
    durationMs: number;
    passed?: boolean;
    timedOut?: boolean;
    outputTail?: string;
    extra?: Record<string, unknown>;
}

export interface ApprovalInfo {
    mode?: ApprovalMode;
    approvedBy: string;
    approvedAt: string;
    recordRevision: number;
    optionId: string;
    patchId: number;
    patchSha256: string;
    repairAttemptId: number;
    baseRevision: string;
    gateChecks: string[];
    gateResults: GateCheckResult[];
    confirmedDecisions: string[];
    waivedDecisions: WaivedDecision[];
    auditId?: string;
    confidence?: number;
    minConfidence?: number;
    autoFixReason?: string;
    extra?: Record<string, unknown>;
}

export interface RejectionInfo {
    rejectedBy: string;
    rejectedAt: string;
    reason: string;
    category?: string;
    relatedSymbols?: string[];
    extra?: Record<string, unknown>;
}

export interface ReviewFrontmatter {
    schemaVersion: number;
    findingId: string;
    title: string;
    module: string;
    auditType: AuditType;
    issueKind: IssueKind;
    dependsOn: string | null;
    priority: ReviewPriority;
    baseRevision: string;
    createdAt: string;
    updatedAt: string;
    owner: string;
    tags: string[];
    ticket: string | null;
    status: ReviewStatus;
    pause: PauseInfo | null;
    verification: IssueVerification | null;
    resolution: IssueResolution | null;
    targetFiles: string[];
    recordRevision: number;
    patches: PatchEntry[];
    options: RepairOption[];
    observations: IssueObservation[];
    decisions: IssueDecision[];
    repairAttempts: RepairAttempt[];
    comments: ReviewComment[];
    humanDecisions: HumanDecision[];
    approval: ApprovalInfo | null;
    approvalHistory: ApprovalInfo[];
    rejection: RejectionInfo | null;
    commitMessage: string | null;
    extra?: Record<string, unknown>;
}

/** 判别联合类型：在编译期排除跨态非法组合（SPEC §4.1 / I8）。 */
export type IssueLifecycle =
    | { status: 'open'; pause: PauseInfo | null }
    | { status: 'human_takeover'; verification: IssueVerification }
    | { status: 'rejected'; rejection: RejectionInfo }
    | { status: 'closed'; resolution: 'approved' | 'auto_fixed'; approval: ApprovalInfo }
    | { status: 'closed'; resolution: 'external_verified' };

export function getIssueLifecycle(
    meta: Pick<
        ReviewFrontmatter,
        'status' | 'pause' | 'verification' | 'resolution' | 'approval' | 'rejection'
    >,
): IssueLifecycle {
    switch (meta.status) {
        case 'open':
            return { status: 'open', pause: meta.pause };
        case 'human_takeover':
            return {
                status: 'human_takeover',
                verification: meta.verification ?? 'in_progress',
            };
        case 'rejected':
            if (!meta.rejection) {
                throw new Error('无效生命周期状态：rejected 缺少 rejection 快照');
            }
            return { status: 'rejected', rejection: meta.rejection };
        case 'closed':
            if (isPatchClosedResolution(meta.resolution)) {
                if (!meta.approval) {
                    throw new Error(
                        `无效生命周期状态：closed (${meta.resolution}) 缺少 approval 快照`,
                    );
                }
                return { status: 'closed', resolution: meta.resolution, approval: meta.approval };
            }
            if (meta.resolution === 'external_verified') {
                return { status: 'closed', resolution: 'external_verified' };
            }
            throw new Error('无效生命周期状态：closed 缺少合法 resolution');
    }
}

export interface ReviewSections {
    problem: string;
    rootCause: string;
    solution: string;
    humanJudgment: string;
    evidence: string;
    history: string;
}

export interface HumanJudgmentItem {
    label: string;
    text: string;
}

export interface ReviewCandidate {
    id: string;
    month: string;
    slug: string;
    dirPath: string;
    reviewPath: string;
    meta: ReviewFrontmatter;
    body: string;
    sections: ReviewSections;
    humanJudgment: HumanJudgmentItem[];
    humanJudgmentDeclared: boolean;
    parseError?: string;
}

export interface IssueSelection {
    optionId: string;
    patchId: number;
}
