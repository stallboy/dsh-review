/**
 * 本地插件与中央 Web 共享的纯 UI 业务判定与文案工具（零 Node 依赖）。
 * 覆盖 8 状态与结果中文标签、发现流转动作权限、人工判断覆盖校验、行内评论按 (file, line, side) 匹配与跨补丁重定位回退。
 */

import { relocateInlineComments, type UnifiedDiffFile, type UnifiedDiffLine } from './diff.js';
import type {
    ApprovalStage,
    ApprovalStageStatus,
    CommentAnchor,
    CommentStatus,
    HumanDecision,
    IssueFindingView,
    IssueKind,
    ReviewComment,
    ReviewStatus,
    WaivedDecision,
} from './review.js';

export const REVIEW_STATUS_LABELS: Readonly<Record<ReviewStatus | 'broken', string>> = {
    pending: '待审核',
    changes_requested: '待修订',
    repair_failed: '修复失败',
    human_takeover: '人工接手',
    awaiting_verification: '待复查验证',
    approved: '已批准',
    rejected: '已接受现状',
    resolved: '已解决',
    broken: '记录损坏',
};

export const OUTCOME_LABELS: Readonly<Record<string, string>> = {
    COMMITTED: '已提交',
    REPAIR_FAILED: '修复失败，已还原',
    FALLBACK_TO_PENDING: '退回待审核',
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
    deferred: '前置依赖延期',
};

export function reviewStatusLabel(status: string): string {
    return (REVIEW_STATUS_LABELS as Record<string, string>)[status] ?? status;
}

export function outcomeLabel(status: string): string {
    return OUTCOME_LABELS[status] ?? status;
}

