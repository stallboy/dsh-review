/**
 * 问题记录只读查询与共享快照扫描层（拆分自原 1,204 行 `store.ts`）：
 * - 统一复用 `@dsh-review/protocol` 的 `emptyReviewCounts`；
 * - 扫描阶段缓存已读 `.patch` 字节，消除 `validateFullCandidate` 与 `toSummary` 重复读盘/重调 VCS。
 */

import path from 'node:path';
import { emptyReviewCounts, filterQueueItems } from '@dsh-review/protocol';
import {
    fullReviewInvariants,
    MONTH_PATTERN,
    quickReviewInvariants,
    SLUG_PATTERN,
} from '../domain/invariants.js';
import {
    allOptionsBanned,
    bannedOptionPatches,
    hasFailedAttempt,
    resolveOptionSelection,
} from '../domain/issue-review.js';
import { findDuplicateRejection } from '../domain/memory.js';
import { parsePatch } from '../domain/patch.js';
import { loadReviewers } from '../domain/reviewers.js';
import {
    ApiError,
    REVIEW_STATUSES,
    type CandidateSummary,
    type IssueSelection,
    type OptionSummary,
    type PatchEntry,
    type PatchStats,
    type RepairOption,
    type ReviewCandidate,
    type ReviewComment,
    type ReviewFilter,
    type ReviewFrontmatter,
    type ReviewStatus,
} from '../domain/types.js';
import { parseReviewMarkdown } from './frontmatter.js';
import { FilesystemCandidateSource, type CandidateSource } from './shared-facts.js';

export const EMPTY_STATS: PatchStats = { files: 0, additions: 0, deletions: 0, entries: [] };

export interface CandidateDetail {
    candidate: ReviewCandidate;
    /** 仅当问题目录相对共享快照存在未提交改动时为 true（AC-READ-01）。 */
    local?: boolean;
    selection?: IssueSelection;
    option?: RepairOption;
    patchEntry?: PatchEntry;
    currentBase: string | null;
    isBaseBehind: boolean;
    patchText: string;
    patchStats: PatchStats;
    patchPaths: string[];
    comments: ReviewComment[];
    validation: string[];
    revisionStats: Record<
        string,
        {
            patch: string;
            baseRevision: string;
            optionId: string;
            author: 'ai' | 'human';
            stats: PatchStats | null;
        }
    >;
}

export interface ListResult {
    items: CandidateSummary[];
    errors: string[];
    counts: Record<ReviewStatus, number>;
    candidatesById?: Map<string, ReviewCandidate>;
}

export type BusinessBaseCheck = (fromBase: string, currentBase: string) => Promise<boolean>;

export function emptyStatusCounts(): Record<ReviewStatus, number> {
    return emptyReviewCounts();
}

export function splitAndValidateId(id: string): [string, string] {
    const normalized = id.replaceAll('\\', '/').trim();
    const parts = normalized.split('/');
    if (parts.length !== 2) {
        throw new ApiError(400, 'bad_request', `问题 id 格式非法（须为 YYYY-MM/slug）：${id}`);
    }
    const [month, slug] = [parts[0] ?? '', parts[1] ?? ''];
    if (!MONTH_PATTERN.test(month) || !SLUG_PATTERN.test(slug)) {
        throw new ApiError(400, 'bad_request', `问题 id 格式非法（slug 必须小写 ASCII）：${id}`);
    }
    return [month, slug];
}

function emptyFrontmatter(): ReviewFrontmatter {
    return {
        schemaVersion: 1,
        findingId: '',
        title: '',
        module: '',
        auditType: 'bugfix',
        issueKind: 'confirm',
        dependsOn: null,
        priority: 'P2',
        baseRevision: '',
        createdAt: '',
        updatedAt: '',
        owner: '',
        tags: [],
        ticket: null,
        status: 'open',
        pause: null,
        verification: null,
        resolution: null,
        targetFiles: [],
        recordRevision: 1,
        patches: [],
        options: [],
        observations: [],
        decisions: [],
        repairAttempts: [],
        comments: [],
        humanDecisions: [],
        approval: null,
        approvalHistory: [],
        rejection: null,
        commitMessage: null,
    };
}

