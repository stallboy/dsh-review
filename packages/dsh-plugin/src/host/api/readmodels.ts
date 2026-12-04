/**
 * 只读接口处理器（SPEC §6.2）：/health /queue /candidate /patch /diff /reviewers /audits /findings。
 * - 复用 `runIsolatedPatchCheck()`，根治 `mkdtemp` 失败回退磁盘路径污染共享预检的缺陷；
 * - 统一 `formatAuditLeaseSummary()` 投影，修复 `close()` 漏清 `inflightChecks`，消除 `/queue` 重复 `loadCandidate` 读盘。
 */

import path from 'node:path';
import { filterFindingViews, isPatchClosedResolution } from '@dsh-review/protocol';
import type { BlockingLease } from '../audit/lifecycle.js';
import { buildFindingView, isPatchBanned, resolveOptionSelection } from '../domain/issue-review.js';
import { parsePatch } from '../domain/patch.js';
import { loadReviewers } from '../domain/reviewers.js';
import {
    ApiError,
    type ApprovalCommitLookup,
    type OptionPatchCheck,
    type ReviewCandidate,
} from '../domain/types.js';
import { AuditArchive } from '../store/audit-archive.js';
import { emptyStatusCounts } from '../store/index.js';
import type { SharedCandidateSource } from '../store/shared-facts.js';
import {
    APP_VERSION,
    filterFrom,
    idFrom,
    runIsolatedPatchCheck,
    sendJson,
    sharedViewFor,
    type ApiHost,
    type ApiRequest,
    type ApiResponse,
    type Runtime,
} from './context.js';

function formatAuditLeaseSummary(lease: BlockingLease) {
    return {
        auditId: lease.auditId,
        state: lease.state,
        trigger: lease.trigger,
        createdAt: lease.createdAt,
        owner: lease.owner,
        baseRevision: lease.baseRevision,
        targetPath: lease.targetPath,
        ...(lease.sessionId ? { sessionId: lease.sessionId } : {}),
        ...(lease.commitOutcomeUnknown ? { commitOutcomeUnknown: true } : {}),
        ...(lease.autoFix !== undefined ? { autoFix: lease.autoFix } : {}),
        ...(lease.phase ? { phase: lease.phase } : {}),
    };
}

/**
 * 内存只读缓存（不落盘）：
 * 1) patchCheck 按 (root, candidateId, recordRevision, optionId, patchId, base) 独立缓存；
 * 2) approvalCommit 按 (root, candidateId, snapshotKey, approvalKey) 独立缓存。
 */
export class ReadModelCaches {
    private readonly patchChecks = new Map<string, OptionPatchCheck>();
    private readonly inflightChecks = new Set<string>();
    private readonly approvalCommits = new Map<string, ApprovalCommitLookup>();
    private readonly shutdown = new AbortController();
    private readonly pendingQueue: Array<() => void> = [];
    private activeChecks = 0;
    private readonly maxConcurrentChecks = 4;

    close(): void {
        this.shutdown.abort();
        this.pendingQueue.length = 0;
        this.inflightChecks.clear();
    }

    private drainQueue(): void {
        while (
            !this.shutdown.signal.aborted &&
            this.activeChecks < this.maxConcurrentChecks &&
            this.pendingQueue.length > 0
        ) {
            const next = this.pendingQueue.shift();
            next?.();
        }
    }

    private patchKey(
        root: string,
        id: string,
        recordRevision: number,
        optionId: string,
        patchId: number,
        base: string,
    ): string {
        return `${root}\0${id}\0${String(recordRevision)}\0${optionId}\0${String(patchId)}\0${base}`;
    }

    getPatchCheck(
        root: string,
        id: string,
        recordRevision: number,
        optionId: string,
        patchId: number,
        base: string,
    ): OptionPatchCheck | undefined {
        return this.patchChecks.get(
            this.patchKey(root, id, recordRevision, optionId, patchId, base),
        );
    }

