/**
 * 问题生命周期领域逻辑：4 业务主状态与互斥子状态转移、补丁永久封禁、退役方案单一真源、人工处置与视图投影。
 */

import { createHash } from 'node:crypto';
import { parseUtcDate } from '../store/frontmatter-parse.js';
import {
    ApiError,
    type ApprovalInfo,
    type IssueDecision,
    type IssueFindingView,
    type IssueSelection,
    type PatchEntry,
    type PauseInfo,
    type RepairOption,
    type ReviewCandidate,
    type ReviewFrontmatter,
    type ReviewStatus,
} from './types.js';

export type IssueDecisionRequest =
    | { action: 'accept_as_is'; reason: string; category?: string }
    | { action: 'defer'; reason: string; reviewAfter?: string; reviewWhen?: string }
    | { action: 'human_takeover'; reason?: string }
    | { action: 'add_repair_hint'; hint: string }
    | { action: 'external_completed'; reason: string }
    | { action: 'resume_review'; reason: string };

export const COMMENTABLE_STATUSES: ReadonlySet<ReviewStatus> = new Set(['open']);

export function sha256Hex(content: Buffer | Uint8Array | string): string {
    return createHash('sha256').update(content).digest('hex');
}

export function formatPatchFilename(patchId: number): string {
    return `${String(patchId).padStart(3, '0')}.patch`;
}

/** AC-LOCK-01 / I13：所有共享写入（含审查发布）严格递增 updated_at，毫秒级防时钟回拨并规范化 UTC Z。 */
export function nextUpdatedAt(previous: string, now: Date = new Date()): string {
    const prevMs = Date.parse(previous);
    const nowMs = now.getTime();
    const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
    return new Date(nextMs).toISOString();
}

function patchKey(optionId: string, patchId: number): string {
    return `${optionId}#${String(patchId)}`;
}

/** I16：凡在 repair_attempts[] 中记录过 verification_failed 的 (option_id, patch_id) 永久禁止直接批准。 */
export function bannedOptionPatches(meta: ReviewFrontmatter): Set<string> {
    const banned = new Set<string>();
    for (const attempt of meta.repairAttempts) {
        if (attempt.result === 'verification_failed') {
            banned.add(patchKey(attempt.optionId, attempt.patchId));
        }
    }
    return banned;
}

export function isPatchBanned(meta: ReviewFrontmatter, optionId: string, patchId: number): boolean {
    return bannedOptionPatches(meta).has(patchKey(optionId, patchId));
}

export function hasFailedAttempt(meta: ReviewFrontmatter): boolean {
    return meta.repairAttempts.some((attempt) => attempt.result === 'verification_failed');
}

export function hasUnbannedOption(meta: ReviewFrontmatter): boolean {
    if (meta.options.length === 0) return false;
    const banned = bannedOptionPatches(meta);
    return meta.options.some((option) => !banned.has(patchKey(option.id, option.currentPatch)));
}

export function allOptionsBanned(meta: ReviewFrontmatter): boolean {
    return meta.options.length > 0 && !hasUnbannedOption(meta);
}

export interface ComputeRetiredOptions {
    /** 仅收集历史批准周期（`approval_history[]` 及其之前补丁/尝试/评论）退役的 option_id（用于静态不变量校验）。 */
    historicCycleOnly?: boolean;
    /** 正在重开已关闭问题时，额外将当前周期的 `options[]` 与 `patches[]` 也视为退役。 */
    reopeningClosed?: boolean;
    /** 若有即将追加进 `approval_history[]` 的批准快照，一并纳入。 */
    extraApprovalHistory?: readonly ApprovalInfo[];
}

/**
 * I6 单一真源：统一计算已退役不得复用的 `option_id` 集合，供不变量校验、历史守卫与跨轮发布共同使用。
 */
