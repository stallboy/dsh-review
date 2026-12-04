/**
 * 问题记录受控写入与并发守卫层（拆分自原 1,204 行 `store.ts`）：
 * - 统一复用 `domain/invariants.ts` 的 `validateCommentEntry` 消除评论校验逻辑分叉；
 * - 支持传入已加载的 `CandidateDetail` 避免写路径再次触发全仓 `findDuplicateFindingIdDirs` 扫描。
 */

import { validateCommentEntry } from '../domain/invariants.js';
import {
    applyIssueDecision,
    COMMENTABLE_STATUSES,
    formatPatchFilename,
    nextUpdatedAt,
    type IssueDecisionRequest,
} from '../domain/issue-review.js';
import { extractPatchSymbols } from '../domain/patch.js';
import {
    ApiError,
    type ApprovalInfo,
    type CommentAnchor,
    type CommentSide,
    type CommentStatus,
    type ConcurrencyGuard,
    type RepairAttempt,
    type ReviewCandidate,
    type ReviewComment,
    type ReviewFrontmatter,
} from '../domain/types.js';
import { auditFiles } from './audit-files.js';
import type { CandidateDetail } from './candidate-reader.js';
import { parseReviewMarkdown, serializeReviewMarkdown } from './frontmatter.js';
import type { CandidateSource } from './shared-facts.js';

export interface AddCommentInput {
    author: string;
    content: string;
    revision?: number;
    optionId?: string;
    patchId?: number;
    file?: string;
    line?: number;
    side?: CommentSide;
    anchor?: CommentAnchor;
}

function nextCommentId(comments: readonly ReviewComment[]): string {
    const used = new Set(comments.map((c) => c.id));
    let max = 0;
    for (const comment of comments) {
        const match = /^c(\d+)$/.exec(comment.id);
        if (match) max = Math.max(max, Number(match[1]));
    }
    let candidate = max + 1;
    while (used.has(`c${String(candidate)}`)) candidate += 1;
    return `c${String(candidate)}`;
}

/** AC-READ-01 / I1：校验目标问题记录处于合法、非 local 且共享可写状态。 */
export function assertWritableSharedCandidate(detail: CandidateDetail): void {
    if (detail.candidate.parseError) {
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    }
    if (detail.local) {
        throw new ApiError(
            409,
            'conflict',
            `问题目录 ${detail.candidate.id} 存在未提交本地改动（local 视图），请先提交或清理本地改动后再写入`,
        );
    }
}

export function checkConcurrencyGuard(meta: ReviewFrontmatter, guard: ConcurrencyGuard): void {
    const expectedMs = Date.parse(guard.expectedUpdatedAt);
    const actualMs = Date.parse(meta.updatedAt);
    const timestampMatch =
        Number.isFinite(expectedMs) && Number.isFinite(actualMs)
            ? expectedMs === actualMs
            : guard.expectedUpdatedAt === meta.updatedAt;
    if (
        meta.recordRevision !== guard.expectedRevision ||
        meta.owner !== guard.expectedOwner ||
        !timestampMatch
    ) {
        throw new ApiError(409, 'stale', '问题已被并发修改，请刷新后重试', {
            currentRevision: meta.recordRevision,
            currentOwner: meta.owner,
            currentUpdatedAt: meta.updatedAt,
        });
    }
}

export async function writeCandidate(
    repoRoot: string,
    candidate: ReviewCandidate,
    options: { touchUpdatedAt?: boolean; now?: Date } = {},
): Promise<ReviewCandidate> {
    const touch = options.touchUpdatedAt ?? true;
    const now = options.now ?? new Date();
    const updatedMeta: ReviewFrontmatter = touch
        ? { ...candidate.meta, updatedAt: nextUpdatedAt(candidate.meta.updatedAt, now) }
        : candidate.meta;
    const serialized = serializeReviewMarkdown(updatedMeta, candidate.body);
    await auditFiles(repoRoot, {
        op: 'write',
        paths: [`.ai-review/${candidate.id}/review.md`],
        text: serialized,
    });
    const parsed = parseReviewMarkdown(serialized);
    return {
        ...candidate,
        meta: parsed.meta,
        body: parsed.body,
        sections: parsed.sections,
        humanJudgment: parsed.humanJudgment,
        humanJudgmentDeclared: parsed.humanJudgmentDeclared,
    };
}

