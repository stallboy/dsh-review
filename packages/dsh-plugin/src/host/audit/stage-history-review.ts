/**
 * 阶段 0 历史清理与外部完成项独立复核（AC-MEMORY-01 / AC-CENTRAL-SCHEDULE-06 / I17 / I18 / I20）：
 * - 进度复用 `audit_prepare` 上报详细文本（不动跨端阶段白名单枚举）；
 * - 第一段纯代码轻量扫描 `review.md` YAML Frontmatter（跳过 `closed` 补丁字节与哈希，显式暴露 `brokenRecords[]`）；
 * - 第二段仅对待核验外部完成项（`human_takeover / awaiting`）派发历史复核子代理（0 项时零 AI 耗时），复用 `auditMode` 拆批、
 *   单阶段 ≤ 30% 时间配额上限、Headless 软时间片与 Host 基线源码行号核验；
 * - 确认仍存在的 `confirmed` 项同时写入 `state.verifiedExternal` 与 `state.verified`，供主流程后续出补丁或写方案。
 */

import type { AuditHistorySnapshot } from '../domain/audit-history.js';
import type { IssueFindingView } from '../domain/types.js';
import { scopeCovers } from '../store/audit-archive.js';
import { oneLine } from '../store/stage-artifacts.js';
import { renderAuditTemplate } from './prompts.js';
import { verifyArtifactList, verifyEvidenceList } from './stage-evidence.js';
import { AuditStopUnknown, type AuditExecutor } from './stage-runner.js';
import { planAutoRunnerCandidates, runStageWithAutoRouting } from './stage-runner-dispatch.js';
import {
    asObj,
    buildActionHint,
    ECONOMY_BATCH_STAGE_TIMEOUT_MS,
    HISTORY_REVIEW_SCHEMA,
    STAGE_MAX_TIMEOUT_MS,
    VERIFY_BATCH_LIMIT,
    type AuditStageState,
    type BatchStopReason,
    type VerifiedExternalReview,
} from './stage-state.js';

export interface HistoryReviewItemResult {
    findingId: string;
    verdict: VerifiedExternalReview['verdict'];
    reason: string;
    evidence: VerifiedExternalReview['evidence'];
    evidenceErrors: string[];
    artifacts: NonNullable<VerifiedExternalReview['artifacts']>;
    artifactErrors: string[];
}

function buildCompactOpenLedger(history: AuditHistorySnapshot): Array<Record<string, unknown>> {
    return history.activeForOrchestrator
        .filter((item) => !(item.status === 'human_takeover' && item.verification === 'awaiting'))
        .map((item) => ({
            id: item.id,
            findingId: item.findingId,
            title: item.title,
            module: item.module,
            priority: item.priority,
            status: item.status,
            pause: item.pause,
            verification: item.verification,
            targetFiles: item.targetFiles,
        }));
}

function resolveAwaitingNavigation(
    history: AuditHistorySnapshot,
    view: IssueFindingView,
): { path: string; line: number } {
    const candidate = history.byFindingId.get(view.findingId) ?? history.byDirId.get(view.id);
    const lastEvidence = candidate?.meta.observations.at(-1)?.evidence[0];
    return {
        path: lastEvidence?.path ?? view.targetFiles[0] ?? '',
        line: lastEvidence?.line ?? 1,
    };
}