    setPatchCheck(root: string, id: string, recordRevision: number, check: OptionPatchCheck): void {
        const key = this.patchKey(
            root,
            id,
            recordRevision,
            check.optionId,
            check.patchId,
            check.checkedBase,
        );
        if (this.patchChecks.size > 2000) this.patchChecks.clear();
        this.patchChecks.set(key, check);
    }

    schedulePatchCheck(params: {
        runtime: Runtime;
        candidateId: string;
        recordRevision: number;
        optionId: string;
        patchId: number;
        patchFile: string;
        base: string;
        source?: SharedCandidateSource;
    }): void {
        if (this.shutdown.signal.aborted) return;
        const key = this.patchKey(
            params.runtime.root,
            params.candidateId,
            params.recordRevision,
            params.optionId,
            params.patchId,
            params.base,
        );
        if (this.patchChecks.has(key) || this.inflightChecks.has(key)) return;
        this.inflightChecks.add(key);

        const run = () => {
            if (this.shutdown.signal.aborted) {
                this.inflightChecks.delete(key);
                return;
            }
            this.activeChecks += 1;
            void (async () => {
                try {
                    const check = await runIsolatedPatchCheck({
                        ...params,
                        signal: this.shutdown.signal,
                    });
                    if (check && !this.shutdown.signal.aborted) {
                        this.setPatchCheck(
                            params.runtime.root,
                            params.candidateId,
                            params.recordRevision,
                            check,
                        );
                    }
                } finally {
                    this.inflightChecks.delete(key);
                    this.activeChecks -= 1;
                    this.drainQueue();
                }
            })();
        };

        if (this.activeChecks < this.maxConcurrentChecks) {
            setImmediate(run);
        } else {
            this.pendingQueue.push(run);
        }
    }

    async resolveApprovalCommit(
        runtime: Runtime,
        candidate: ReviewCandidate,
        snapshotKey: string | null,
        source?: SharedCandidateSource,
    ): Promise<ApprovalCommitLookup | undefined> {
        if (
            candidate.meta.status !== 'closed' ||
            !isPatchClosedResolution(candidate.meta.resolution) ||
            !candidate.meta.approval
        ) {
            return undefined;
        }
        const approval = candidate.meta.approval;
        const cacheKey = [
            runtime.root,
            candidate.id,
            snapshotKey ?? 'live',
            approval.mode ?? 'human',
            approval.optionId,
            String(approval.patchId),
            String(approval.recordRevision),
            approval.patchSha256,
            String(approval.repairAttemptId),
            approval.baseRevision,
            approval.approvedAt,
        ].join('\0');
        const cached = this.approvalCommits.get(cacheKey);
        if (cached) return cached;

        const patchPaths = candidate.meta.patches.map(
            (p) => `.ai-review/${candidate.id}/${p.patch}`,
        );
        const approvedEntry = candidate.meta.patches.find(
            (p) => p.id === approval.patchId && p.optionId === approval.optionId,
        );
        const approvedPatchText = approvedEntry
            ? await runtime.store
                  .readPatch(candidate.id, approvedEntry.patch, source)
                  .catch(() => null)
            : null;
        const approvedPatchPaths = approvedPatchText
            ? parsePatch(approvedPatchText).paths
            : undefined;
        const lookup = await runtime.vcs
            .deriveApprovalCommit({
                reviewPath: `.ai-review/${candidate.id}/review.md`,
                patchPaths,
                targetFiles: candidate.meta.targetFiles,
                ...(approvedPatchPaths && approvedPatchPaths.length > 0
                    ? { approvedPatchPaths }
                    : {}),
                approval,
            })
            .catch(
                (error: unknown): ApprovalCommitLookup => ({
                    revision: null,
                    lookup: 'unknown',
                    diagnostic: error instanceof Error ? error.message : String(error),
                }),
            );
        if (this.approvalCommits.size > 1000) this.approvalCommits.clear();
        this.approvalCommits.set(cacheKey, lookup);
        return lookup;
    }
}