export function approvalStageLabel(stage: string): string {
    return (APPROVAL_STAGE_LABELS as Record<string, string>)[stage] ?? stage;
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

/**
 * 问题发现卡片上各人工处置按钮的可用性判定结果，由 `getFindingActionPermissions` 计算并供 Web `FindingCard` 消费。
 */
export interface FindingActionPermissions {
    closed: boolean;
    canResumeFromRepairFailed: boolean;
    canAcceptAsIs: boolean;
    canDefer: boolean;
    canHumanTakeover: boolean;
    canResumeReview: boolean;
    canAddRepairHint: boolean;
    canExternalCompleted: boolean;
}

/** 按 AC-STATE-01 / I16 状态流转约束计算问题发现卡片可执行的操作权限。 */
export function getFindingActionPermissions(
    finding: Pick<IssueFindingView, 'issueStatus' | 'deferred' | 'options'>,
    canAct: boolean,
): FindingActionPermissions {
    const closed = finding.issueStatus === 'approved' || finding.issueStatus === 'resolved';
    const canResumeFromRepairFailed = finding.options.some((option) => !option.banned);
    const canAcceptAsIs =
        canAct &&
        !closed &&
        ['pending', 'changes_requested', 'repair_failed', 'human_takeover'].includes(
            finding.issueStatus,
        );
    const canDefer =
        canAct &&
        !closed &&
        ['pending', 'changes_requested', 'repair_failed'].includes(finding.issueStatus) &&
        !finding.deferred;
    const canHumanTakeover =
        canAct &&
        !closed &&
        ['pending', 'changes_requested', 'repair_failed', 'awaiting_verification'].includes(
            finding.issueStatus,
        );
    const canResumeReview =
        canAct &&
        !closed &&
        (finding.deferred ||
            finding.issueStatus === 'rejected' ||
            finding.issueStatus === 'human_takeover' ||
            (finding.issueStatus === 'repair_failed' && canResumeFromRepairFailed));
    const canAddRepairHint = canAct && finding.issueStatus === 'human_takeover';
    const canExternalCompleted = canAct && finding.issueStatus === 'human_takeover';
    return {
        closed,
        canResumeFromRepairFailed,
        canAcceptAsIs,
        canDefer,
        canHumanTakeover,
        canResumeReview,
        canAddRepairHint,
        canExternalCompleted,
    };
}

export function isFindingReasonRequired(action: string, issueStatus: ReviewStatus): boolean {
    return (
        [
            'accept_as_is',
            'defer',
            'resume_review',
            'add_repair_hint',
            'external_completed',
        ].includes(action) ||
        (action === 'human_takeover' && issueStatus === 'awaiting_verification')
    );
}

/**
 * 审批面板中 `human_decisions` 的覆盖校验汇总，由 `evaluateHumanDecisions` 计算并决定能否提交批准。
 */
export interface HumanDecisionCoverage {
    total: number;
    confirmedCount: number;
    waivedCount: number;
    coveredCount: number;
    uncoveredCount: number;
    allCovered: boolean;
    confirmedDecisions: string[];
    waivedDecisions: WaivedDecision[];
}

/** 校验 human_decisions 是否被「已确认」或非空「放弃理由」精确全覆盖。 */
export function evaluateHumanDecisions(
    decisions: readonly Pick<HumanDecision, 'id'>[],
    confirmedIds: readonly string[],
    waivedReasons: Readonly<Record<string, string>>,
): HumanDecisionCoverage {
    const confirmedSet = new Set(confirmedIds);
    const confirmedDecisions: string[] = [];
    const waivedDecisions: WaivedDecision[] = [];
    for (const item of decisions) {
        if (confirmedSet.has(item.id)) {
            confirmedDecisions.push(item.id);
            continue;
        }
        const reason = (waivedReasons[item.id] ?? '').trim();
        if (reason.length > 0) {
            waivedDecisions.push({ id: item.id, reason });
        }
    }
    const total = decisions.length;
    const coveredCount = confirmedDecisions.length + waivedDecisions.length;
    return {
        total,
        confirmedCount: confirmedDecisions.length,
        waivedCount: waivedDecisions.length,
        coveredCount,
        uncoveredCount: Math.max(0, total - coveredCount),
        allCovered: coveredCount === total,
        confirmedDecisions,
        waivedDecisions,
    };
}

/**
 * 单文件行内评论按差异位置分区后的结果，由 `partitionFileInlineComments` 生成并供 Web `Diff` 组件渲染评论气泡与回退区。
 */
export interface InlineCommentPartition<T> {
    byKey: Map<string, T[]>;
    relocatedIds: Set<string>;
    unmatched: T[];
}

/**
 * 将文件的行内评论按 (side, line) 精确匹配与跨补丁锚点重定位分区：
 * - 支持 context 行同时承载 LEFT 与 RIGHT 两侧评论；
 * - 未匹配且无法重定位的评论归入 unmatched，供 UI 展示回退提示而非静默丢失。
 */
export function partitionFileInlineComments<
    T extends Pick<ReviewComment, 'id' | 'file' | 'line' | 'side' | 'optionId' | 'anchor'>,
>(file: UnifiedDiffFile, comments: readonly T[], optionId?: string): InlineCommentPartition<T> {
    const byKey = new Map<string, T[]>();
    const relocatedIds = new Set<string>();
    const unmatched: T[] = [];

    const fileComments = comments.filter(
        (comment) =>
            comment.file === file.path &&
            comment.line > 0 &&
            (!optionId || !comment.optionId || comment.optionId === optionId),
    );
    if (fileComments.length === 0) return { byKey, relocatedIds, unmatched };

    const validKeys = new Set<string>();
    for (const line of file.lines) {
        if (line.kind === 'meta') continue;
        if (line.oldNo !== null) validKeys.add(`LEFT:${String(line.oldNo)}`);
        if (line.newNo !== null) validKeys.add(`RIGHT:${String(line.newNo)}`);
    }

    const relocated = relocateInlineComments(file, fileComments, optionId);
    const pushTo = (key: string, comment: T): void => {
        const list = byKey.get(key);
        if (list) list.push(comment);
        else byKey.set(key, [comment]);
    };

    for (const comment of fileComments) {
        const side = comment.side ?? 'RIGHT';
        const exactKey = `${side}:${String(comment.line)}`;
        if (validKeys.has(exactKey)) {
            pushTo(exactKey, comment);
            continue;
        }
        const target = relocated.get(comment.id);
        if (target) {
            const targetKey = `${target.side}:${String(target.line)}`;
            if (validKeys.has(targetKey)) {
                relocatedIds.add(comment.id);
                pushTo(targetKey, comment);
                continue;
            }
        }
        unmatched.push(comment);
    }

    return { byKey, relocatedIds, unmatched };
}

/** 读取单行（含 context 行的 LEFT/RIGHT 两侧）匹配到的行内评论并按 id 去重。 */
export function commentsForDiffLine<T extends Pick<ReviewComment, 'id'>>(
    partition: InlineCommentPartition<T>,
    oldNo: number | null | undefined,
    newNo: number | null | undefined,
): T[] {
    const left =
        oldNo !== null && oldNo !== undefined
            ? (partition.byKey.get(`LEFT:${String(oldNo)}`) ?? [])
            : [];
    const right =
        newNo !== null && newNo !== undefined
            ? (partition.byKey.get(`RIGHT:${String(newNo)}`) ?? [])
            : [];
    if (left.length === 0) return right;
    if (right.length === 0) return left;
    const seen = new Set<string>();
    const merged: T[] = [];
    for (const item of [...left, ...right]) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        merged.push(item);
    }
    return merged;
}