export function dirOf(reviewRoot: string, month: string, slug: string): string {
    return path.join(reviewRoot, month, slug);
}

export function reviewFileOf(reviewRoot: string, month: string, slug: string): string {
    return path.join(dirOf(reviewRoot, month, slug), 'review.md');
}

export async function loadCandidateFromSource(
    reviewRoot: string,
    month: string,
    slug: string,
    activeSource: CandidateSource,
): Promise<ReviewCandidate | null> {
    const id = `${month}/${slug}`;
    const dirPath = dirOf(reviewRoot, month, slug);
    const reviewPath = reviewFileOf(reviewRoot, month, slug);
    const text = await activeSource.readReviewText(month, slug);
    if (text === null) return null;
    try {
        const parsed = parseReviewMarkdown(text);
        const quickErrors = quickReviewInvariants({ id, month, slug, meta: parsed.meta });
        return {
            id,
            month,
            slug,
            dirPath,
            reviewPath,
            meta: parsed.meta,
            body: parsed.body,
            sections: parsed.sections,
            humanJudgment: parsed.humanJudgment,
            humanJudgmentDeclared: parsed.humanJudgmentDeclared,
            ...(quickErrors.length > 0 ? { parseError: quickErrors.join('；') } : {}),
        };
    } catch (error) {
        return {
            id,
            month,
            slug,
            dirPath,
            reviewPath,
            meta: emptyFrontmatter(),
            body: '',
            sections: {
                problem: '',
                rootCause: '',
                solution: '',
                humanJudgment: '',
                evidence: '',
                history: '',
            },
            humanJudgment: [],
            humanJudgmentDeclared: false,
            parseError: error instanceof Error ? error.message : String(error),
        };
    }
}

export async function validateFullCandidateWithCache(
    candidate: ReviewCandidate,
    activeSource: CandidateSource,
    patchBytesCache?: Map<string, Buffer | null>,
): Promise<string[]> {
    if (candidate.parseError) return [candidate.parseError];
    const entries = await activeSource.listDirEntries(candidate.month, candidate.slug);
    if (entries === null) return [`问题目录不存在：${candidate.id}`];
    const errors = await fullReviewInvariants({
        id: candidate.id,
        month: candidate.month,
        slug: candidate.slug,
        meta: candidate.meta,
        patchFilesOnDisk: entries,
        readPatchBytes: async (patchName) => {
            const cacheKey = `${candidate.id}/${patchName}`;
            if (patchBytesCache?.has(cacheKey)) return patchBytesCache.get(cacheKey) ?? null;
            const bytes = await activeSource.readPatchBytes(
                candidate.month,
                candidate.slug,
                patchName,
            );
            patchBytesCache?.set(cacheKey, bytes);
            return bytes;
        },
    });
    if (!candidate.humanJudgmentDeclared) {
        errors.push('需人工判断项未填写');
    }
    return errors;
}

