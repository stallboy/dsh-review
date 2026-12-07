/**
 * 评审存储层聚合门面（`ReviewStore`）：
 * 组合 `candidate-reader.ts`（只读查询与共享快照扫描）与 `candidate-writer.ts`（受控写入与并发守卫），
 * 并对外统一导出 `CandidateSource` / `FilesystemCandidateSource`。
 */

import path from 'node:path';
import type { IssueDecisionRequest } from '../domain/issue-review.js';
import {
    entryFromCandidate,
    findDuplicateRejection,
    type NegativeMemoryEntry,
} from '../domain/memory.js';
import { loadReviewers } from '../domain/reviewers.js';
import {
    ApiError,
    REVIEW_STATUSES,
    type ApprovalInfo,
    type CommentStatus,
    type ConcurrencyGuard,
    type RepairAttempt,
    type ReviewCandidate,
    type ReviewComment,
    type ReviewFilter,
    type ReviewFrontmatter,
    type ReviewStatus,
} from '../domain/types.js';
import {
    dirOf,
    EMPTY_STATS,
    emptyStatusCounts,
    getCandidateDetail,
    listCandidates,
    loadCandidateFromSource,
    nonCanonicalReviewEntries as listNonCanonicalReviewEntries,
    reviewFileOf,
    scanSharedSnapshot,
    splitAndValidateId,
    validateFullCandidateWithCache,
    type BusinessBaseCheck,
    type CandidateDetail,
    type ListResult,
} from './candidate-reader.js';
import {
    addCommentsBatchToDetail,
    applyApprovalToCandidate,
    applyDecisionOnDetail,
    assertWritableSharedCandidate as assertWritableDetail,
    checkConcurrencyGuard,
    nextPatchNumber as computeNextPatchNumber,
    recordRepairFailureOnCandidate,
    setCommentStatusOnDetail,
    takeoverDetail,
    writeCandidate,
    type AddCommentInput,
} from './candidate-writer.js';
import { FilesystemCandidateSource, type CandidateSource } from './shared-facts.js';

export { EMPTY_STATS, emptyStatusCounts, FilesystemCandidateSource };
export type { AddCommentInput, BusinessBaseCheck, CandidateDetail, CandidateSource, ListResult };

export class ReviewStore {
    readonly reviewRoot: string;

    constructor(readonly repoRoot: string) {
        this.reviewRoot = path.join(repoRoot, '.ai-review');
    }

    private fsSource(): FilesystemCandidateSource {
        return new FilesystemCandidateSource(this.repoRoot);
    }

    dirOf(month: string, slug: string): string {
        return dirOf(this.reviewRoot, month, slug);
    }

    reviewFileOf(month: string, slug: string): string {
        return reviewFileOf(this.reviewRoot, month, slug);
    }

    async listCandidateIds(source?: CandidateSource): Promise<string[]> {
        const activeSource = source ?? this.fsSource();
        return (await activeSource.listCandidateDirs()).sort();
    }

    async readPatchBytes(
        month: string,
        slug: string,
        patchName: string,
        source?: CandidateSource,
    ): Promise<Buffer | null> {
        const activeSource = source ?? this.fsSource();
        return activeSource.readPatchBytes(month, slug, patchName);
    }

    async readPatch(id: string, name: string, source?: CandidateSource): Promise<string> {
        const [month, slug] = splitAndValidateId(id);
        if (!/^\d{3,}\.patch$/.test(name)) {
            throw new ApiError(400, 'bad_request', `非法补丁文件名：${name}`);
        }
        const activeSource = source ?? this.fsSource();
        const candidate = await this.loadCandidate(month, slug, activeSource);
        if (!candidate) throw new ApiError(404, 'not_found', `问题不存在：${id}`);
        if (candidate.parseError) {
            throw new ApiError(409, 'conflict', `问题记录损坏：${candidate.parseError}`);
        }
        if (!candidate.meta.patches.some((entry) => entry.patch === name)) {
            throw new ApiError(404, 'not_found', `补丁 ${name} 不在问题 ${id} 的 patches 账本中`);
        }
        const text = await activeSource.readPatchText(month, slug, name);
        if (text === null) throw new ApiError(404, 'not_found', `补丁文件缺失：${name}`);
        return text;
    }