/**
 * 为差异中的选中行生成锚点（snippet 及同侧前/后邻行 before/after）。
 * 仅在当前 hunk 内的同侧（LEFT: context/del，RIGHT: context/add）取邻行，避免跨侧错绑删除行与新增行。
 */
export function buildLineCommentAnchor(
    lines: readonly Pick<UnifiedDiffLine, 'kind' | 'oldNo' | 'newNo' | 'text'>[],
    index: number,
    side: 'LEFT' | 'RIGHT',
): CommentAnchor | undefined {
    const target = lines[index];
    if (!target || target.kind === 'meta' || target.text.trim().length === 0) return undefined;
    const onSide = (line: Pick<UnifiedDiffLine, 'kind' | 'oldNo' | 'newNo'>): boolean =>
        line.kind !== 'meta' && (side === 'LEFT' ? line.oldNo !== null : line.newNo !== null);
    let before: string | undefined;
    for (let i = index - 1; i >= 0; i -= 1) {
        const candidate = lines[i]!;
        if (candidate.kind === 'meta') break;
        if (onSide(candidate)) {
            before = candidate.text;
            break;
        }
    }
    let after: string | undefined;
    for (let i = index + 1; i < lines.length; i += 1) {
        const candidate = lines[i]!;
        if (candidate.kind === 'meta') break;
        if (onSide(candidate)) {
            after = candidate.text;
            break;
        }
    }
    return {
        snippet: target.text,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
    };
}

/** 找出归属文件已从当前补丁中完全移除的行内评论，避免跨补丁修订后静默消失。 */
export function removedFileInlineComments<
    T extends Pick<ReviewComment, 'file' | 'line' | 'optionId'>,
>(files: readonly Pick<UnifiedDiffFile, 'path'>[], comments: readonly T[], optionId?: string): T[] {
    const present = new Set(files.map((file) => file.path));
    return comments.filter(
        (comment) =>
            Boolean(comment.file) &&
            comment.line > 0 &&
            (!optionId || !comment.optionId || comment.optionId === optionId) &&
            !present.has(comment.file),
    );
}

/**
 * 判定一条 recovery_required 指令是否允许由 recovery-clear 收束（AC-CENTRAL-08）：
 * 仅当存在明确执行结果且无未完成/未证实的远端交付提交（无 pending/conflict，且无未交付的 commitRevision / COMMITTED）时放行；
 * 崩溃断连（result 缺失）或已本地提交待核验推送的记录必须走 /commands/:id/recover。
 */
export function canClearRecoveryResult(
    result:
        | {
              outcome: { status: string; commitRevision?: unknown };
              delivery: { state: string; commitRevision?: unknown };
          }
        | null
        | undefined,
): boolean {
    if (!result) return false;
    const deliveryState = result.delivery.state;
    if (deliveryState === 'pending' || deliveryState === 'conflict') return false;
    const deliverySettled = deliveryState === 'delivered' || deliveryState === 'not_required';
    if (result.outcome.status === 'COMMITTED' && !deliverySettled) return false;
    const hasCommit =
        (typeof result.delivery.commitRevision === 'string' &&
            result.delivery.commitRevision.length > 0) ||
        (typeof result.outcome.commitRevision === 'string' &&
            result.outcome.commitRevision.length > 0);
    if (hasCommit && !deliverySettled) return false;
    return true;
}
