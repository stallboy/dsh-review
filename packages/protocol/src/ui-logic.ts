/**
 * 本地插件与中央 Web 共享的纯 UI 业务判定与文案工具（零 Node 依赖）。
 * 覆盖 4 业务态/子态与结果中文标签、发现流转动作权限、阻塞未解决评论判定、人工判断覆盖校验、行内评论按 (file, line, side) 匹配与跨补丁重定位回退。
 */

import { relocateInlineComments, type UnifiedDiffFile, type UnifiedDiffLine } from './diff.js';
import type {
    CommentAnchor,
    CommentStatus,
    GateCheckResult,
    HumanDecision,
    IssueKind,
    IssueResolution,
    IssueVerification,
    ReviewComment,
    ReviewFrontmatter,
    ReviewStatus,
    WaivedDecision,
} from './domain.js';
import type { ApprovalStage, ApprovalStageStatus } from './execution.js';
import type { CandidateHealth, IssueFindingView } from './views.js';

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
    external_verified: '外部已验证',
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

export function approvalStageStatusLabel(status: string): string {
    return (APPROVAL_STAGE_STATUS_LABELS as Record<string, string>)[status] ?? status;
}

export function commentStatusLabel(status: string): string {
    return (COMMENT_STATUS_LABELS as Record<string, string>)[status] ?? status;
}

export function issueKindLabel(kind: string): string {
    return (ISSUE_KIND_LABELS as Record<string, string>)[kind] ?? kind;
}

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

const GATE_NOISE_LINE_RE =
    /^(?:npm\s+(?:error|err!)\s*$|npm\s+(?:error|err!)\s+(?:To see a list of scripts|A complete log of this run|code\s+|path\s+|errno\s+|location\s+|workspace\s+|\s*npm run\b)|\s*at\s+\S+)/i;

const GATE_HIGH_SIGNAL_LINE_RE =
    /(?:Missing script:|error TS\d+:|AssertionError|TypeError:|ReferenceError:|SyntaxError:|RangeError:|not ok\b|✖|FAIL\b|Error:|npm\s+error\b)/i;

/**
 * 从门禁输出尾部提炼单行核心错误摘要，用于 repair_attempts[].evidence 与前端精简提示，
 * 避免向用户暴露冗长堆栈同时一眼说清失败原因。
 */
export function summarizeGateFailureOutput(
    outputTail: string | undefined,
    maxLength = 140,
): string {
    if (!outputTail) return '';
    const lines = outputTail
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    if (lines.length === 0) return '';
    const meaningful = lines.filter((line) => !GATE_NOISE_LINE_RE.test(line));
    const pool = meaningful.length > 0 ? meaningful : lines;
    const missingScript = pool.find((line) => /Missing script:/i.test(line));
    const picked =
        missingScript ??
        pool.find((line) => GATE_HIGH_SIGNAL_LINE_RE.test(line)) ??
        pool[pool.length - 1] ??
        '';
    if (!picked) return '';
    return picked.length > maxLength ? `${picked.slice(0, Math.max(1, maxLength - 1))}…` : picked;
}

/** 从命令结果 outcome 中安全提取失败的门禁执行项，供前端精简展示。 */
export function extractFailedGateResults(outcome: unknown): GateCheckResult[] {
    if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return [];
    const raw = (outcome as Record<string, unknown>)['gateResults'];
    if (!Array.isArray(raw)) return [];
    const failed: GateCheckResult[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (entry['passed'] === true) continue;
        if (typeof entry['command'] !== 'string' || !entry['command'].trim()) continue;
        failed.push({
            command: entry['command'],
            exitCode: typeof entry['exitCode'] === 'number' ? entry['exitCode'] : null,
            passed: false,
            timedOut: entry['timedOut'] === true,
            durationMs: typeof entry['durationMs'] === 'number' ? entry['durationMs'] : 0,
            ...(typeof entry['outputTail'] === 'string' && entry['outputTail'].trim()
                ? { outputTail: entry['outputTail'] }
                : {}),
        });
    }
    return failed;
}