export async function scanSharedSnapshot(
    reviewRoot: string,
    activeSource: CandidateSource,
    options: {
        includeLocal: boolean;
        collectCandidateErrors: boolean;
        /** 轻量 Frontmatter 扫描模式（AC-MEMORY-01）：跳过已关闭（closed）条目的补丁字节读取与 SHA-256 全量校验。 */
        skipClosedPatchValidation?: boolean;
    },
    patchBytesCache?: Map<string, Buffer | null>,
): Promise<{
    sharedIds: string[];
    entries: Array<{ candidate: ReviewCandidate; local: boolean }>;
    errors: string[];
}> {
    const sharedIds = (await activeSource.listCandidateDirs()).sort();
    const localChanged = activeSource.localChangedCandidateIds
        ? await activeSource.localChangedCandidateIds()
        : null;
    const entries: Array<{ candidate: ReviewCandidate; local: boolean }> = [];
    const errors: string[] = [];
    const findingIdMap = new Map<string, string[]>();

    for (const id of sharedIds) {
        const [month, slug] = id.split('/');
        if (!month || !slug) continue;
        let isLocal = false;
        if (localChanged !== null) {
            isLocal = localChanged.has(id);
        } else if (activeSource.hasLocalChanges) {
            isLocal = options.includeLocal
                ? await activeSource.hasLocalChanges(month, slug).catch(() => true)
                : await activeSource.hasLocalChanges(month, slug);
        }
        if (!options.includeLocal && isLocal) continue;
        const candidate = await loadCandidateFromSource(reviewRoot, month, slug, activeSource);
        if (!candidate) continue;
        const shouldSkipFull =
            options.skipClosedPatchValidation === true &&
            !candidate.parseError &&
            candidate.meta.status === 'closed';
        if (!candidate.parseError && shouldSkipFull) {
            // 跳过 closed 补丁字节读取时仍执行零 I/O 的必填正文结构校验，避免损坏记录漏报。
            if (!candidate.humanJudgmentDeclared) {
                candidate.parseError = '需人工判断项未填写';
            }
        } else if (!candidate.parseError) {
            const fullErrors = await validateFullCandidateWithCache(
                candidate,
                activeSource,
                patchBytesCache,
            );
            if (fullErrors.length > 0) {
                candidate.parseError = fullErrors.join('；');
            }
        }
        if (candidate.parseError) {
            if (options.collectCandidateErrors) {
                errors.push(`${candidate.id}: ${candidate.parseError}`);
            }
        } else if (!isLocal && candidate.meta.findingId) {
            const list = findingIdMap.get(candidate.meta.findingId) ?? [];
            list.push(id);
            findingIdMap.set(candidate.meta.findingId, list);
        }
        entries.push({ candidate, local: isLocal });
    }

    for (const [findingId, dupIds] of findingIdMap) {
        if (dupIds.length > 1) {
            const message = `重复的 finding_id（${findingId}）出现在多个问题目录：${dupIds.join(', ')}`;
            errors.push(message);
            for (const item of entries) {
                if (dupIds.includes(item.candidate.id)) {
                    item.candidate.parseError = item.candidate.parseError
                        ? `${item.candidate.parseError}；${message}`
                        : message;
                }
            }
        }
    }

    return { sharedIds, entries, errors };
}

export async function nonCanonicalReviewEntries(
    repoRoot: string,
    activeSource: CandidateSource,
): Promise<string[]> {
    const entries = activeSource.listTopLevelReviewEntries
        ? await activeSource.listTopLevelReviewEntries()
        : await new FilesystemCandidateSource(repoRoot).listTopLevelReviewEntries();
    const diagnostics: string[] = [];
    for (const name of entries) {
        if (name === 'reviewers.yml' || name === 'audits' || MONTH_PATTERN.test(name)) continue;
        diagnostics.push(
            `检测到非规范或遗留评审目录/文件 .ai-review/${name}，不参与当前共享流程，请手动清理。`,
        );
    }
    return diagnostics;
}