    loadCandidate(
        month: string,
        slug: string,
        source?: CandidateSource,
    ): Promise<ReviewCandidate | null> {
        return loadCandidateFromSource(this.reviewRoot, month, slug, source ?? this.fsSource());
    }

    validateFullCandidate(candidate: ReviewCandidate, source?: CandidateSource): Promise<string[]> {
        return validateFullCandidateWithCache(candidate, source ?? this.fsSource());
    }

    async listSharedCandidates(
        source?: CandidateSource,
    ): Promise<{ candidates: ReviewCandidate[]; errors: string[] }> {
        const activeSource: CandidateSource = source ?? this.fsSource();
        const { entries, errors } = await scanSharedSnapshot(this.reviewRoot, activeSource, {
            includeLocal: false,
            collectCandidateErrors: false,
        });
        return { candidates: entries.map((entry) => entry.candidate), errors };
    }

    /** 阶段 0 轻量 Frontmatter 扫描（AC-MEMORY-01）：跳过已关闭（closed）旧账的补丁字节读取与 SHA-256 校验。 */
    async listSharedCandidatesLightweight(
        source?: CandidateSource,
    ): Promise<{ candidates: ReviewCandidate[]; errors: string[] }> {
        const activeSource: CandidateSource = source ?? this.fsSource();
        const { entries, errors } = await scanSharedSnapshot(this.reviewRoot, activeSource, {
            includeLocal: false,
            collectCandidateErrors: false,
            skipClosedPatchValidation: true,
        });
        return { candidates: entries.map((entry) => entry.candidate), errors };
    }

    nonCanonicalReviewEntries(source?: CandidateSource): Promise<string[]> {
        return listNonCanonicalReviewEntries(this.repoRoot, source ?? this.fsSource());
    }

    list(
        filter: ReviewFilter,
        currentBase: string | null,
        isBehind?: BusinessBaseCheck,
        nowMs: number = Date.now(),
        source?: CandidateSource,
        reviewersSource?: { readReviewersText(): Promise<string | null> },
    ): Promise<ListResult> {
        return listCandidates({
            repoRoot: this.repoRoot,
            reviewRoot: this.reviewRoot,
            filter,
            currentBase,
            ...(isBehind ? { isBehind } : {}),
            nowMs,
            activeSource: source ?? this.fsSource(),
            ...(reviewersSource ? { reviewersSource } : {}),
        });
    }

    async listStatusCounts(
        owner: string | undefined,
        source?: CandidateSource,
    ): Promise<Record<ReviewStatus, number>> {
        const counts = emptyStatusCounts();
        const { candidates } = await this.listSharedCandidates(source ?? this.fsSource());
        for (const candidate of candidates) {
            if (candidate.parseError) continue;
            if (owner && candidate.meta.owner !== owner) continue;
            if (REVIEW_STATUSES.includes(candidate.meta.status)) {
                counts[candidate.meta.status] += 1;
            }
        }
        return counts;
    }

    assertWritableSharedCandidate(detail: CandidateDetail): void {
        assertWritableDetail(detail);
    }

    get(
        id: string,
        currentBase: string | null,
        source?: CandidateSource,
        isBehind?: BusinessBaseCheck,
        requestedSelection?: { optionId?: string; patchId?: number },
    ): Promise<CandidateDetail> {
        return getCandidateDetail({
            reviewRoot: this.reviewRoot,
            id,
            currentBase,
            activeSource: source ?? this.fsSource(),
            ...(isBehind ? { isBehind } : {}),
            ...(requestedSelection ? { requestedSelection } : {}),
        });
    }

    checkGuard(meta: ReviewFrontmatter, guard: ConcurrencyGuard): void {
        checkConcurrencyGuard(meta, guard);
    }

    write(
        candidate: ReviewCandidate,
        options: { touchUpdatedAt?: boolean; now?: Date } = {},
    ): Promise<ReviewCandidate> {
        return writeCandidate(this.repoRoot, candidate, options);
    }

    async addCommentsBatch(
        id: string,
        guard: ConcurrencyGuard,
        inputs: readonly AddCommentInput[],
        source?: CandidateSource,
        now: Date = new Date(),
        preloadedDetail?: CandidateDetail,
    ): Promise<{ candidate: ReviewCandidate; added: ReviewComment[] }> {
        const detail = preloadedDetail ?? (await this.get(id, null, source));
        return addCommentsBatchToDetail({ repoRoot: this.repoRoot, detail, guard, inputs, now });
    }