async function businessBehindChecker(
    runtime: Runtime,
): Promise<(fromBase: string, currentBase: string) => Promise<boolean>> {
    const memo = new Map<string, boolean>();
    return async (fromBase: string, currentBase: string): Promise<boolean> => {
        if (fromBase === currentBase) return false;
        const key = `${fromBase}..${currentBase}`;
        const cached = memo.get(key);
        if (cached !== undefined) return cached;
        const changed = await runtime.vcs
            .businessChangesBetween(fromBase, currentBase)
            .catch(() => null);
        const behind = changed === null ? true : changed.length > 0;
        memo.set(key, behind);
        return behind;
    };
}

export async function handleHealth(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const settings = host.currentSettings();
    await host.auditLifecycle.expireOverdue().catch(() => undefined);
    try {
        const runtime = await host.runtimeFor(url);
        const view = await sharedViewFor(runtime);
        const currentBase = await runtime.vcs.getCurrentBase();
        const owner = await host.ownerFor(runtime.root);
        const counts = await runtime.store.listStatusCounts(undefined, view?.source);
        const reviewers = await loadReviewers(runtime.root, view?.source).catch(() => null);
        const lease = host.auditLifecycle.blockingLeaseFor(runtime.root);
        const recoveryBlocker = host.recoveryStore.blockerFor(runtime.root);
        const diagnostics = [
            ...host.configErrorsFor(runtime.root),
            ...(reviewers && !reviewers.valid ? reviewers.errors : []),
            ...(lease ? [`审查租约阻塞中：${lease.auditId}（${lease.state}）`] : []),
            ...(recoveryBlocker
                ? [`仓库待恢复阻塞（${recoveryBlocker.reason}）：${recoveryBlocker.detail}`]
                : []),
        ];
        sendJson(res, 200, {
            app: 'dsh-code-review',
            version: APP_VERSION,
            configured: true,
            repoRoot: runtime.root,
            owner,
            vcsType: runtime.vcsType,
            currentBase,
            diagnostics,
            counts,
            ...(lease ? { auditLease: formatAuditLeaseSummary(lease) } : {}),
            ...(recoveryBlocker ? { recoveryBlocker } : {}),
        });
    } catch (error) {
        if (error instanceof ApiError && error.status !== 412) throw error;
        sendJson(res, 200, {
            app: 'dsh-code-review',
            version: APP_VERSION,
            configured: false,
            repoRoot: settings.repoRoot,
            owner: settings.owner,
            vcsType: host.detectedVcsTypeFor(settings.repoRoot || undefined),
            currentBase: null,
            diagnostics: [...host.configErrorsFor(settings.repoRoot || undefined)],
            counts: emptyStatusCounts(),
        });
    }
}

