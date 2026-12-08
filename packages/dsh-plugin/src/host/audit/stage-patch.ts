/**
 * 阶段 3 方案与补丁生成（auditPatch）处理器（AC-PATCH-01 / AC-HARNESS-READ / I14 / I18）：
 * - 总调度按风险排序提交扁平 `items[]`（仅传 ID 引用与增量决策，支持可选 `findingId` / `optionId` / `approach`）；
 * - 逐条执行前置校验（单条 `allowedPaths`/`gateCommands` 错误仅拒收该条，绝不打回同批其余合法项）；
 * - Host 内部按 `auditMode` 保序自动拆批（`economy` ≤ 10，`deep` 严格逐条），统一 `items[]` 提示词零双份序列化；
 * - 每批即时落盘，撞 8m 补丁截断窗、死线收缩窗、熔断或 Headless 软时间片优雅返回 `{ completedResults, skippedIds, stopReason, clock, actionHint }`。
 */

import { realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import type { AuditHistorySnapshot } from '../domain/audit-history.js';
import { lintGateCommandsStatic } from '../domain/gate-command-lint.js';
import { FINDING_ID_PATTERN, OPTION_ID_PATTERN } from '../domain/invariants.js';
import type { PublishedPatchProposal } from '../domain/issue-publication.js';
import { bannedOptionPatches, computeRetiredOptionIds } from '../domain/issue-review.js';
import { isAiReviewPath, parsePatch } from '../domain/patch.js';
import type { AuditType, HumanDecision } from '../domain/types.js';
import { isPathInsideDir } from '../runtime/paths.js';
import { auditFiles } from '../store/audit-files.js';
import { AUDIT_TYPES } from '../store/frontmatter.js';
import {
    createArtifactDirectory,
    oneLine,
    validSourcePath,
    withinScope,
} from '../store/stage-artifacts.js';
import { renderAuditTemplate } from './prompts.js';
import { AuditStopUnknown, type AuditExecutor } from './stage-runner.js';
import { planAutoRunnerCandidates, runStageWithAutoRouting } from './stage-runner-dispatch.js';
import {
    asObj,
    asStrArray,
    buildActionHint,
    ECONOMY_BATCH_STAGE_TIMEOUT_MS,
    PATCH_BATCH_LIMIT,
    PATCH_BATCH_SCHEMA,
    PATCH_CUTOFF_MS,
    STAGE_MAX_TIMEOUT_MS,
    type AuditStageState,
    type BatchStopReason,
    type PreparedPatchSpec,
} from './stage-state.js';

async function preparePatchSpec(
    state: AuditStageState,
    rawTask: Record<string, unknown>,
    history: AuditHistorySnapshot,
    fieldPrefix: string,
): Promise<PreparedPatchSpec> {
    const subjectId = typeof rawTask['subjectId'] === 'string' ? rawTask['subjectId'].trim() : '';
    const verified = state.verified.get(subjectId);
    if (verified?.verdict !== 'confirmed') {
        throw new Error(`${fieldPrefix}.subjectId 必须先经独立复核确认（confirmed）：${subjectId}`);
    }
    const auditType =
        typeof rawTask['auditType'] === 'string'
            ? (rawTask['auditType'].trim() as AuditType)
            : 'bugfix';
    if (!AUDIT_TYPES.includes(auditType)) {
        throw new Error(`${fieldPrefix}.auditType 非法：${auditType}`);
    }
    const allowedPaths = asStrArray(rawTask['allowedPaths'], `${fieldPrefix}.allowedPaths`);
    if (
        allowedPaths.length === 0 ||
        allowedPaths.some((p) => !validSourcePath(p) || !withinScope(state.options.scope, p))
    ) {
        throw new Error(`${fieldPrefix}.allowedPaths 必须是非空且位于审查范围内的合法业务路径`);
    }
    const checks = await Promise.all(
        allowedPaths.map(async (p) => {
            const text = await state.options.vcs
                .readFileAt(state.options.baseRevision, p)
                .catch(() => null);
            return { path: p, exists: text !== null };
        }),
    );
    const existingPaths = checks.filter((c) => c.exists).map((c) => c.path);
    const newPaths = checks.filter((c) => !c.exists).map((c) => c.path);
    if (existingPaths.length === 0) {
        throw new Error(
            `${fieldPrefix}.allowedPaths 中没有任何文件存在于审查基线 ${state.options.baseRevision}（${allowedPaths.join(', ')}），请先核实仓库真实源码与测试路径后再派发`,
        );
    }

    const gateCommands = asStrArray(rawTask['gateCommands'], `${fieldPrefix}.gateCommands`);
    if (gateCommands.length === 0) {
        throw new Error(`${fieldPrefix}.gateCommands 必须至少包含一条非空门禁命令`);
    }
    const gateLintIssues = await lintGateCommandsStatic(
        state.options.root,
        gateCommands,
        allowedPaths,
    );
    if (gateLintIssues.length > 0) {
        throw new Error(
            `${fieldPrefix}.gateCommands 静态预检未通过（请核对仓库根目录及子包真实构建/测试脚本后重试）：${gateLintIssues.map((i) => i.message).join('；')}`,
        );
    }
    const acceptance = asStrArray(rawTask['acceptance'] ?? [], `${fieldPrefix}.acceptance`);
    const requestedFindingId =
        typeof rawTask['findingId'] === 'string' && rawTask['findingId'].trim()
            ? rawTask['findingId'].trim()
            : state.verifiedExternal.has(subjectId)
              ? subjectId
              : undefined;
    if (requestedFindingId && !FINDING_ID_PATTERN.test(requestedFindingId)) {
        throw new Error(`${fieldPrefix}.findingId 格式非法：${requestedFindingId}`);
    }
    const existing = requestedFindingId ? history.byFindingId.get(requestedFindingId) : undefined;
    if (existing?.meta.status === 'closed') {
        const fullClosedErrors = await state.options.store.validateFullCandidate(
            existing,
            state.options.source,
        );
        if (fullClosedErrors.length > 0) {
            throw new Error(
                `${fieldPrefix} 关联的已关闭问题 ${existing.id} 记录损坏，无法重开：${fullClosedErrors.join('；')}`,
            );
        }
    }
    const retiredSet = existing
        ? computeRetiredOptionIds(existing.meta, {
              reopeningClosed: existing.meta.status === 'closed',
          })
        : new Set<string>();
    const existingProposals = state.proposalsBySubject.get(subjectId) ?? [];
    if (existingProposals.length >= 2) {
        throw new Error(`问题 ${subjectId} 本轮已登记 2 个有效补丁方案，已达上限`);
    }
    const approach =
        typeof rawTask['approach'] === 'string' && rawTask['approach'].trim()
            ? rawTask['approach'].trim()
            : undefined;
    const suggestedOptionId =
        typeof rawTask['optionId'] === 'string' && rawTask['optionId'].trim()
            ? rawTask['optionId'].trim()
            : undefined;
    return {
        subjectId,
        verified,
        auditType,
        allowedPaths,
        existingPaths,
        newPaths,
        gateCommands,
        acceptance,
        ...(requestedFindingId ? { requestedFindingId } : {}),
        existing,
        retiredSet,
        ...(approach ? { approach } : {}),
        ...(suggestedOptionId ? { suggestedOptionId } : {}),
    };
}

function formatExistingIssueContext(spec: PreparedPatchSpec): Record<string, unknown> | null {
    if (!spec.existing) return null;
    return {
        id: spec.existing.id,
        findingId: spec.existing.meta.findingId,
        status: spec.existing.meta.status,
        pause: spec.existing.meta.pause,
        verification: spec.existing.meta.verification,
        guard: {
            expectedRevision: spec.existing.meta.recordRevision,
            expectedOwner: spec.existing.meta.owner,
            expectedUpdatedAt: spec.existing.meta.updatedAt,
        },
        optionIds: spec.existing.meta.options.map((o) => o.id),
        currentPatches: Object.fromEntries(
            spec.existing.meta.options.map((o) => [o.id, o.currentPatch]),
        ),
        retiredOptionIds: [...spec.retiredSet],
        bannedOptionPatches: [...bannedOptionPatches(spec.existing.meta)],
        recentFailedAttempts: spec.existing.meta.repairAttempts
            .filter((a) => a.result === 'verification_failed')
            .slice(-3)
            .map((a) => ({
                optionId: a.optionId,
                patchId: a.patchId,
                at: a.at,
                evidence: a.evidence.slice(0, 300),
            })),
    };
}

function normalizeProposalConfidence(raw: unknown): number {
    const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : 80;
    if (num <= 0) return 0;
    return num > 1 ? Math.min(1, num / 100) : num;
}

async function validateAndRegisterPatchOutput(
    state: AuditStageState,
    spec: PreparedPatchSpec,
    data: Record<string, unknown>,
    ctx: { realRoot: string; realArtifactAbs: string },
): Promise<
    | { ok: true; status: 'blocked'; reason: string; tradeoff: string }
    | {
          ok: true;
          status: 'ready';
          optionId: string;
          title: string;
          summary: string;
          tradeoff: string;
          confidence: number;
          humanDecisions: HumanDecision[];
          registeredCount: number;
          patchStats: ReturnType<typeof parsePatch>['stats'];
      }
    | { ok: false; reason: 'invalid_output'; diagnostic: string }
> {
    if (data['status'] === 'blocked') {
        return {
            ok: true,
            status: 'blocked',
            reason: oneLine(String(data['reason'] ?? '无法生成安全补丁')),
            tradeoff: oneLine(String(data['tradeoff'] ?? '')),
        };
    }

    const existingProposals = state.proposalsBySubject.get(spec.subjectId) ?? [];
    const optionId = typeof data['optionId'] === 'string' ? data['optionId'].trim() : '';
    if (!optionId || !OPTION_ID_PATTERN.test(optionId)) {
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: `patch 返回的 optionId 缺失或格式非法（须匹配 ^[a-z0-9][a-z0-9-]{0,63}$）：${optionId || '(空)'}；未占用方案名额，可修正重交`,
        };
    }
    if (spec.retiredSet.has(optionId)) {
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: `optionId（${optionId}）已在该问题的历史周期中退役，不得复用；未占用方案名额，请换用新 optionId 重交`,
        };
    }
    if (existingProposals.some((p) => p.proposal.optionId === optionId)) {
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: `同轮已登记过 optionId=${optionId} 的方案，互斥备选须使用不同 optionId；未占用额外名额`,
        };
    }
    if (spec.existing && spec.existing.meta.status !== 'closed') {
        const mergedOptionIds = new Set([
            ...spec.existing.meta.options.map((o) => o.id),
            ...existingProposals.map((p) => p.proposal.optionId),
            optionId,
        ]);
        if (mergedOptionIds.size > 2) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `跨轮更新问题 ${spec.existing.meta.findingId} 时，已有方案与新增方案总数超过 2 个上限（当前已有：${spec.existing.meta.options.map((o) => o.id).join(', ')}）`,
            };
        }
    }

    const patchPathRaw = typeof data['patchPath'] === 'string' ? data['patchPath'].trim() : '';
    let patchAbs = patchPathRaw ? path.resolve(ctx.realRoot, patchPathRaw) : '';
    if (patchPathRaw && path.isAbsolute(patchPathRaw)) {
        const configuredRoot = path.resolve(state.options.root);
        if (isPathInsideDir(configuredRoot, patchAbs) && patchAbs !== configuredRoot) {
            patchAbs = path.resolve(ctx.realRoot, path.relative(configuredRoot, patchAbs));
        }
    }
    const realPatchAbs = patchAbs ? await realpath(patchAbs).catch(() => null) : null;
    if (
        !patchPathRaw ||
        !realPatchAbs ||
        realPatchAbs === ctx.realArtifactAbs ||
        !isPathInsideDir(ctx.realArtifactAbs, realPatchAbs)
    ) {
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: `patchPath 必须位于本阶段产物目录内：${patchPathRaw}`,
        };
    }

    const patchPathRel = path.relative(ctx.realRoot, realPatchAbs).split(path.sep).join('/');
    const patchRead = await auditFiles(state.options.root, {
        op: 'read',
        paths: [patchPathRel],
    }).catch(() => null);
    const patchBytes = patchRead?.bytes ?? null;
    if (!patchBytes || patchBytes.length === 0) {
        return { ok: false, reason: 'invalid_output', diagnostic: '补丁文件不存在或为空' };
    }
    const patchText = patchBytes.toString('utf8');
    const parsedPatch = parsePatch(patchText);
    if (parsedPatch.unsafeModes.length > 0) {
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: `补丁包含禁止的文件模式（${parsedPatch.unsafeModes.join(', ')}），禁止符号链接或子模块变更`,
        };
    }
    const allowedSet = new Set(spec.allowedPaths);
    if (
        parsedPatch.paths.length === 0 ||
        parsedPatch.paths.some(
            (p) => !validSourcePath(p) || isAiReviewPath(p) || !allowedSet.has(p),
        )
    ) {
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: `补丁触及了允许范围之外或禁止路径（补丁路径：${parsedPatch.paths.join(', ') || '(空)'}；允许路径：${spec.allowedPaths.join(', ')}）`,
        };
    }

    const precheck = await state.options.vcs.checkPatch(patchAbs);
    if (!precheck.ok) {
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: `补丁在基线 ${state.options.baseRevision} 只读应用预检失败：${precheck.message}；未占用名额，可修正重交`,
        };
    }

    const humanDecisions: HumanDecision[] = Array.isArray(data['humanDecisions'])
        ? (data['humanDecisions'] as unknown[])
              .filter((d): d is Record<string, unknown> =>
                  Boolean(d && typeof d === 'object' && !Array.isArray(d)),
              )
              .map((d, idx) => ({
                  id:
                      typeof d['id'] === 'string' && d['id'].trim()
                          ? d['id'].trim()
                          : `h${String(idx + 1)}`,
                  question: oneLine(String(d['question'] ?? '')),
                  ...(typeof d['note'] === 'string' && d['note'].trim()
                      ? { note: oneLine(d['note']) }
                      : {}),
              }))
              .filter((d) => d.question.length > 0)
        : [];

    const proposal: PublishedPatchProposal = {
        optionId,
        title: oneLine(String(data['title'] ?? data['summary'] ?? optionId)) || optionId,
        tradeoff:
            oneLine(String(data['tradeoff'] ?? data['reason'] ?? '见方案说明')) || '见方案说明',
        confidence: normalizeProposalConfidence(data['confidence']),
        auditType: spec.auditType,
        gateChecks: spec.gateCommands,
        humanDecisions,
        patchText,
        patchBytes,
        summary: oneLine(String(data['summary'] ?? '')),
    };

    const list = state.proposalsBySubject.get(spec.subjectId) ?? [];
    list.push({
        subjectId: spec.subjectId,
        ...(spec.requestedFindingId ? { findingId: spec.requestedFindingId } : {}),
        proposal,
    });
    state.proposalsBySubject.set(spec.subjectId, list);

    return {
        ok: true,
        status: 'ready',
        optionId,
        title: proposal.title,
        summary: proposal.summary,
        tradeoff: proposal.tradeoff,
        confidence: proposal.confidence,
        humanDecisions,
        registeredCount: list.length,
        patchStats: parsedPatch.stats,
    };
}