export function computeRetiredOptionIds(
    meta: ReviewFrontmatter,
    opts: ComputeRetiredOptions = {},
): Set<string> {
    const retired = new Set<string>();
    const history = opts.extraApprovalHistory
        ? [...meta.approvalHistory, ...opts.extraApprovalHistory]
        : meta.approvalHistory;

    if (opts.historicCycleOnly) {
        for (const h of history) retired.add(h.optionId);
        if (history.length > 0) {
            const maxHistoricPatchId = history.reduce((max, h) => Math.max(max, h.patchId), 0);
            const maxHistoricAttemptId = history.reduce(
                (max, h) => Math.max(max, h.repairAttemptId),
                0,
            );
            const maxHistoricRevision = history.reduce(
                (max, h) => Math.max(max, h.recordRevision),
                0,
            );
            const historicBaseRevisions = new Set(history.map((h) => h.baseRevision));
            for (const patch of meta.patches) {
                if (
                    patch.id <= maxHistoricPatchId ||
                    (historicBaseRevisions.has(patch.baseRevision) &&
                        patch.baseRevision !== meta.baseRevision)
                ) {
                    retired.add(patch.optionId);
                }
            }
            for (const attempt of meta.repairAttempts) {
                if (attempt.id <= maxHistoricAttemptId) retired.add(attempt.optionId);
            }
            for (const comment of meta.comments) {
                if (comment.optionId && comment.revision <= maxHistoricRevision) {
                    retired.add(comment.optionId);
                }
            }
        }
        return retired;
    }

    const active = opts.reopeningClosed
        ? new Set<string>()
        : new Set(meta.options.map((o) => o.id));
    for (const patch of meta.patches) {
        if (!active.has(patch.optionId)) retired.add(patch.optionId);
    }
    for (const historic of history) {
        if (!active.has(historic.optionId)) retired.add(historic.optionId);
    }
    if (opts.reopeningClosed) {
        for (const opt of meta.options) retired.add(opt.id);
    }
    return retired;
}

/** 兼容命名：默认计算所有已不在当前 `options[]` 中的历史退役 option_id。 */
export function retiredOptionIds(meta: ReviewFrontmatter): Set<string> {
    return computeRetiredOptionIds(meta);
}

/** AC-STATE-01：判断问题当前是否处于人工 defer 暂停态（直接读取顶层 pause，绝不随系统时钟静默解除）。 */
export function isPaused(meta: Pick<ReviewFrontmatter, 'status' | 'pause'>): boolean {
    return meta.status === 'open' && meta.pause !== null;
}

export function resolveOptionSelection(
    meta: ReviewFrontmatter,
    requested?: { optionId?: string; patchId?: number },
): { option: RepairOption; patch: PatchEntry; selection: IssueSelection } | null {
    if (meta.options.length === 0) {
        if (requested?.optionId || requested?.patchId !== undefined) {
            throw new ApiError(409, 'conflict', '纯文字问题没有可应用的修复方案与补丁');
        }
        return null;
    }
    const option = requested?.optionId
        ? meta.options.find((item) => item.id === requested.optionId)
        : meta.options[0];
    if (!option) {
        throw new ApiError(409, 'conflict', `所选方案不存在或已失效：${requested?.optionId ?? ''}`);
    }
    const targetPatchId = requested?.patchId ?? option.currentPatch;
    if (requested?.patchId !== undefined && requested.patchId !== option.currentPatch) {
        throw new ApiError(
            409,
            'conflict',
            `方案 ${option.id} 的当前补丁已更新为 #${String(option.currentPatch)}（请求为 #${String(requested.patchId)}），请刷新后再操作`,
        );
    }
    const patch = meta.patches.find(
        (item) => item.id === targetPatchId && item.optionId === option.id,
    );
    if (!patch) {
        throw new ApiError(
            409,
            'conflict',
            `方案 ${option.id} 指向的补丁 #${String(targetPatchId)} 不存在或归属不符`,
        );
    }
    return { option, patch, selection: { optionId: option.id, patchId: patch.id } };
}

export function requireExplicitSelection(
    meta: ReviewFrontmatter,
    requested?: { optionId?: string; patchId?: number },
): { option: RepairOption; patch: PatchEntry; selection: IssueSelection } {
    if (
        !requested?.optionId ||
        typeof requested.patchId !== 'number' ||
        !Number.isInteger(requested.patchId) ||
        requested.patchId <= 0
    ) {
        throw new ApiError(400, 'bad_request', '必须显式指定有效的 optionId 与 patchId');
    }
    const resolved = resolveOptionSelection(meta, requested);
    if (!resolved) {
        throw new ApiError(409, 'conflict', '纯文字问题不支持基于补丁的操作');
    }
    return resolved;
}