export async function handleQueue(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
    caches: ReadModelCaches,
): Promise<void> {
    const settings = host.currentSettings();
    await host.auditLifecycle.expireOverdue().catch(() => undefined);
    let runtime: Runtime;
    try {
        runtime = await host.runtimeFor(url);
    } catch (error) {
        if (error instanceof ApiError && error.status !== 412) throw error;
        sendJson(res, 200, {
            configured: false,
            items: [],
            errors: [...host.configErrorsFor(settings.repoRoot || undefined)],
            currentBase: null,
            counts: emptyStatusCounts(),
            owner: settings.owner,
            me: settings.owner,
            repoRoot: settings.repoRoot,
        });
        return;
    }

    const me = await host.ownerFor(runtime.root);
    const ownerParam = url.searchParams.has('owner') ? (url.searchParams.get('owner') ?? '') : me;
    const filter = filterFrom(url, ownerParam);
    const view = await sharedViewFor(runtime);
    const currentBase = await runtime.vcs.getCurrentBase();
    const isBehind = await businessBehindChecker(runtime);

    const { items, errors, counts, candidatesById } = await runtime.store.list(
        filter,
        currentBase,
        isBehind,
        Date.now(),
        view?.source,
        view?.source,
    );

    for (const item of items) {
        if (item.local || item.health === 'broken') continue;
        if (item.status === 'closed' && isPatchClosedResolution(item.resolution)) {
            const loaded = candidatesById?.get(item.id) ?? null;
            if (loaded && !loaded.parseError) {
                const derived = await caches.resolveApprovalCommit(
                    runtime,
                    loaded,
                    view?.snapshot ?? null,
                    view?.source,
                );
                if (derived) {
                    if (derived.revision) item.approvalCommitRevision = derived.revision;
                    item.approvalCommitLookup = derived.lookup;
                }
            }
        }
        if (currentBase && item.options.length > 0 && item.status === 'open') {
            for (const opt of item.options) {
                const cached = caches.getPatchCheck(
                    runtime.root,
                    item.id,
                    item.recordRevision,
                    opt.id,
                    opt.currentPatch,
                    currentBase,
                );
                if (cached) {
                    opt.patchCheck = cached;
                } else {
                    opt.patchCheck = {
                        optionId: opt.id,
                        patchId: opt.currentPatch,
                        state: 'unknown',
                        checkedBase: currentBase,
                        checkedAt: new Date().toISOString(),
                    };
                    const patchFile = `${String(opt.currentPatch).padStart(3, '0')}.patch`;
                    caches.schedulePatchCheck({
                        runtime,
                        candidateId: item.id,
                        recordRevision: item.recordRevision,
                        optionId: opt.id,
                        patchId: opt.currentPatch,
                        patchFile,
                        base: currentBase,
                        ...(view?.source ? { source: view.source } : {}),
                    });
                }
            }
            if (item.options[0]?.patchCheck) {
                item.patchCheck = item.options[0].patchCheck;
            }
        }
    }

    const lease = host.auditLifecycle.blockingLeaseFor(runtime.root);
    sendJson(res, 200, {
        configured: true,
        items,
        errors,
        currentBase,
        counts,
        owner: ownerParam,
        me,
        repoRoot: runtime.root,
        ...(lease ? { auditLease: formatAuditLeaseSummary(lease) } : {}),
    });
}

export async function handleCandidate(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
    caches: ReadModelCaches,
): Promise<void> {
    const id = idFrom(url);
    const optionId = url.searchParams.get('optionId')?.trim() || undefined;
    const rawPatchId = url.searchParams.get('patchId')?.trim();
    const patchId = rawPatchId ? Number(rawPatchId) : undefined;
    if (rawPatchId && (!Number.isInteger(patchId) || (patchId ?? 0) <= 0)) {
        throw new ApiError(400, 'bad_request', 'patchId 必须是正整数');
    }

    const runtime = await host.runtimeFor(url);
    const me = await host.ownerFor(runtime.root);
    const view = await sharedViewFor(runtime);
    const currentBase = await runtime.vcs.getCurrentBase();
    const isBehind = await businessBehindChecker(runtime);

    const detail = await runtime.store.get(
        id,
        currentBase,
        view?.source,
        isBehind,
        optionId || patchId !== undefined
            ? { ...(optionId ? { optionId } : {}), ...(patchId !== undefined ? { patchId } : {}) }
            : undefined,
    );

    let patchCheck: OptionPatchCheck | undefined;
    if (!detail.candidate.parseError && detail.selection && detail.patchEntry && currentBase) {
        patchCheck = caches.getPatchCheck(
            runtime.root,
            id,
            detail.candidate.meta.recordRevision,
            detail.selection.optionId,
            detail.selection.patchId,
            currentBase,
        );
        if (!patchCheck) {
            const computed = await runIsolatedPatchCheck({
                runtime,
                candidateId: id,
                optionId: detail.selection.optionId,
                patchId: detail.selection.patchId,
                patchFile: detail.patchEntry.patch,
                base: currentBase,
                ...(view?.source ? { source: view.source } : {}),
            });
            patchCheck = computed ?? {
                optionId: detail.selection.optionId,
                patchId: detail.selection.patchId,
                state: 'unknown',
                checkedBase: currentBase,
                checkedAt: new Date().toISOString(),
            };
            caches.setPatchCheck(
                runtime.root,
                id,
                detail.candidate.meta.recordRevision,
                patchCheck,
            );
        }
    }

    const derived = !detail.candidate.parseError
        ? await caches.resolveApprovalCommit(
              runtime,
              detail.candidate,
              view?.snapshot ?? null,
              view?.source,
          )
        : undefined;

    const canAct =
        !detail.candidate.parseError && !detail.local && detail.candidate.meta.owner === me;
    const finding = !detail.candidate.parseError ? buildFindingView(detail.candidate) : undefined;
    const selectedPatchBanned =
        !detail.candidate.parseError && detail.selection
            ? isPatchBanned(
                  detail.candidate.meta,
                  detail.selection.optionId,
                  detail.selection.patchId,
              )
            : false;

    sendJson(res, 200, {
        candidate: detail.candidate,
        ...(detail.selection ? { selection: detail.selection } : {}),
        ...(detail.option ? { selectedOption: detail.option } : {}),
        ...(detail.patchEntry ? { selectedPatch: detail.patchEntry } : {}),
        selectedPatchBanned,
        ...(finding ? { finding } : {}),
        currentBase: detail.currentBase,
        isBaseBehind: detail.isBaseBehind,
        ...(patchCheck ? { patchCheck } : {}),
        ...(derived?.revision ? { approvalCommitRevision: derived.revision } : {}),
        ...(derived ? { approvalCommitLookup: derived.lookup } : {}),
        patchText: detail.patchText,
        patchStats: detail.patchStats,
        patchPaths: detail.patchPaths,
        comments: detail.comments,
        validation: detail.validation,
        revisionStats: detail.revisionStats,
        ...(detail.local ? { local: true } : {}),
        canAct,
        me,
        jobs: host.jobManager.list(),
    });
}