export async function listCandidates(params: {
    repoRoot: string;
    reviewRoot: string;
    filter: ReviewFilter;
    currentBase: string | null;
    isBehind?: BusinessBaseCheck;
    nowMs: number;
    activeSource: CandidateSource;
    reviewersSource?: { readReviewersText(): Promise<string | null> };
}): Promise<ListResult> {
    const {
        repoRoot,
        reviewRoot,
        filter,
        currentBase,
        isBehind,
        nowMs,
        activeSource,
        reviewersSource,
    } = params;
    const patchBytesCache = new Map<string, Buffer | null>();
    const nonCanonicalErrors = await nonCanonicalReviewEntries(repoRoot, activeSource);
    const {
        sharedIds,
        entries: loadedShared,
        errors: scanErrors,
    } = await scanSharedSnapshot(
        reviewRoot,
        activeSource,
        { includeLocal: true, collectCandidateErrors: true },
        patchBytesCache,
    );
    const errors: string[] = [...nonCanonicalErrors, ...scanErrors];
    const sharedSet = new Set(sharedIds);
    const localOnlyDirs = activeSource.listLocalOnlyDirs
        ? (await activeSource.listLocalOnlyDirs()).filter((id: string) => !sharedSet.has(id))
        : [];

    const reviewers = await loadReviewers(repoRoot, reviewersSource).catch(() => null);
    const staleDays = reviewers?.staleDays ?? 14;
    const rejectionWindowDays = reviewers?.rejectionMemoryDays ?? 30;
    const staleThresholdMs = staleDays * 24 * 60 * 60 * 1000;

    const cleanSharedCandidates = loadedShared
        .filter((entry) => !entry.local && !entry.candidate.parseError)
        .map((entry) => entry.candidate);

    const counts = emptyStatusCounts();
    for (const candidate of cleanSharedCandidates) {
        if (filter.owner && candidate.meta.owner !== filter.owner) continue;
        if (REVIEW_STATUSES.includes(candidate.meta.status)) {
            counts[candidate.meta.status] += 1;
        }
    }

    const toSummary = async (
        candidate: ReviewCandidate,
        summarySource: CandidateSource,
        useSharedCache: boolean,
        flags: { local?: boolean; localOnly?: boolean },
    ): Promise<CandidateSummary> => {
        const meta = candidate.meta;
        if (candidate.parseError) {
            return {
                id: candidate.id,
                findingId: meta.findingId,
                title: meta.title || candidate.id,
                module: meta.module,
                auditType: null,
                issueKind: meta.issueKind,
                dependsOn: meta.dependsOn,
                priority: meta.priority,
                owner: meta.owner,
                health: 'broken',
                status: null,
                pause: null,
                verification: null,
                resolution: null,
                hasFailedAttempt: false,
                allOptionsBanned: false,
                tags: meta.tags,
                ticket: meta.ticket,
                currentRevision: meta.recordRevision,
                recordRevision: meta.recordRevision,
                createdAt: meta.createdAt,
                updatedAt: meta.updatedAt,
                baseRevision: meta.baseRevision,
                patchStats: EMPTY_STATS,
                unresolvedComments: 0,
                humanJudgmentCount: 0,
                humanJudgmentDeclared: candidate.humanJudgmentDeclared,
                isBaseBehind: false,
                lastFeedback: '',
                options: [],
                parseError: candidate.parseError,
                ...flags,
            };
        }

        const banned = bannedOptionPatches(meta);
        const optionSummaries: OptionSummary[] = [];
        let primaryStats: PatchStats = EMPTY_STATS;
        let primaryBase = meta.baseRevision;

        for (let i = 0; i < meta.options.length; i += 1) {
            const option = meta.options[i];
            if (!option) continue;
            const patchEntry = meta.patches.find((p) => p.id === option.currentPatch);
            let patchText: string | null = null;
            if (patchEntry) {
                const cacheKey = `${candidate.id}/${patchEntry.patch}`;
                if (useSharedCache && patchBytesCache.has(cacheKey)) {
                    const cachedBytes = patchBytesCache.get(cacheKey);
                    patchText = cachedBytes ? cachedBytes.toString('utf8') : null;
                } else {
                    patchText = await summarySource.readPatchText(
                        candidate.month,
                        candidate.slug,
                        patchEntry.patch,
                    );
                }
            }
            const stats = patchText !== null ? parsePatch(patchText).stats : EMPTY_STATS;
            if (i === 0) {
                primaryStats = stats;
                if (patchEntry?.baseRevision) primaryBase = patchEntry.baseRevision;
            }
            optionSummaries.push({
                id: option.id,
                title: option.title,
                tradeoff: option.tradeoff,
                confidence: option.confidence,
                currentPatch: option.currentPatch,
                banned: banned.has(`${option.id}#${String(option.currentPatch)}`),
                patchStats: stats,
            });
        }

        let behind = false;
        if (currentBase && primaryBase && primaryBase !== currentBase) {
            behind = isBehind ? await isBehind(primaryBase, currentBase) : true;
        }

        const unresolvedComments = meta.comments.filter((c) => c.status !== 'resolved').length;
        const lastComment = meta.comments[meta.comments.length - 1];
        const lastFeedback = lastComment
            ? `${lastComment.author}: ${lastComment.content.slice(0, 80)}`
            : '';
        const updatedMs = Date.parse(meta.updatedAt);
        const isActiveOpen = meta.status === 'open';
        const isStale =
            !flags.local &&
            isActiveOpen &&
            Number.isFinite(updatedMs) &&
            nowMs - updatedMs > staleThresholdMs;

        let duplicateOf: string | undefined;
        if (!flags.local && isActiveOpen) {
            const dup = findDuplicateRejection(
                candidate,
                cleanSharedCandidates,
                rejectionWindowDays,
                nowMs,
            );
            if (dup) duplicateOf = dup.candidateId;
        }

        return {
            id: candidate.id,
            findingId: meta.findingId,
            title: meta.title,
            module: meta.module,
            auditType: meta.auditType,
            issueKind: meta.issueKind,
            dependsOn: meta.dependsOn,
            priority: meta.priority,
            owner: meta.owner,
            health: 'ok',
            status: meta.status,
            pause: meta.pause ? { ...meta.pause } : null,
            verification: meta.verification,
            resolution: meta.resolution,
            hasFailedAttempt: hasFailedAttempt(meta),
            allOptionsBanned: allOptionsBanned(meta),
            tags: [...meta.tags],
            targetFiles: [...meta.targetFiles],
            ticket: meta.ticket,
            currentRevision: meta.recordRevision,
            recordRevision: meta.recordRevision,
            createdAt: meta.createdAt,
            updatedAt: meta.updatedAt,
            baseRevision: primaryBase,
            patchStats: primaryStats,
            unresolvedComments,
            humanJudgmentCount: meta.humanDecisions.length,
            humanJudgmentDeclared: candidate.humanJudgmentDeclared,
            isBaseBehind: behind,
            lastFeedback,
            options: optionSummaries,
            ...(isStale ? { isStale: true } : {}),
            ...(duplicateOf ? { duplicateOf } : {}),
            ...flags,
        };
    };

    const summaries: CandidateSummary[] = [];
    const candidatesById = new Map<string, ReviewCandidate>();
    for (const { candidate, local } of loadedShared) {
        if (!local && !candidate.parseError) candidatesById.set(candidate.id, candidate);
        summaries.push(
            await toSummary(candidate, activeSource, true, local ? { local: true } : {}),
        );
    }

    const fsSrc = new FilesystemCandidateSource(repoRoot);
    for (const id of localOnlyDirs) {
        const [month, slug] = id.split('/');
        if (!month || !slug) continue;
        const candidate = await loadCandidateFromSource(reviewRoot, month, slug, fsSrc);
        if (!candidate) continue;
        summaries.push(await toSummary(candidate, fsSrc, false, { local: true, localOnly: true }));
    }

    const { items: filtered } = filterQueueItems(summaries, filter);
    filtered.sort((left, right) => {
        const lMs = Date.parse(left.updatedAt) || 0;
        const rMs = Date.parse(right.updatedAt) || 0;
        return rMs - lMs || left.id.localeCompare(right.id);
    });

    return { items: filtered, errors, counts, candidatesById };
}