export function parseDecisionRequest(body: Record<string, unknown>): IssueDecisionRequest {
    const action = body['action'];
    const nonEmpty = (value: unknown, field: string): string => {
        if (typeof value !== 'string' || !value.trim()) {
            throw new ApiError(422, 'bad_request', `${field} 必须是非空字符串`);
        }
        return value.trim();
    };
    switch (action) {
        case 'accept_as_is': {
            const reason = nonEmpty(body['reason'], 'reason');
            const rawCategory = body['category'];
            if (rawCategory !== undefined && typeof rawCategory !== 'string') {
                throw new ApiError(422, 'bad_request', 'category 必须是字符串');
            }
            const category =
                typeof rawCategory === 'string' && rawCategory.trim()
                    ? rawCategory.trim()
                    : undefined;
            return { action, reason, ...(category ? { category } : {}) };
        }
        case 'defer': {
            const reason = nonEmpty(body['reason'], 'reason');
            let reviewAfter: string | undefined;
            if (body['reviewAfter'] !== undefined && body['reviewAfter'] !== '') {
                const rawDate = nonEmpty(body['reviewAfter'], 'reviewAfter');
                const parsedDate = parseUtcDate(rawDate);
                if (!parsedDate) {
                    throw new ApiError(
                        422,
                        'bad_request',
                        'reviewAfter 必须是有效的 UTC 日期（YYYY-MM-DD）',
                    );
                }
                reviewAfter = parsedDate;
            }
            let reviewWhen: string | undefined;
            if (body['reviewWhen'] !== undefined && body['reviewWhen'] !== '') {
                reviewWhen = nonEmpty(body['reviewWhen'], 'reviewWhen');
            }
            return {
                action,
                reason,
                ...(reviewAfter ? { reviewAfter } : {}),
                ...(reviewWhen ? { reviewWhen } : {}),
            };
        }
        case 'human_takeover': {
            if (body['reason'] !== undefined && typeof body['reason'] !== 'string') {
                throw new ApiError(422, 'bad_request', 'reason 必须是字符串');
            }
            const reason = typeof body['reason'] === 'string' ? body['reason'].trim() : undefined;
            return { action, ...(reason !== undefined ? { reason } : {}) };
        }
        case 'add_repair_hint':
            return { action, hint: nonEmpty(body['hint'], 'hint') };
        case 'external_completed':
            return { action, reason: nonEmpty(body['reason'], 'reason') };
        case 'resume_review':
            return { action, reason: nonEmpty(body['reason'], 'reason') };
        default:
            throw new ApiError(422, 'bad_request', `不支持的处置动作：${String(action ?? '')}`);
    }
}

/**
 * AC-STATE-01 / I8 / I16 / I20：严格按状态转移矩阵应用人工处置。
 */