export async function handlePatch(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const id = idFrom(url);
    const name = url.searchParams.get('name')?.trim() ?? '';
    if (!name) throw new ApiError(400, 'bad_request', '缺少补丁文件名 name');
    const runtime = await host.runtimeFor(url);
    const view = await sharedViewFor(runtime);
    const text = await runtime.store.readPatch(id, name, view?.source);
    sendJson(res, 200, { name, text });
}

export async function handleDiff(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const id = idFrom(url);
    const optionId = url.searchParams.get('optionId')?.trim() || undefined;
    const rawPatchId = url.searchParams.get('patchId')?.trim();
    const rawTo = url.searchParams.get('to')?.trim();
    const rawFrom = url.searchParams.get('from')?.trim();

    const runtime = await host.runtimeFor(url);
    const view = await sharedViewFor(runtime);
    const detail = await runtime.store.get(id, null, view?.source);
    if (detail.candidate.parseError) {
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    }
    const meta = detail.candidate.meta;

    const resolved = resolveOptionSelection(meta, optionId ? { optionId } : undefined);
    if (!resolved) {
        sendJson(res, 200, {
            mode: 'full',
            unifiedDiff: '',
            fromRevision: null,
            toRevision: 0,
            fromBase: null,
            toBase: meta.baseRevision,
            resolutionMode: null,
            notes: ['该问题为纯文字方案，无补丁差异。'],
        });
        return;
    }

    const targetOption = resolved.option;
    const toId = rawTo
        ? Number(rawTo)
        : rawPatchId
          ? Number(rawPatchId)
          : targetOption.currentPatch;
    if (!Number.isInteger(toId) || toId <= 0) {
        throw new ApiError(400, 'bad_request', 'to / patchId 必须是正整数');
    }
    const toEntry = meta.patches.find((p) => p.id === toId && p.optionId === targetOption.id);
    if (!toEntry) {
        throw new ApiError(404, 'not_found', `方案 ${targetOption.id} 不存在补丁 #${String(toId)}`);
    }

    const toText = await runtime.store.readPatch(id, toEntry.patch, view?.source);
    const fromId = rawFrom ? Number(rawFrom) : 0;
    if (rawFrom && (!Number.isInteger(fromId) || fromId < 0)) {
        throw new ApiError(400, 'bad_request', 'from 必须是非负整数');
    }

    if (!fromId || fromId === toId) {
        sendJson(res, 200, {
            mode: 'full',
            optionId: targetOption.id,
            unifiedDiff: toText,
            fromRevision: null,
            toRevision: toId,
            fromBase: null,
            toBase: toEntry.baseRevision,
            resolutionMode: null,
            notes: [],
        });
        return;
    }

    const fromEntry = meta.patches.find((p) => p.id === fromId && p.optionId === targetOption.id);
    if (!fromEntry) {
        throw new ApiError(
            404,
            'not_found',
            `方案 ${targetOption.id} 不存在对比基线补丁 #${String(fromId)}`,
        );
    }
    const fromText = await runtime.store.readPatch(id, fromEntry.patch, view?.source);
    const diff = await runtime.vcs.computeInterRevisionDiff({
        fromRevision: fromId,
        toRevision: toId,
        fromBase: fromEntry.baseRevision,
        toBase: toEntry.baseRevision,
        fromPatchPath: path.join(detail.candidate.dirPath, fromEntry.patch),
        toPatchPath: path.join(detail.candidate.dirPath, toEntry.patch),
        fromPatchText: fromText,
        toPatchText: toText,
    });
    sendJson(res, 200, { mode: 'incremental', optionId: targetOption.id, ...diff });
}