export async function runHistoryReviewStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    remainingMs: number;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
    explicitRunner?: AuditExecutor;
}): Promise<unknown> {
    const { state, task, remainingMs, signal, getHistory, explicitRunner } = params;
    const scanOnly = task['scanOnly'] === true;

    const history = await getHistory();
    state.historyQueryCount += 1;

    const openAndPaused = buildCompactOpenLedger(history);
    const effectiveIgnored = history.effectiveIgnored;
    const brokenRecords = history.brokenRecords;
    const awaitingAll = history.awaitingVerification;

    const summaryCounts = history.summary.counts;
    const prepareText = `历史清理扫描完成（开放 ${String(summaryCounts.open)} / 暂停 ${String(summaryCounts.paused)} / 待核验 ${String(awaitingAll.length)} / 有效不管 ${String(effectiveIgnored.length)} / 损坏 ${String(brokenRecords.length)}）`;
    state.emitLog(prepareText, {
        open: summaryCounts.open,
        paused: summaryCounts.paused,
        awaiting: awaitingAll.length,
        effectiveIgnored: effectiveIgnored.length,
        broken: brokenRecords.length,
    });
    state.reportStage('audit_prepare', 'running', prepareText);

    const pendingAwaiting = scanOnly
        ? []
        : awaitingAll.filter((item) => !state.verifiedExternal.has(item.findingId));

    if (pendingAwaiting.length === 0) {
        if (!scanOnly) state.historyReviewCompleted = true;
        await state.persist();
        const clock = state.buildClock();
        const actionHint = buildActionHint(clock);
        return {
            ok: true,
            stage: 'history_review',
            subagentSkipped: true,
            brokenRecords,
            effectiveIgnored,
            openAndPaused,
            awaitingResults: [...state.verifiedExternal.values()],
            skippedIds: [],
            quotaTruncatedIds: [],
            executorsUsed: [],
            clock,
            ...(actionHint ? { actionHint } : {}),
        };
    }

    const stageStartedAt = Date.now();
    const initialElapsedMs = state.historyReviewElapsedMs;
    const quotaMs = Math.min(remainingMs + initialElapsedMs, state.historyReviewBudgetMs);
    const batchSize = state.auditMode === 'economy' ? VERIFY_BATCH_LIMIT.economy : 1;
    const batches: IssueFindingView[][] = [];
    for (let i = 0; i < pendingAwaiting.length; i += batchSize) {
        batches.push(pendingAwaiting.slice(i, i + batchSize));
    }

    const completedResults: HistoryReviewItemResult[] = [];
    const skippedIds: string[] = [];
    const quotaTruncatedIds: string[] = [];
    const executorsUsed = new Set<AuditExecutor>();
    const degradedNotes: string[] = [];
    let stopReason: BatchStopReason | undefined;

    for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
        const batch = batches[bIdx] ?? [];
        const remainingItems = batches.slice(bIdx).flat();

        if (signal.aborted) {
            stopReason = 'aborted';
            for (const item of remainingItems) skippedIds.push(item.findingId);
            break;
        }
        const callElapsedMs = Date.now() - stageStartedAt;
        const totalHistoryElapsedMs = initialElapsedMs + callElapsedMs;
        state.historyReviewElapsedMs = totalHistoryElapsedMs;
        const leftQuotaMs = quotaMs - totalHistoryElapsedMs;
        const leftTotalMs = Math.max(0, Date.parse(state.options.deadlineAt) - Date.now());
        if (leftTotalMs <= 10_000) {
            stopReason = 'deadline';
            for (const item of remainingItems) {
                quotaTruncatedIds.push(item.findingId);
                skippedIds.push(item.findingId);
                state.attemptedExternalVerifications.add(item.findingId);
                state.verifiedExternal.set(item.findingId, {
                    findingId: item.findingId,
                    verdict: 'unverified',
                    reason: '本轮总时间预算耗尽，待核验外部完成项留待下轮核验',
                    evidence: [],
                    executor: 'dsh-subagent',
                });
            }
            state.historyReviewTruncated = true;
            break;
        }
        if ((bIdx > 0 || initialElapsedMs > 0) && leftQuotaMs <= 15_000) {
            stopReason = 'history_quota';
            for (const item of remainingItems) {
                quotaTruncatedIds.push(item.findingId);
                skippedIds.push(item.findingId);
                state.attemptedExternalVerifications.add(item.findingId);
                state.verifiedExternal.set(item.findingId, {
                    findingId: item.findingId,
                    verdict: 'unverified',
                    reason: '阶段 0 历史核验达到时间配额上限（≤ 30% 总预算），留待下轮核验以保障全仓初审',
                    evidence: [],
                    executor: 'dsh-subagent',
                });
            }
            state.historyReviewTruncated = true;
            break;
        }
        if (
            state.options.isHeadlessChannel &&
            bIdx > 0 &&
            callElapsedMs >= state.headlessSliceSoftLimitMs
        ) {
            stopReason = 'slice_budget';
            for (const item of remainingItems) skippedIds.push(item.findingId);
            break;
        }

        const route = planAutoRunnerCandidates(state, {
            ...(explicitRunner ? { explicitRunner } : {}),
        });
        if (route.circuitShortCircuit || route.candidates.length === 0) {
            stopReason = 'all_runners_unavailable';
            for (const item of remainingItems) {
                skippedIds.push(item.findingId);
                state.attemptedExternalVerifications.add(item.findingId);
                state.verifiedExternal.set(item.findingId, {
                    findingId: item.findingId,
                    verdict: 'unverified',
                    reason: route.circuitShortCircuit?.diagnostic ?? '无可用阶段执行器',
                    evidence: [],
                    executor: 'dsh-subagent',
                });
            }
            break;
        }

        const taskId = `history-review-${String(++state.taskSeq)}`;
        state.reportStage(
            'audit_prepare',
            'running',
            `正在核验外部完成项 ${taskId}（本批 ${String(batch.length)} 条，已完成 ${String(completedResults.length)}/${String(pendingAwaiting.length)}）`,
        );

        const promptItems = batch.map((view) => {
            const nav = resolveAwaitingNavigation(history, view);
            return {
                findingId: view.findingId,
                title: view.title,
                summary: view.summary,
                navigation: nav,
                repairHints: view.repairHints.slice(-5),
            };
        });
        const prompt = await renderAuditTemplate('history_review', {
            auditId: state.options.auditId,
            baseRevision: state.options.baseRevision,
            scope: state.options.scope || '.',
            vcsType: state.options.vcs.type,
            taskId,
            items: promptItems,
        });

        let outcome: Awaited<ReturnType<typeof runStageWithAutoRouting>>;
        try {
            outcome = await runStageWithAutoRouting({
                state,
                stage: 'history_review',
                route,
                remainingMs: Math.min(leftTotalMs, Math.max(10_000, leftQuotaMs)),
                taskId,
                prompt,
                schema: HISTORY_REVIEW_SCHEMA,
                signal,
                timeoutOverrideMs:
                    state.auditMode === 'economy'
                        ? ECONOMY_BATCH_STAGE_TIMEOUT_MS.history_review
                        : STAGE_MAX_TIMEOUT_MS.history_review,
            });
        } catch (error) {
            if (error instanceof AuditStopUnknown) throw error;
            for (const item of batch) {
                state.attemptedExternalVerifications.add(item.findingId);
                skippedIds.push(item.findingId);
            }
            state.stageFailures += 1;
            await state.persist();
            throw error;
        }

        state.historyReviewElapsedMs = initialElapsedMs + (Date.now() - stageStartedAt);

        if (!outcome.ok) {
            state.stageFailures += 1;
            const diagReason =
                outcome.diagnostic ?? `阶段 0 历史核验执行失败（${outcome.reason ?? 'unknown'}）`;
            if (outcome.reason === 'aborted') {
                stopReason = 'aborted';
                for (const item of batch) {
                    state.attemptedExternalVerifications.add(item.findingId);
                    skippedIds.push(item.findingId);
                }
                for (const rest of batches.slice(bIdx + 1).flat()) skippedIds.push(rest.findingId);
                await state.persist();
                break;
            }
            if (outcome.reason === 'unavailable' || outcome.reason === 'auth') {
                stopReason = 'all_runners_unavailable';
                for (const item of remainingItems) {
                    skippedIds.push(item.findingId);
                    state.attemptedExternalVerifications.add(item.findingId);
                    state.verifiedExternal.set(item.findingId, {
                        findingId: item.findingId,
                        verdict: 'unverified',
                        reason: diagReason,
                        evidence: [],
                        executor: 'dsh-subagent',
                    });
                }
                await state.persist();
                break;
            }
            for (const item of batch) {
                state.attemptedExternalVerifications.add(item.findingId);
                skippedIds.push(item.findingId);
                state.verifiedExternal.set(item.findingId, {
                    findingId: item.findingId,
                    verdict: 'unverified',
                    reason: diagReason,
                    evidence: [],
                    executor: 'dsh-subagent',
                });
            }
            await state.persist();
            continue;
        }

        const usedExecutor = outcome.executorUsed ?? route.candidates[0] ?? 'dsh-subagent';
        executorsUsed.add(usedExecutor);
        if (outcome.degradedFrom) {
            degradedNotes.push(
                `${outcome.degradedFrom} -> ${usedExecutor}${outcome.degradedReason ? ` (${outcome.degradedReason})` : ''}`,
            );
        }

        const data = asObj(outcome.output, 'history_review.output');
        const rawResults = Array.isArray(data['results']) ? data['results'] : [];
        const byFinding = new Map<string, Record<string, unknown>>();
        for (const rawRes of rawResults) {
            if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) continue;
            const rec = rawRes as Record<string, unknown>;
            const fid = typeof rec['findingId'] === 'string' ? rec['findingId'].trim() : '';
            if (fid) byFinding.set(fid, rec);
        }

        for (const item of batch) {
            state.attemptedExternalVerifications.add(item.findingId);
            const rec = byFinding.get(item.findingId);
            if (!rec) {
                skippedIds.push(item.findingId);
                continue;
            }
            const rawVerdict = rec['verdict'];
            const reason = oneLine(String(rec['reason'] ?? ''));
            const [checked, checkedArtifacts] = await Promise.all([
                verifyEvidenceList(state.options.vcs, state.options.baseRevision, rec['evidence']),
                verifyArtifactList(state.options.root, state.options.auditId, rec['artifacts']),
            ]);
            const evidenceInScope =
                checked.valid.length > 0 &&
                scopeCovers(
                    state.options.scope,
                    checked.valid.map((e) => e.path),
                );
            const mappedVerdict: VerifiedExternalReview['verdict'] =
                rawVerdict === 'resolved' || rawVerdict === 'refuted'
                    ? evidenceInScope
                        ? 'resolved'
                        : 'unverified'
                    : rawVerdict === 'confirmed'
                      ? evidenceInScope
                          ? 'confirmed'
                          : 'unverified'
                      : 'unverified';
            const extRecord: VerifiedExternalReview = {
                findingId: item.findingId,
                verdict: mappedVerdict,
                reason:
                    checked.errors.length > 0
                        ? `${reason}（证据校验提示：${checked.errors.join('；')}）`
                        : reason || '独立核验完成',
                evidence: checked.valid,
                ...(checkedArtifacts.valid.length > 0 ? { artifacts: checkedArtifacts.valid } : {}),
                executor: usedExecutor,
            };
            state.verifiedExternal.set(item.findingId, extRecord);
            if (mappedVerdict === 'confirmed') {
                state.verified.set(item.findingId, {
                    subjectId: item.findingId,
                    verdict: 'confirmed',
                    reason: extRecord.reason,
                    evidence: extRecord.evidence,
                    ...(extRecord.artifacts ? { artifacts: extRecord.artifacts } : {}),
                    executor: extRecord.executor,
                });
            }
            completedResults.push({
                findingId: item.findingId,
                verdict: extRecord.verdict,
                reason: extRecord.reason,
                evidence: extRecord.evidence,
                evidenceErrors: checked.errors,
                artifacts: checkedArtifacts.valid,
                artifactErrors: checkedArtifacts.errors,
            });
        }
        await state.persist();
    }

    if (stopReason !== 'slice_budget') {
        state.historyReviewCompleted = true;
    }
    await state.persist();

    const clock = state.buildClock();
    const actionHint = buildActionHint(clock, stopReason, skippedIds.length);
    return {
        ok: true,
        stage: 'history_review',
        subagentSkipped: false,
        brokenRecords,
        effectiveIgnored,
        openAndPaused,
        completedResults,
        skippedIds,
        quotaTruncatedIds,
        ...(stopReason ? { stopReason } : {}),
        executorsUsed: [...executorsUsed],
        ...(degradedNotes.length > 0 ? { degraded: degradedNotes } : {}),
        clock,
        ...(actionHint ? { actionHint } : {}),
    };
}