function buildCommentEntry(
    meta: ReviewFrontmatter,
    input: AddCommentInput,
    existingComments: readonly ReviewComment[],
    at: string,
): ReviewComment {
    const content = input.content.trim();
    const author = input.author.trim();
    const revision = input.revision === undefined ? meta.recordRevision : input.revision;
    const file = (input.file ?? '').trim();
    const line = input.line ?? 0;
    const id = nextCommentId(existingComments);

    const candidate: ReviewComment = {
        id,
        revision,
        ...(input.optionId !== undefined ? { optionId: input.optionId } : {}),
        ...(input.patchId !== undefined ? { patchId: input.patchId } : {}),
        file,
        line,
        ...(input.side !== undefined ? { side: input.side } : {}),
        author,
        content,
        status: 'unresolved',
        createdAt: at,
        ...(input.anchor ? { anchor: input.anchor } : {}),
    };

    const patchById = new Map(meta.patches.map((p) => [p.id, p]));
    const errors: string[] = [];
    validateCommentEntry(candidate, meta.recordRevision, patchById, '评论', errors);
    if (errors.length > 0) {
        throw new ApiError(422, 'bad_request', errors[0] ?? '评论参数非法');
    }
    return candidate;
}

export async function addCommentsBatchToDetail(params: {
    repoRoot: string;
    detail: CandidateDetail;
    guard: ConcurrencyGuard;
    inputs: readonly AddCommentInput[];
    now?: Date;
}): Promise<{ candidate: ReviewCandidate; added: ReviewComment[] }> {
    const { repoRoot, detail, guard, inputs, now = new Date() } = params;
    if (inputs.length === 0) throw new ApiError(400, 'bad_request', '评论列表不能为空');
    assertWritableSharedCandidate(detail);
    const meta = detail.candidate.meta;
    checkConcurrencyGuard(meta, guard);

    if (!COMMENTABLE_STATUSES.has(meta.status)) {
        throw new ApiError(409, 'conflict', `当前状态 ${meta.status} 不允许提交评论`);
    }

    const at = nextUpdatedAt(meta.updatedAt, now);
    const allComments = [...meta.comments];
    const added: ReviewComment[] = [];
    for (const input of inputs) {
        const comment = buildCommentEntry(meta, input, allComments, at);
        allComments.push(comment);
        added.push(comment);
    }

    const nextMeta: ReviewFrontmatter = {
        ...meta,
        status: 'open',
        recordRevision: meta.recordRevision + 1,
        updatedAt: at,
        comments: allComments,
    };

    const updated = await writeCandidate(
        repoRoot,
        { ...detail.candidate, meta: nextMeta },
        { touchUpdatedAt: false },
    );
    return { candidate: updated, added };
}

export async function setCommentStatusOnDetail(params: {
    repoRoot: string;
    detail: CandidateDetail;
    guard: ConcurrencyGuard;
    commentId: string;
    status: CommentStatus;
    now?: Date;
}): Promise<ReviewCandidate> {
    const { repoRoot, detail, guard, commentId, status, now = new Date() } = params;
    assertWritableSharedCandidate(detail);
    const meta = detail.candidate.meta;
    checkConcurrencyGuard(meta, guard);
    if (!COMMENTABLE_STATUSES.has(meta.status)) {
        throw new ApiError(409, 'conflict', `当前状态 ${meta.status} 不允许修改评论状态`);
    }
    const index = meta.comments.findIndex((c) => c.id === commentId);
    if (index < 0) throw new ApiError(404, 'not_found', `评论不存在：${commentId}`);
    const nextComments = meta.comments.map((c, idx) => (idx === index ? { ...c, status } : c));
    const at = nextUpdatedAt(meta.updatedAt, now);
    const nextMeta: ReviewFrontmatter = {
        ...meta,
        recordRevision: meta.recordRevision + 1,
        updatedAt: at,
        comments: nextComments,
    };
    return writeCandidate(
        repoRoot,
        { ...detail.candidate, meta: nextMeta },
        { touchUpdatedAt: false },
    );
}

export async function takeoverDetail(params: {
    repoRoot: string;
    detail: CandidateDetail;
    guard: ConcurrencyGuard;
    newOwner: string;
    now?: Date;
}): Promise<ReviewCandidate> {
    const { repoRoot, detail, guard, newOwner, now = new Date() } = params;
    const owner = newOwner.trim();
    if (!owner) throw new ApiError(422, 'bad_request', '目标负责人不能为空');
    assertWritableSharedCandidate(detail);
    const meta = detail.candidate.meta;
    checkConcurrencyGuard(meta, guard);
    if (meta.status === 'closed') {
        throw new ApiError(409, 'conflict', `已关闭状态（${meta.status}）不允许接管`);
    }
    const at = nextUpdatedAt(meta.updatedAt, now);
    const nextMeta: ReviewFrontmatter = {
        ...meta,
        owner,
        recordRevision: meta.recordRevision + 1,
        updatedAt: at,
    };
    return writeCandidate(
        repoRoot,
        { ...detail.candidate, meta: nextMeta },
        { touchUpdatedAt: false },
    );
}