export function applyIssueDecision(
    meta: ReviewFrontmatter,
    request: IssueDecisionRequest,
    actor: string,
    now: Date = new Date(),
    relatedSymbols?: string[],
): ReviewFrontmatter {
    const at = nextUpdatedAt(meta.updatedAt, now);
    const isTakeoverInProgress =
        meta.status === 'human_takeover' && meta.verification === 'in_progress';
    const isTakeoverAwaiting = meta.status === 'human_takeover' && meta.verification === 'awaiting';

    let nextStatus: ReviewStatus = meta.status;
    let nextPause: PauseInfo | null = meta.pause;
    let nextVerification = meta.verification;
    let nextResolution = meta.resolution;
    let nextRejection = meta.rejection;
    let entry: IssueDecision;

    switch (request.action) {
        case 'accept_as_is': {
            if (meta.status !== 'open' && !isTakeoverInProgress) {
                throw new ApiError(
                    409,
                    'conflict',
                    `当前状态 ${meta.status}${meta.verification ? ` (${meta.verification})` : ''} 不允许执行 accept_as_is`,
                );
            }
            const symbols =
                relatedSymbols && relatedSymbols.length > 0 ? relatedSymbols : undefined;
            entry = {
                action: 'accept_as_is',
                actor,
                at,
                reason: request.reason,
                ...(request.category ? { category: request.category } : {}),
                ...(symbols ? { relatedSymbols: symbols } : {}),
            };
            nextStatus = 'rejected';
            nextPause = null;
            nextVerification = null;
            nextResolution = null;
            nextRejection = {
                rejectedBy: actor,
                rejectedAt: at,
                reason: request.reason,
                ...(request.category ? { category: request.category } : {}),
                ...(symbols ? { relatedSymbols: symbols } : {}),
            };
            break;
        }
        case 'defer': {
            if (meta.status !== 'open') {
                throw new ApiError(409, 'conflict', `当前状态 ${meta.status} 不允许执行 defer`);
            }
            if (meta.pause !== null) {
                throw new ApiError(
                    409,
                    'conflict',
                    '问题当前已处于暂停（defer）状态，请勿重复暂停',
                );
            }
            entry = {
                action: 'defer',
                actor,
                at,
                reason: request.reason,
                ...(request.reviewAfter ? { reviewAfter: request.reviewAfter } : {}),
                ...(request.reviewWhen ? { reviewWhen: request.reviewWhen } : {}),
            };
            nextStatus = 'open';
            nextPause = {
                actor,
                at,
                reason: request.reason,
                ...(request.reviewAfter ? { reviewAfter: request.reviewAfter } : {}),
                ...(request.reviewWhen ? { reviewWhen: request.reviewWhen } : {}),
            };
            break;
        }
        case 'human_takeover': {
            if (meta.status !== 'open' && !isTakeoverAwaiting) {
                throw new ApiError(
                    409,
                    'conflict',
                    `当前状态 ${meta.status}${meta.verification ? ` (${meta.verification})` : ''} 不允许执行 human_takeover`,
                );
            }
            if (isTakeoverAwaiting && !request.reason?.trim()) {
                throw new ApiError(
                    422,
                    'bad_request',
                    '从待复查验证（awaiting）撤回外部完成时必须填写非空 reason',
                );
            }
            entry = {
                action: 'human_takeover',
                actor,
                at,
                reason: request.reason?.trim() ?? '',
            };
            nextStatus = 'human_takeover';
            nextPause = null;
            nextVerification = 'in_progress';
            nextResolution = null;
            break;
        }
        case 'add_repair_hint': {
            if (!isTakeoverInProgress) {
                throw new ApiError(
                    409,
                    'conflict',
                    `只有人工接手进行中（human_takeover / in_progress）状态允许补充修复线索（当前为 ${meta.status}${meta.verification ? ` / ${meta.verification}` : ''}）`,
                );
            }
            entry = {
                action: 'add_repair_hint',
                actor,
                at,
                reason: request.hint,
            };
            break;
        }
        case 'external_completed': {
            if (!isTakeoverInProgress) {
                throw new ApiError(
                    409,
                    'conflict',
                    `只有人工接手进行中（human_takeover / in_progress）状态允许反馈外部完成（当前为 ${meta.status}${meta.verification ? ` / ${meta.verification}` : ''}）`,
                );
            }
            entry = {
                action: 'external_completed',
                actor,
                at,
                reason: request.reason,
            };
            nextStatus = 'human_takeover';
            nextVerification = 'awaiting';
            break;
        }
        case 'resume_review': {
            if (meta.status === 'open' && meta.pause !== null) {
                nextStatus = 'open';
                nextPause = null;
            } else if (meta.status === 'rejected' || isTakeoverInProgress) {
                nextStatus = 'open';
                nextPause = null;
                nextVerification = null;
                nextResolution = null;
                nextRejection = null;
            } else {
                throw new ApiError(
                    409,
                    'conflict',
                    `当前状态 ${meta.status}${meta.verification ? ` (${meta.verification})` : ''}（未处于暂停）不允许执行 resume_review`,
                );
            }
            entry = {
                action: 'resume_review',
                actor,
                at,
                reason: request.reason,
            };
            break;
        }
    }

    return {
        ...meta,
        status: nextStatus,
        pause: nextPause,
        verification: nextVerification,
        resolution: nextResolution,
        rejection: nextRejection,
        recordRevision: meta.recordRevision + 1,
        updatedAt: at,
        decisions: [...meta.decisions, entry],
    };
}

