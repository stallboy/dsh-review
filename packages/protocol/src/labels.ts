/**
 * 全仓共享的中文展示标签字典与格式化辅助函数（按领域独立导出，避免扁平合并冲突）。
 */

import type {
    AuditAutoFixOutcome,
    CommentStatus,
    IssueKind,
    IssueResolution,
    IssueVerification,
    ReviewStatus,
} from './domain.js';
import type { ApprovalStage, ApprovalStageStatus, AuditStage } from './execution.js';
import type { CandidateHealth } from './views.js';

export const REVIEW_STATUS_LABELS: Readonly<Record<ReviewStatus, string>> = {
    open: '开放中',
    human_takeover: '人工接手',
    rejected: '已接受现状',
    closed: '已关闭',
};

export const ISSUE_VERIFICATION_LABELS: Readonly<Record<IssueVerification, string>> = {
    in_progress: '外部修复中',
    awaiting: '待复查验证',
};

export const ISSUE_RESOLUTION_LABELS: Readonly<Record<IssueResolution, string>> = {
    approved: '已批准交付',
    auto_fixed: 'AI 自动修复',
    external_verified: '外部已验证',
};

export const AUDIT_AUTO_FIX_OUTCOME_LABELS: Readonly<Record<AuditAutoFixOutcome, string>> = {
    committed: '已自动修复',
    fallback_conflict: '合并冲突转待审',
    fallback_gate_failed: '门禁失败转待审',
    fallback_guardrail: '护栏限制转待审',
    fallback_triage: '复判转待审',
    fallback_skipped: '已跳过转待审',
};

export const CANDIDATE_HEALTH_LABELS: Readonly<Record<CandidateHealth, string>> = {
    ok: '正常',
    broken: '记录损坏',
};

export const OUTCOME_LABELS: Readonly<Record<string, string>> = {
    COMMITTED: '已提交',
    REPAIR_FAILED: '修复失败，已还原',
    FALLBACK_TO_OPEN: '退回待审核',
    ABORTED: '已中止',
    RECOVERY_REQUIRED: '需要恢复',
    SUCCEEDED: '已完成',
    MANUAL_REQUIRED: '需要人工处理',
    VALIDATION_FAILED: '校验未通过',
};

export const APPROVAL_STAGE_ORDER: readonly ApprovalStage[] = [
    'workspace_check',
    'sync',
    'apply',
    'agent_assist',
    'gate_checks',
    'commit',
    'deliver',
] as const;

export const APPROVAL_STAGE_LABELS: Readonly<Record<ApprovalStage, string>> = {
    workspace_check: '工作区核验',
    sync: '同步基线',
    apply: '应用补丁',
    agent_assist: 'AI 解冲突',
    gate_checks: '执行门禁',
    commit: '原子提交',
    deliver: '交付远端',
};

export const AUDIT_STAGE1_ORDER: readonly AuditStage[] = [
    'audit_prepare',
    'audit_scan',
    'audit_verify',
    'audit_patch',
    'audit_publish',
] as const;

export const AUDIT_STAGE2_ORDER: readonly AuditStage[] = [
    'auto_fix_select',
    'auto_fix_apply',
    'audit_report',
] as const;

export const AUDIT_STAGE_ORDER: readonly AuditStage[] = [
    ...AUDIT_STAGE1_ORDER,
    ...AUDIT_STAGE2_ORDER,
    'deliver',
] as const;

export const AUDIT_STAGE_LABELS: Readonly<Record<AuditStage, string>> = {
    audit_prepare: '准备启动',
    audit_scan: '初审扫描',
    audit_verify: '独立复核',
    audit_patch: '方案与补丁',
    audit_publish: '归档与提交',
    auto_fix_select: '筛选低级疏漏',
    auto_fix_apply: '自动修复与门禁',
    audit_report: '回写审查报告',
    deliver: '交付远端',
};

export const APPROVAL_STAGE_STATUS_LABELS: Readonly<Record<ApprovalStageStatus, string>> = {
    pending: '待执行',
    running: '执行中',
    completed: '已完成',
    skipped: '已跳过',
    failed: '失败',
};

export const COMMENT_STATUS_LABELS: Readonly<Record<CommentStatus, string>> = {
    unresolved: '未处理',
    partial: '部分处理',
    resolved: '已处理',
};

export const ISSUE_KIND_LABELS: Readonly<Record<IssueKind, string>> = {
    repair: '补丁修复',
    confirm: '文字方案',
};

export function reviewStatusLabel(status: string | null | undefined): string {
    if (!status) return CANDIDATE_HEALTH_LABELS.broken;
    return (REVIEW_STATUS_LABELS as Record<string, string>)[status] ?? status;
}

export function verificationLabel(verification: string | null | undefined): string {
    if (!verification) return '';
    return (ISSUE_VERIFICATION_LABELS as Record<string, string>)[verification] ?? verification;
}

export function resolutionLabel(resolution: string | null | undefined): string {
    if (!resolution) return '';
    return (ISSUE_RESOLUTION_LABELS as Record<string, string>)[resolution] ?? resolution;
}

export function healthLabel(health: string): string {
    return (CANDIDATE_HEALTH_LABELS as Record<string, string>)[health] ?? health;
}

export function outcomeLabel(status: string): string {
    return OUTCOME_LABELS[status] ?? status;
}

export function approvalStageLabel(stage: string): string {
    return (APPROVAL_STAGE_LABELS as Record<string, string>)[stage] ?? stage;
}

export function auditStageLabel(stage: string): string {
    return (AUDIT_STAGE_LABELS as Record<string, string>)[stage] ?? stage;
}

export function autoFixOutcomeLabel(outcome: string): string {
    return (AUDIT_AUTO_FIX_OUTCOME_LABELS as Record<string, string>)[outcome] ?? outcome;
}

export function approvalStageStatusLabel(status: string): string {
    return (APPROVAL_STAGE_STATUS_LABELS as Record<string, string>)[status] ?? status;
}

export function commentStatusLabel(status: string): string {
    return (COMMENT_STATUS_LABELS as Record<string, string>)[status] ?? status;
}

export function issueKindLabel(kind: string): string {
    return (ISSUE_KIND_LABELS as Record<string, string>)[kind] ?? kind;
}