export async function applyDecisionOnDetail(params: {
    repoRoot: string;
    detail: CandidateDetail;
    guard: ConcurrencyGuard;
    request: IssueDecisionRequest;
    actor: string;
    activeSource: CandidateSource;
    now?: Date;
}): Promise<ReviewCandidate> {
    const { repoRoot, detail, guard, request, actor, activeSource, now = new Date() } = params;
    assertWritableSharedCandidate(detail);
    const meta = detail.candidate.meta;
    checkConcurrencyGuard(meta, guard);

    let relatedSymbols: string[] | undefined;
    if (request.action === 'accept_as_is' && meta.options.length > 0) {
        const patchTexts: string[] = [];
        for (const option of meta.options) {
            const patchEntry = meta.patches.find((p) => p.id === option.currentPatch);
            if (!patchEntry) continue;
            const text = await activeSource.readPatchText(
                detail.candidate.month,
                detail.candidate.slug,
                patchEntry.patch,
            );
            if (text) patchTexts.push(text);
        }
        relatedSymbols = extractPatchSymbols(patchTexts);
    }

    const nextMeta = applyIssueDecision(meta, request, actor, now, relatedSymbols);
    return writeCandidate(
        repoRoot,
        { ...detail.candidate, meta: nextMeta },
        { touchUpdatedAt: false },
    );
}

export function appendReviewHistoryEntry(
    body: string,
    recordRevision: number,
    lines: readonly string[],
): string {
    const cleanedLines = lines.map((line) => line.trim()).filter(Boolean);
    if (cleanedLines.length === 0) return body;
    const entry = `## 记录版本 ${String(recordRevision)}\n${cleanedLines.map((line) => (line.startsWith('- ') ? line : `- ${line}`)).join('\n')}`;
    const trimmed = body.trimEnd();
    if (/^#\s+审核记录\s*$/m.test(trimmed)) {
        return `${trimmed}\n\n${entry}\n`;
    }
    return `${trimmed}\n\n# 审核记录\n\n${entry}\n`;
}

export async function applyApprovalToCandidate(
    repoRoot: string,
    candidate: ReviewCandidate,
    input: {
        approval: ApprovalInfo;
        attempt: RepairAttempt;
        commitMessage: string;
        resolution?: 'approved' | 'auto_fixed';
        historyLines?: readonly string[];
        now?: Date;
    },
): Promise<ReviewCandidate> {
    const at = nextUpdatedAt(candidate.meta.updatedAt, input.now ?? new Date());
    const nextRevision = candidate.meta.recordRevision + 1;
    const nextMeta: ReviewFrontmatter = {
        ...candidate.meta,
        status: 'closed',
        pause: null,
        verification: null,
        resolution: input.resolution ?? 'approved',
        recordRevision: nextRevision,
        updatedAt: at,
        repairAttempts: [...candidate.meta.repairAttempts, input.attempt],
        approval: input.approval,
        rejection: null,
        commitMessage: input.commitMessage,
    };
    const nextBody =
        input.historyLines && input.historyLines.length > 0
            ? appendReviewHistoryEntry(candidate.body, nextRevision, input.historyLines)
            : candidate.body;
    return writeCandidate(
        repoRoot,
        { ...candidate, meta: nextMeta, body: nextBody },
        { touchUpdatedAt: false },
    );
}

export async function recordRepairFailureOnCandidate(
    repoRoot: string,
    candidate: ReviewCandidate,
    attempt: RepairAttempt,
    now: Date = new Date(),
    historyLines?: readonly string[],
): Promise<ReviewCandidate> {
    const at = nextUpdatedAt(candidate.meta.updatedAt, now);
    const nextRevision = candidate.meta.recordRevision + 1;
    const nextMeta: ReviewFrontmatter = {
        ...candidate.meta,
        status: 'open',
        recordRevision: nextRevision,
        updatedAt: at,
        repairAttempts: [...candidate.meta.repairAttempts, attempt],
    };
    const nextBody =
        historyLines && historyLines.length > 0
            ? appendReviewHistoryEntry(candidate.body, nextRevision, historyLines)
            : candidate.body;
    return writeCandidate(
        repoRoot,
        { ...candidate, meta: nextMeta, body: nextBody },
        { touchUpdatedAt: false },
    );
}

export function nextPatchNumber(meta: ReviewFrontmatter): { id: number; patch: string } {
    const id = meta.patches.length + 1;
    return { id, patch: formatPatchFilename(id) };
}