export async function findDuplicateFindingIdDirs(
    reviewRoot: string,
    id: string,
    findingId: string,
    activeSource: CandidateSource,
): Promise<string[]> {
    if (!findingId) return [];
    const allIds = (await activeSource.listCandidateDirs()).sort();
    const localChanged = activeSource.localChangedCandidateIds
        ? await activeSource.localChangedCandidateIds()
        : null;
    const duplicates: string[] = [];
    for (const otherId of allIds) {
        if (otherId === id) continue;
        if (localChanged?.has(otherId)) continue;
        const [otherMonth, otherSlug] = otherId.split('/');
        if (!otherMonth || !otherSlug) continue;
        if (
            !localChanged &&
            activeSource.hasLocalChanges &&
            (await activeSource.hasLocalChanges(otherMonth, otherSlug).catch(() => true))
        ) {
            continue;
        }
        const other = await loadCandidateFromSource(
            reviewRoot,
            otherMonth,
            otherSlug,
            activeSource,
        );
        if (other && !other.parseError && other.meta.findingId === findingId) {
            duplicates.push(otherId);
        }
    }
    return duplicates;
}

export async function getCandidateDetail(params: {
    reviewRoot: string;
    id: string;
    currentBase: string | null;
    activeSource: CandidateSource;
    isBehind?: BusinessBaseCheck;
    requestedSelection?: { optionId?: string; patchId?: number };
}): Promise<CandidateDetail> {
    const { reviewRoot, id, currentBase, activeSource, isBehind, requestedSelection } = params;
    const [month, slug] = splitAndValidateId(id);
    const candidate = await loadCandidateFromSource(reviewRoot, month, slug, activeSource);
    if (!candidate) throw new ApiError(404, 'not_found', `问题不存在：${id}`);

    const patchBytesCache = new Map<string, Buffer | null>();
    const isLocal = activeSource.hasLocalChanges
        ? await activeSource.hasLocalChanges(month, slug).catch(() => true)
        : false;
    const validation = await validateFullCandidateWithCache(
        candidate,
        activeSource,
        patchBytesCache,
    );
    if (!candidate.parseError && !isLocal && candidate.meta.findingId) {
        const dupDirs = await findDuplicateFindingIdDirs(
            reviewRoot,
            candidate.id,
            candidate.meta.findingId,
            activeSource,
        );
        if (dupDirs.length > 0) {
            validation.push(
                `重复的 finding_id（${candidate.meta.findingId}）同时存在于：${dupDirs.join(', ')}`,
            );
        }
    }
    if (!candidate.parseError && validation.length > 0) {
        candidate.parseError = validation.join('；');
    }
    const meta = candidate.meta;

    const readCachedPatchText = async (patchName: string): Promise<string | null> => {
        const key = `${candidate.id}/${patchName}`;
        if (patchBytesCache.has(key)) {
            const bytes = patchBytesCache.get(key);
            return bytes ? bytes.toString('utf8') : null;
        }
        return activeSource.readPatchText(month, slug, patchName);
    };

    let selection: IssueSelection | undefined;
    let option: RepairOption | undefined;
    let patchEntry: PatchEntry | undefined;
    let patchText = '';
    let patchStats: PatchStats = EMPTY_STATS;
    let patchPaths: string[] = [];

    if (!candidate.parseError) {
        const resolved = resolveOptionSelection(meta, requestedSelection);
        if (resolved) {
            selection = resolved.selection;
            option = resolved.option;
            patchEntry = resolved.patch;
            const text = await readCachedPatchText(patchEntry.patch);
            if (text !== null) {
                patchText = text;
                const parsed = parsePatch(text);
                patchStats = parsed.stats;
                patchPaths = parsed.paths;
            }
        }
    }

    const revisionStats: CandidateDetail['revisionStats'] = {};
    for (const entry of meta.patches) {
        const text = await readCachedPatchText(entry.patch);
        revisionStats[String(entry.id)] = {
            patch: entry.patch,
            baseRevision: entry.baseRevision,
            optionId: entry.optionId,
            author: entry.author,
            stats: text !== null ? parsePatch(text).stats : null,
        };
    }

    const activeBase = patchEntry?.baseRevision || meta.baseRevision;
    let isBaseBehind = false;
    if (currentBase && activeBase && activeBase !== currentBase) {
        isBaseBehind = isBehind ? await isBehind(activeBase, currentBase) : true;
    }

    return {
        candidate,
        ...(isLocal ? { local: true } : {}),
        ...(selection ? { selection } : {}),
        ...(option ? { option } : {}),
        ...(patchEntry ? { patchEntry } : {}),
        currentBase,
        isBaseBehind,
        patchText,
        patchStats,
        patchPaths,
        comments: [...meta.comments],
        validation,
        revisionStats,
    };
}