export async function handleReviewers(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const runtime = await host.runtimeFor(url);
    const view = await sharedViewFor(runtime);
    const config = await loadReviewers(runtime.root, view?.source);
    sendJson(res, 200, { config, valid: config.valid, errors: config.errors });
}

export async function handleAudits(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const runtime = await host.runtimeFor(url);
    const view = await sharedViewFor(runtime);
    const archive = new AuditArchive(runtime.root);
    const records = await archive.list(view?.source);
    const errors = records
        .filter((r): r is typeof r & { parseError: string } => Boolean(r.parseError))
        .map((r) => `${r.auditId}: ${r.parseError}`);
    const audits = records
        .filter((r) => !r.parseError)
        .map((r) => {
            const autoFixes = r.meta.autoFixes ?? [];
            const autoFixedCount = autoFixes.filter((item) => item.outcome === 'committed').length;
            return {
                auditId: r.auditId,
                createdAt: r.meta.createdAt,
                baseRevision: r.meta.baseRevision,
                scope: r.meta.scope,
                trigger: r.meta.trigger,
                previousAudit: r.meta.previousAudit,
                issues: r.meta.issues,
                issueCount: r.meta.issues.length,
                autoFix: r.meta.autoFix === true,
                autoFixes,
                autoFixedCount,
            };
        });
    sendJson(res, 200, { audits, errors });
}

export async function handleFindings(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const scope = url.searchParams.get('scope')?.trim() || '.';
    const statuses = url.searchParams.get('statuses')?.trim() || undefined;
    const paused = url.searchParams.get('paused')?.trim() || undefined;
    const verification = url.searchParams.get('verification')?.trim() || undefined;
    const resolution = url.searchParams.get('resolution')?.trim() || undefined;
    const owner = url.searchParams.get('owner')?.trim() || undefined;
    const text = url.searchParams.get('text')?.trim() || undefined;
    const findingId = url.searchParams.get('findingId')?.trim() || undefined;

    const runtime = await host.runtimeFor(url);
    const view = await sharedViewFor(runtime);
    const { candidates, errors } = await runtime.store.listSharedCandidates(view?.source);

    const allViews = candidates.filter((c) => !c.parseError).map((c) => buildFindingView(c));
    const findings = filterFindingViews(allViews, {
        scope,
        ...(statuses ? { statuses } : {}),
        ...(paused ? { paused } : {}),
        ...(verification ? { verification } : {}),
        ...(resolution ? { resolution } : {}),
        ...(owner ? { owner } : {}),
        ...(text ? { text } : {}),
        ...(findingId ? { findingId } : {}),
    }).sort(
        (a, b) =>
            (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
            a.id.localeCompare(b.id),
    );
    sendJson(res, 200, { findings, errors });
}