async function withPatchArtifactDir<T>(
    state: AuditStageState,
    taskId: string,
    fn: (artifactRel: string, artifactAbs: string) => Promise<T>,
): Promise<T> {
    const artifactRel = `.ai-review/audits/${state.options.auditId}/stage-${taskId}`;
    const artifactAbs = await createArtifactDirectory(state.options.root, artifactRel);
    let preserveForStopUnknown = false;
    try {
        return await fn(artifactRel, artifactAbs);
    } catch (error) {
        if (error instanceof AuditStopUnknown) preserveForStopUnknown = true;
        throw error;
    } finally {
        if (!preserveForStopUnknown && !state.stopUnknownReason) {
            await rm(artifactAbs, {
                recursive: true,
                force: true,
                maxRetries: 10,
                retryDelay: 50,
            }).catch(() => undefined);
        }
    }
}

export async function runPatchStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    remainingMs: number;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
    explicitRunner?: AuditExecutor;
}): Promise<unknown> {
    const { state, task, remainingMs, signal, getHistory, explicitRunner } = params;
    const rawItems = task['items'];
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
        throw new Error('auditPatch.items 必须是非空对象数组');
    }

    const history = await getHistory();
    const completedResults: Array<Record<string, unknown>> = [];
    const validSpecs: PreparedPatchSpec[] = [];
    const seenSubjects = new Set<string>();

    // AC-HARNESS-READ：逐条前置校验，单条失败仅拒收该条，不打回整组其余合法项。
    for (let idx = 0; idx < rawItems.length; idx += 1) {
        const raw = rawItems[idx];
        const fallbackSid =
            raw && typeof raw === 'object' && !Array.isArray(raw)
                ? String((raw as Record<string, unknown>)['subjectId'] ?? '').trim() ||
                  `item-${String(idx)}`
                : `item-${String(idx)}`;
        try {
            const rawObj = asObj(raw, `auditPatch.items[${String(idx)}]`);
            const spec = await preparePatchSpec(
                state,
                rawObj,
                history,
                `auditPatch.items[${String(idx)}]`,
            );
            if (seenSubjects.has(spec.subjectId)) {
                completedResults.push({
                    subjectId: spec.subjectId,
                    ok: false,
                    reason: 'invalid_input',
                    diagnostic: `auditPatch.items 包含重复的 subjectId：${spec.subjectId}`,
                });
                continue;
            }
            seenSubjects.add(spec.subjectId);
            validSpecs.push(spec);
        } catch (error) {
            completedResults.push({
                subjectId: fallbackSid,
                ok: false,
                reason: 'invalid_input',
                diagnostic: error instanceof Error ? error.message : String(error),
            });
        }
    }

    if (remainingMs < PATCH_CUTOFF_MS && state.scanCount > 0) {
        const clock = state.buildClock();
        const skippedIds = validSpecs.map((s) => s.subjectId);
        const actionHint = buildActionHint(clock, 'patch_cutoff', skippedIds.length);
        return {
            ok: false,
            stage: 'patch',
            completedResults,
            skippedIds,
            stopReason: 'patch_cutoff' as BatchStopReason,
            diagnostic:
                '距离审查截止时间已不足 8 分钟，触发死线收缩策略：不再开启新 patch 子阶段，请立即调用 publishAuditArtifacts 交付已确认发现',
            executorsUsed: [],
            clock,
            ...(actionHint ? { actionHint } : {}),
        };
    }

    if (validSpecs.length === 0) {
        const clock = state.buildClock();
        const actionHint = buildActionHint(clock);
        return {
            ok: false,
            stage: 'patch',
            completedResults,
            skippedIds: [],
            executorsUsed: [],
            clock,
            ...(actionHint ? { actionHint } : {}),
        };
    }

    const batchSize = PATCH_BATCH_LIMIT[state.auditMode];
    const batches: PreparedPatchSpec[][] = [];
    for (let i = 0; i < validSpecs.length; i += batchSize) {
        batches.push(validSpecs.slice(i, i + batchSize));
    }

    const callStartedAt = Date.now();
    const skippedIds: string[] = [];
    const executorsUsed = new Set<AuditExecutor>();
    const degradedNotes: string[] = [];
    let stopReason: BatchStopReason | undefined;
    let registeredTotal = 0;
    let blockedTotal = 0;
    let failedTotal = completedResults.length;

    for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
        const batch = batches[bIdx] ?? [];
        const restSpecs = batches.slice(bIdx).flat();

        if (signal.aborted) {
            stopReason = 'aborted';
            for (const s of restSpecs) skippedIds.push(s.subjectId);
            break;
        }
        const leftMs = Math.max(0, Date.parse(state.options.deadlineAt) - Date.now());
        if (leftMs <= 10_000) {
            stopReason = 'deadline';
            for (const s of restSpecs) skippedIds.push(s.subjectId);
            break;
        }
        if (leftMs < PATCH_CUTOFF_MS && state.scanCount > 0) {
            stopReason = 'patch_cutoff';
            for (const s of restSpecs) skippedIds.push(s.subjectId);
            break;
        }
        if (bIdx > 0 && state.buildClock().shouldWrapUp) {
            stopReason = 'wrap_up';
            for (const s of restSpecs) skippedIds.push(s.subjectId);
            break;
        }
        if (
            state.options.isHeadlessChannel &&
            bIdx > 0 &&
            Date.now() - callStartedAt >= state.headlessSliceSoftLimitMs
        ) {
            stopReason = 'slice_budget';
            for (const s of restSpecs) skippedIds.push(s.subjectId);
            break;
        }

        const route = planAutoRunnerCandidates(state, {
            ...(explicitRunner ? { explicitRunner } : {}),
        });
        if (route.circuitShortCircuit || route.candidates.length === 0) {
            stopReason = 'all_runners_unavailable';
            for (const s of restSpecs) skippedIds.push(s.subjectId);
            break;
        }

        const taskId = `patch-${String(++state.taskSeq)}`;
        state.completePrecedingStages('audit_patch');
        state.reportStage(
            'audit_patch',
            'running',
            `正在执行 ${taskId}（${route.candidates[0] ?? 'auto'}，本批 ${String(batch.length)} 条）`,
        );

        const batchOutcome = await withPatchArtifactDir(
            state,
            taskId,
            async (artifactRel, artifactAbs) => {
                const prompt = await renderAuditTemplate('patch', {
                    auditId: state.options.auditId,
                    baseRevision: state.options.baseRevision,
                    scope: state.options.scope || '.',
                    vcsType: state.options.vcs.type,
                    taskId,
                    artifactDir: artifactAbs,
                    artifactRelDir: artifactRel,
                    ownerRouting: { defaultOwner: state.options.owner },
                    items: batch.map((s, idx) => {
                        const suggestedOptionId = s.suggestedOptionId ?? `opt-${String(idx + 1)}`;
                        return {
                            subjectId: s.subjectId,
                            auditType: s.auditType,
                            confirmedFact: s.verified.reason,
                            evidence: s.verified.evidence,
                            allowedPaths: s.allowedPaths,
                            ...(s.newPaths.length > 0 ? { newPaths: s.newPaths } : {}),
                            acceptance: s.acceptance,
                            gateCommands: s.gateCommands,
                            ...(s.approach ? { approach: s.approach } : {}),
                            ...(s.suggestedOptionId
                                ? { suggestedOptionId: s.suggestedOptionId }
                                : {}),
                            suggestedPatchFile: `${artifactRel}/${String(idx + 1)}-${s.subjectId.replace(/[^a-z0-9._-]/gi, '_')}-${suggestedOptionId}.patch`,
                            existingIssue: formatExistingIssueContext(s),
                        };
                    }),
                });

                const outcome = await runStageWithAutoRouting({
                    state,
                    stage: 'patch',
                    route,
                    remainingMs: leftMs,
                    taskId,
                    prompt,
                    schema: PATCH_BATCH_SCHEMA,
                    signal,
                    artifactDir: artifactAbs,
                    timeoutOverrideMs:
                        state.auditMode === 'economy'
                            ? ECONOMY_BATCH_STAGE_TIMEOUT_MS.patch
                            : STAGE_MAX_TIMEOUT_MS.patch,
                });

                if (!outcome.ok) {
                    return { ok: false as const, outcome };
                }

                const data = asObj(outcome.output, 'patch.output');
                const rawResults = Array.isArray(data['results']) ? data['results'] : [];
                const bySubject = new Map<string, Record<string, unknown>>();
                for (const rawRes of rawResults) {
                    if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) continue;
                    const rec = rawRes as Record<string, unknown>;
                    const sid =
                        typeof rec['subjectId'] === 'string' ? rec['subjectId'].trim() : '';
                    if (sid) bySubject.set(sid, rec);
                }

                const realRoot = await realpath(state.options.root);
                const realArtifactAbs = await realpath(artifactAbs);
                const perItemResults: Array<Record<string, unknown>> = [];
                const batchMissing: string[] = [];

                for (const spec of batch) {
                    const rec = bySubject.get(spec.subjectId);
                    if (!rec) {
                        batchMissing.push(spec.subjectId);
                        continue;
                    }
                    const itemResult = await validateAndRegisterPatchOutput(state, spec, rec, {
                        realRoot,
                        realArtifactAbs,
                    });
                    if (!itemResult.ok) failedTotal += 1;
                    else if (itemResult.status === 'blocked') blockedTotal += 1;
                    else registeredTotal += 1;
                    perItemResults.push({ subjectId: spec.subjectId, ...itemResult });
                }

                return {
                    ok: true as const,
                    outcome,
                    perItemResults,
                    batchMissing,
                };
            },
        );

        if (!batchOutcome.ok) {
            state.stageFailures += 1;
            state.reportStage(
                'audit_patch',
                'running',
                `${taskId} 补丁未成功（${batchOutcome.outcome.reason ?? 'failed'}）`,
            );
            for (const s of batch) skippedIds.push(s.subjectId);
            await state.persist();
            if (batchOutcome.outcome.reason === 'aborted') {
                stopReason = 'aborted';
                for (const s of batches.slice(bIdx + 1).flat()) skippedIds.push(s.subjectId);
                break;
            }
            if (
                batchOutcome.outcome.reason === 'unavailable' ||
                batchOutcome.outcome.reason === 'auth'
            ) {
                stopReason = 'all_runners_unavailable';
                for (const s of batches.slice(bIdx + 1).flat()) skippedIds.push(s.subjectId);
                break;
            }
            continue;
        }

        const usedExecutor =
            batchOutcome.outcome.executorUsed ?? route.candidates[0] ?? 'dsh-subagent';
        executorsUsed.add(usedExecutor);
        if (batchOutcome.outcome.degradedFrom) {
            degradedNotes.push(
                `${batchOutcome.outcome.degradedFrom} -> ${usedExecutor}${batchOutcome.outcome.degradedReason ? ` (${batchOutcome.outcome.degradedReason})` : ''}`,
            );
        }
        completedResults.push(...batchOutcome.perItemResults);
        skippedIds.push(...batchOutcome.batchMissing);

        const totalProposals = [...state.proposalsBySubject.values()].reduce(
            (sum, list) => sum + list.length,
            0,
        );
        const batchSummary = `本批就绪 ${String(registeredTotal)} / 阻塞 ${String(blockedTotal)} / 失败 ${String(failedTotal)}（累计登记 ${String(totalProposals)} 个补丁方案）`;
        state.emitLog(`${taskId} 补丁结果：${batchSummary}`, {
            taskId,
            registeredTotal,
            blockedTotal,
            failedTotal,
            totalProposals,
        });
        state.reportStage('audit_patch', 'running', batchSummary);
        await state.persist();
    }

    const clock = state.buildClock();
    const actionHint = buildActionHint(clock, stopReason, skippedIds.length);
    const hasSuccess = registeredTotal > 0 || blockedTotal > 0;
    return {
        ok: hasSuccess || (failedTotal === 0 && skippedIds.length === 0),
        stage: 'patch',
        completedResults,
        skippedIds,
        registeredTotal,
        blockedTotal,
        failedTotal,
        ...(stopReason ? { stopReason } : {}),
        executorsUsed: [...executorsUsed],
        ...(degradedNotes.length > 0 ? { degraded: degradedNotes } : {}),
        clock,
        ...(actionHint ? { actionHint } : {}),
    };
}