    async addComment(
        id: string,
        guard: ConcurrencyGuard,
        input: AddCommentInput,
        source?: CandidateSource,
        now: Date = new Date(),
        preloadedDetail?: CandidateDetail,
    ): Promise<{ candidate: ReviewCandidate; comment: ReviewComment }> {
        const { candidate, added } = await this.addCommentsBatch(
            id,
            guard,
            [input],
            source,
            now,
            preloadedDetail,
        );
        const first = added[0];
        if (!first) throw new ApiError(500, 'internal', '评论写入未返回结果');
        return { candidate, comment: first };
    }

    async setCommentStatus(
        id: string,
        guard: ConcurrencyGuard,
        commentId: string,
        status: CommentStatus,
        source?: CandidateSource,
        now: Date = new Date(),
        preloadedDetail?: CandidateDetail,
    ): Promise<ReviewCandidate> {
        const detail = preloadedDetail ?? (await this.get(id, null, source));
        return setCommentStatusOnDetail({
            repoRoot: this.repoRoot,
            detail,
            guard,
            commentId,
            status,
            now,
        });
    }

    async takeover(
        id: string,
        guard: ConcurrencyGuard,
        newOwner: string,
        source?: CandidateSource,
        now: Date = new Date(),
        preloadedDetail?: CandidateDetail,
    ): Promise<ReviewCandidate> {
        const detail = preloadedDetail ?? (await this.get(id, null, source));
        return takeoverDetail({ repoRoot: this.repoRoot, detail, guard, newOwner, now });
    }

    async applyDecision(
        id: string,
        guard: ConcurrencyGuard,
        request: IssueDecisionRequest,
        actor: string,
        source?: CandidateSource,
        now: Date = new Date(),
        preloadedDetail?: CandidateDetail,
    ): Promise<ReviewCandidate> {
        const activeSource = source ?? this.fsSource();
        const detail = preloadedDetail ?? (await this.get(id, null, activeSource));
        return applyDecisionOnDetail({
            repoRoot: this.repoRoot,
            detail,
            guard,
            request,
            actor,
            activeSource,
            now,
        });
    }

    applyApproval(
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
        return applyApprovalToCandidate(this.repoRoot, candidate, input);
    }

    recordRepairFailure(
        candidate: ReviewCandidate,
        attempt: RepairAttempt,
        now: Date = new Date(),
        historyLines?: readonly string[],
    ): Promise<ReviewCandidate> {
        return recordRepairFailureOnCandidate(this.repoRoot, candidate, attempt, now, historyLines);
    }

    async findDuplicateForCandidate(
        candidate: ReviewCandidate,
        source?: CandidateSource,
        reviewersSource?: { readReviewersText(): Promise<string | null> },
        nowMs: number = Date.now(),
    ): Promise<NegativeMemoryEntry | null> {
        const reviewers = await loadReviewers(this.repoRoot, reviewersSource).catch(() => null);
        const windowDays = reviewers?.rejectionMemoryDays ?? 30;
        const { candidates } = await this.listSharedCandidates(source);
        return findDuplicateRejection(candidate, candidates, windowDays, nowMs);
    }

    async negativeMemoryEntries(
        source?: CandidateSource,
        reviewersSource?: { readReviewersText(): Promise<string | null> },
        nowMs: number = Date.now(),
    ): Promise<{ entries: NegativeMemoryEntry[]; windowDays: number }> {
        const reviewers = await loadReviewers(this.repoRoot, reviewersSource).catch(() => null);
        const windowDays = reviewers?.rejectionMemoryDays ?? 30;
        const { candidates } = await this.listSharedCandidates(source);
        const entries: NegativeMemoryEntry[] = [];
        for (const candidate of candidates) {
            if (candidate.parseError) continue;
            const entry = entryFromCandidate({ candidateId: candidate.id, meta: candidate.meta });
            if (entry && nowMs - entry.rejectedAtMs <= windowDays * 24 * 60 * 60 * 1000) {
                entries.push(entry);
            }
        }
        return { entries, windowDays };
    }

    nextPatchNumber(meta: ReviewFrontmatter): { id: number; patch: string } {
        return computeNextPatchNumber(meta);
    }
}
