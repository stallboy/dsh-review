/**
 * 前后端、服务端与插件托管内核共享的纯领域工作流判定规则（SPEC §4.1–§4.2 / I10 / I16 / AC-CENTRAL-08）。
 */

import type {
    HumanDecision,
    IssueVerification,
    ReviewComment,
    ReviewFrontmatter,
    ReviewStatus,
    WaivedDecision,
} from './domain.js';
import type { IssueFindingView } from './views.js';

export interface FindingActionPermissions {
    closed: boolean;
    canAcceptAsIs: boolean;
    canDefer: boolean;
    canHumanTakeover: boolean;
    canWithdrawCompletion: boolean;
    canResumeReview: boolean;
    canAddRepairHint: boolean;
    canExternalCompleted: boolean;
}

/**
 * 按 SPEC §4.1–§4.2 / I16 计算问题发现可执行的操作权限，
 * 严格区分 (human_takeover, in_progress) 与 (human_takeover, awaiting)。
 */
export function getFindingActionPermissions(
    finding: Pick<IssueFindingView, 'status' | 'pause' | 'verification'>,
    canAct: boolean,
): FindingActionPermissions {
    const closed = finding.status === 'closed';
    const isOpen = finding.status === 'open';
    const isTakeoverInProgress =
        finding.status === 'human_takeover' && finding.verification === 'in_progress';
    const isTakeoverAwaiting =
        finding.status === 'human_takeover' && finding.verification === 'awaiting';

    const canAcceptAsIs = canAct && (isOpen || isTakeoverInProgress);
    const canDefer = canAct && isOpen && finding.pause === null;
    const canWithdrawCompletion = canAct && isTakeoverAwaiting;
    const canHumanTakeover = canAct && (isOpen || isTakeoverAwaiting);
    const canResumeReview =
        canAct &&
        ((isOpen && finding.pause !== null) ||
            finding.status === 'rejected' ||
            isTakeoverInProgress);
    const canAddRepairHint = canAct && isTakeoverInProgress;
    const canExternalCompleted = canAct && isTakeoverInProgress;

    return {
        closed,
        canAcceptAsIs,
        canDefer,
        canHumanTakeover,
        canWithdrawCompletion,
        canResumeReview,
        canAddRepairHint,
        canExternalCompleted,
    };
}

export function isFindingReasonRequired(
    action: string,
    status: ReviewStatus,
    verification?: IssueVerification | null,
): boolean {
    return (
        [
            'accept_as_is',
            'defer',
            'resume_review',
            'add_repair_hint',
            'external_completed',
        ].includes(action) ||
        (action === 'human_takeover' && status === 'human_takeover' && verification === 'awaiting')
    );
}

/**
 * SPEC §4.1 铁律 #2 / I16：计算批准指定方案时被视为阻塞的未解决评论：
 * - 当前周期的未解决总体评论（file === '' && status !== 'resolved' && revision > max(approvalHistory[].recordRevision, 0)），
 *   避免历史已批准周期前的总体评论在重开后造成幽灵拦截；
 * - 所选方案的未解决行内评论（optionId === selectedOptionId && status !== 'resolved'）。
 */
export function blockingUnresolvedCommentsForOption<
    T extends Pick<ReviewComment, 'id' | 'revision' | 'file' | 'optionId' | 'status'>,
>(
    meta: {
        comments: readonly T[];
        approvalHistory: readonly Pick<
            ReviewFrontmatter['approvalHistory'][number],
            'recordRevision'
        >[];
    },
    optionId: string,
): T[] {
    let maxHistoricRevision = 0;
    for (const historic of meta.approvalHistory) {
        if (historic.recordRevision > maxHistoricRevision) {
            maxHistoricRevision = historic.recordRevision;
        }
    }
    return meta.comments.filter((comment) => {
        if (comment.status === 'resolved') return false;
        if (!comment.file) {
            return comment.revision > maxHistoricRevision;
        }
        return comment.optionId === optionId;
    });
}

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