function extractPlainSummaryLine(markdown: string): string {
    let activeFence: { char: '`' | '~'; length: number } | null = null;
    for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
        const fenceMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(rawLine);
        if (fenceMatch) {
            const seq = fenceMatch[1] ?? '';
            const rest = fenceMatch[2] ?? '';
            const ch: '`' | '~' = seq[0] === '~' ? '~' : '`';
            if (activeFence === null) {
                if (ch === '~' || !rest.includes('`')) {
                    activeFence = { char: ch, length: seq.length };
                    continue;
                }
            } else if (
                ch === activeFence.char &&
                seq.length >= activeFence.length &&
                rest.trim().length === 0
            ) {
                activeFence = null;
                continue;
            }
        }
        if (activeFence !== null) continue;
        const trimmed = rawLine.trim();
        if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) continue;
        let stripped = trimmed;
        for (let i = 0; i < 3; i += 1) {
            const next = stripped
                .replace(/^>\s+/, '')
                .replace(/^#{1,6}\s+/, '')
                .replace(/^[-*+]\s+/, '')
                .replace(/^\d+\.\s+/, '')
                .trim();
            if (next === stripped) break;
            stripped = next;
        }
        stripped = stripped
            .replace(/\*\*([^*]+)\*\*/g, '$1')
            .replace(/`([^`]+)`/g, '$1')
            .trim();
        if (stripped) return stripped;
    }
    return '';
}

export function buildFindingView(candidate: ReviewCandidate): IssueFindingView {
    const { meta, sections } = candidate;
    const banned = bannedOptionPatches(meta);
    const latestDecision = [...meta.decisions]
        .reverse()
        .find((d) => d.action !== 'add_repair_hint');
    const repairHints = meta.decisions
        .filter((d) => d.action === 'add_repair_hint' && d.reason.trim().length > 0)
        .map((d) => d.reason);
    const summary =
        meta.observations[meta.observations.length - 1]?.reason ||
        extractPlainSummaryLine(sections.problem) ||
        meta.title;

    return {
        id: candidate.id,
        findingId: meta.findingId,
        recordRevision: meta.recordRevision,
        owner: meta.owner,
        updatedAt: meta.updatedAt,
        title: meta.title,
        summary,
        module: meta.module,
        auditType: meta.auditType,
        priority: meta.priority,
        status: meta.status,
        pause: meta.pause ? { ...meta.pause } : null,
        verification: meta.verification,
        resolution: meta.resolution,
        hasFailedAttempt: hasFailedAttempt(meta),
        allOptionsBanned: allOptionsBanned(meta),
        issueKind: meta.issueKind,
        dependsOn: meta.dependsOn,
        baseRevision: meta.baseRevision,
        targetFiles: [...meta.targetFiles],
        repairPlan: sections.solution || '',
        options: meta.options.map((option) => ({
            optionId: option.id,
            title: option.title,
            tradeoff: option.tradeoff,
            confidence: option.confidence,
            patchId: option.currentPatch,
            banned: banned.has(patchKey(option.id, option.currentPatch)),
            gateChecks: [...option.gateChecks],
        })),
        ...(latestDecision
            ? {
                  decision: {
                      action: latestDecision.action,
                      actor: latestDecision.actor,
                      at: latestDecision.at,
                      reason: latestDecision.reason,
                      ...(latestDecision.reviewAfter
                          ? { reviewAfter: latestDecision.reviewAfter }
                          : {}),
                      ...(latestDecision.reviewWhen
                          ? { reviewWhen: latestDecision.reviewWhen }
                          : {}),
                      ...(latestDecision.category ? { category: latestDecision.category } : {}),
                  },
              }
            : {}),
        repairHints,
        repairAttempts: [...meta.repairAttempts],
    };
}
