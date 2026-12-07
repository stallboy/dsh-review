/**
 * 分阶段审查补丁提案阶段（patch 单条/批量）处理器（AC-PATCH-01 / I14 / I18）：
 * - 复用 `domain/issue-review.ts` 的 `computeRetiredOptionIds` 单一真源；
 * - 修复 `confidence = 1` 被误缩为 `0.01` 的归一化缺陷；
 * - 统一单条/批量 patch 校验与临时目录回收。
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
import { renderAuditTemplate } from './prompts.js';
import {
    createArtifactDirectory,
    oneLine,
    validSourcePath,
    withinScope,
} from '../store/stage-artifacts.js';
import { AuditStopUnknown } from './stage-runner.js';
import {
    runStageWithHandoffCleanup,
    type EffectiveRunnerDecision,
} from './stage-runner-dispatch.js';
import {
    asObj,
    asStrArray,
    ECONOMY_BATCH_STAGE_TIMEOUT_MS,
    PATCH_BATCH_LIMIT,
    PATCH_BATCH_SCHEMA,
    PATCH_CUTOFF_MS,
    PATCH_SCHEMA,
    type AuditStageState,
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
            : undefined;
    if (requestedFindingId && !FINDING_ID_PATTERN.test(requestedFindingId)) {
        throw new Error(`${fieldPrefix}.findingId 格式非法：${requestedFindingId}`);
    }
    const existing = requestedFindingId ? history.byFindingId.get(requestedFindingId) : undefined;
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
    // 兼容 0..1 概率标度（含精确 1）与 0..100 百分制（>1 按百分制归一化），修复 confidence=1 误缩为 0.01。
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

async function runPatchBatchStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    history: AuditHistorySnapshot;
    decision: EffectiveRunnerDecision;
    remainingMs: number;
    signal: AbortSignal;
}): Promise<unknown> {
    const { state, task, history, decision, remainingMs, signal } = params;
    if (state.auditMode !== 'economy') {
        throw new Error(
            '重度模式（deep）不支持 patch.items 批量派发，请逐条派发 patch，或改用经济模式（economy）',
        );
    }
    const maxPatchBatch = PATCH_BATCH_LIMIT[state.auditMode];
    if (
        !Array.isArray(task['items']) ||
        task['items'].length === 0 ||
        task['items'].length > maxPatchBatch
    ) {
        throw new Error(`patch.items 必须是长度为 1–${String(maxPatchBatch)} 的对象数组`);
    }
    if (task['subjectId'] !== undefined) {
        throw new Error('patch.items 与 patch.subjectId 不能同时指定');
    }
    const seenBatchSubjects = new Set<string>();
    const specs: PreparedPatchSpec[] = [];
    for (let idx = 0; idx < task['items'].length; idx += 1) {
        const rawItem = asObj(task['items'][idx], `patch.items[${String(idx)}]`);
        const spec = await preparePatchSpec(state, rawItem, history, `patch.items[${String(idx)}]`);
        if (seenBatchSubjects.has(spec.subjectId)) {
            throw new Error(`patch.items 包含重复的 subjectId：${spec.subjectId}`);
        }
        seenBatchSubjects.add(spec.subjectId);
        specs.push(spec);
    }

    const taskId = `patch-${String(++state.taskSeq)}`;
    state.completePrecedingStages('audit_patch');
    state.reportStage(
        'audit_patch',
        'running',
        `正在执行 ${taskId}（${decision.runner}，批量 ${String(specs.length)} 条）`,
    );
    return withPatchArtifactDir(state, taskId, async (artifactRel, artifactAbs) => {
        const prompt = await renderAuditTemplate('patch', {
            auditId: state.options.auditId,
            baseRevision: state.options.baseRevision,
            scope: state.options.scope || '.',
            vcsType: state.options.vcs.type,
            taskId,
            subjectId: specs.map((s) => s.subjectId).join(','),
            confirmedFact: `经济模式批量补丁生成（共 ${String(specs.length)} 条已确认问题）：请在同一产物目录 ${artifactRel} 中为每条问题各自生成独立完整统一 diff 文件（严禁把多个问题的改动混入同一补丁文件），并按 results[] 逐条返回结果；每条补丁仅可触及各自 item.allowedPaths 范围内的文件。`,
            evidence: specs.flatMap((s) => s.verified.evidence),
            auditType: specs[0]?.auditType ?? 'bugfix',
            allowedPaths: [...new Set(specs.flatMap((s) => s.allowedPaths))],
            acceptance: specs.flatMap((s) => s.acceptance.map((a) => `[${s.subjectId}] ${a}`)),
            gateCommands: [...new Set(specs.flatMap((s) => s.gateCommands))],
            ownerRouting: { defaultOwner: state.options.owner },
            candidate: {
                batch: true,
                artifactDir: artifactAbs,
                artifactRelDir: artifactRel,
                items: specs.map((s, idx) => {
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
                        ...(s.suggestedOptionId ? { suggestedOptionId: s.suggestedOptionId } : {}),
                        suggestedPatchFile: `${artifactRel}/${String(idx + 1)}-${s.subjectId.replace(/[^a-z0-9._-]/gi, '_')}-${suggestedOptionId}.patch`,
                        existingIssue: formatExistingIssueContext(s),
                    };
                }),
            },
            existingIssue: null,
        });

        const outcome = await runStageWithHandoffCleanup({
            state,
            stage: 'patch',
            decision,
            remainingMs,
            taskId,
            prompt,
            schema: PATCH_BATCH_SCHEMA,
            signal,
            artifactDir: artifactAbs,
            timeoutOverrideMs: ECONOMY_BATCH_STAGE_TIMEOUT_MS.patch,
        });
        if (!outcome.ok) {
            state.stageFailures += 1;
            state.reportStage(
                'audit_patch',
                'running',
                `${taskId} 批量补丁未成功（${outcome.reason ?? 'failed'}）`,
            );
            await state.persist();
            return {
                ok: false,
                stage: 'patch',
                taskId,
                batch: true,
                reason: outcome.reason,
                diagnostic: outcome.diagnostic,
                circuitOpenRunners: [...state.failedRunners.keys()],
                clock: state.buildClock(),
            };
        }

        const data = asObj(outcome.output, 'patch.batch.output');
        const rawResults = Array.isArray(data['results']) ? data['results'] : [];
        const bySubject = new Map<string, Record<string, unknown>>();
        for (const rawRes of rawResults) {
            if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) continue;
            const rec = rawRes as Record<string, unknown>;
            const sid = typeof rec['subjectId'] === 'string' ? rec['subjectId'].trim() : '';
            if (sid) bySubject.set(sid, rec);
        }

        const realRoot = await realpath(state.options.root);
        const realArtifactAbs = await realpath(artifactAbs);
        const results = [];
        let registeredTotal = 0;
        let blockedTotal = 0;
        let failedTotal = 0;

        for (const spec of specs) {
            const rec = bySubject.get(spec.subjectId);
            if (!rec) {
                failedTotal += 1;
                results.push({
                    subjectId: spec.subjectId,
                    ok: false,
                    reason: 'invalid_output',
                    diagnostic: '批量补丁输出缺失该 subjectId 的条目',
                });
                continue;
            }
            const itemResult = await validateAndRegisterPatchOutput(state, spec, rec, {
                realRoot,
                realArtifactAbs,
            });
            if (!itemResult.ok) failedTotal += 1;
            else if (itemResult.status === 'blocked') blockedTotal += 1;
            else registeredTotal += 1;
            results.push({ subjectId: spec.subjectId, ...itemResult });
        }

        const totalProposals = [...state.proposalsBySubject.values()].reduce(
            (sum, list) => sum + list.length,
            0,
        );
        const batchPatchSummary = `本批就绪 ${String(registeredTotal)} / 阻塞 ${String(blockedTotal)} / 失败 ${String(failedTotal)}（累计登记 ${String(totalProposals)} 个补丁方案）`;
        state.emitLog(`${taskId} 批量补丁结果：${batchPatchSummary}`, {
            taskId,
            registeredTotal,
            blockedTotal,
            failedTotal,
            totalProposals,
        });
        state.reportStage('audit_patch', 'running', batchPatchSummary);
        await state.persist();
        return {
            ok: true,
            stage: 'patch',
            taskId,
            batch: true,
            results,
            registeredTotal,
            blockedTotal,
            failedTotal,
            executorUsed: outcome.executorUsed ?? decision.runner,
            ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    });
}

async function runPatchSingleStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    history: AuditHistorySnapshot;
    decision: EffectiveRunnerDecision;
    remainingMs: number;
    signal: AbortSignal;
}): Promise<unknown> {
    const { state, task, history, decision, remainingMs, signal } = params;
    const spec = await preparePatchSpec(state, task, history, 'patch');
    const taskId = `patch-${String(++state.taskSeq)}`;
    state.completePrecedingStages('audit_patch');
    state.reportStage(
        'audit_patch',
        'running',
        `正在执行 ${taskId}（${decision.runner}，${spec.subjectId}）`,
    );
    return withPatchArtifactDir(state, taskId, async (artifactRel, artifactAbs) => {
        const prompt = await renderAuditTemplate('patch', {
            auditId: state.options.auditId,
            baseRevision: state.options.baseRevision,
            scope: state.options.scope || '.',
            vcsType: state.options.vcs.type,
            taskId,
            subjectId: spec.subjectId,
            confirmedFact: spec.verified.reason,
            evidence: spec.verified.evidence,
            auditType: spec.auditType,
            allowedPaths: spec.allowedPaths,
            acceptance: spec.acceptance,
            gateCommands: spec.gateCommands,
            ownerRouting: { defaultOwner: state.options.owner },
            candidate: {
                artifactDir: artifactAbs,
                artifactRelDir: artifactRel,
                ...(spec.newPaths.length > 0 ? { newPaths: spec.newPaths } : {}),
                ...(spec.approach ? { approach: spec.approach } : {}),
                ...(spec.suggestedOptionId ? { suggestedOptionId: spec.suggestedOptionId } : {}),
            },
            existingIssue: formatExistingIssueContext(spec),
        });

        const outcome = await runStageWithHandoffCleanup({
            state,
            stage: 'patch',
            decision,
            remainingMs,
            taskId,
            prompt,
            schema: PATCH_SCHEMA,
            signal,
            artifactDir: artifactAbs,
        });
        if (!outcome.ok) {
            state.stageFailures += 1;
            state.reportStage(
                'audit_patch',
                'running',
                `${taskId} 补丁未成功（${outcome.reason ?? 'failed'}）`,
            );
            await state.persist();
            return {
                ok: false,
                stage: 'patch',
                taskId,
                reason: outcome.reason,
                diagnostic: outcome.diagnostic,
                circuitOpenRunners: [...state.failedRunners.keys()],
                clock: state.buildClock(),
            };
        }

        const data = asObj(outcome.output, 'patch.output');
        const realRoot = await realpath(state.options.root);
        const realArtifactAbs = await realpath(artifactAbs);
        const itemResult = await validateAndRegisterPatchOutput(state, spec, data, {
            realRoot,
            realArtifactAbs,
        });
        if (!itemResult.ok) {
            return {
                ok: false,
                stage: 'patch',
                taskId,
                reason: itemResult.reason,
                diagnostic: itemResult.diagnostic,
                circuitOpenRunners: [...state.failedRunners.keys()],
                clock: state.buildClock(),
            };
        }
        if (itemResult.status === 'blocked') {
            return {
                ok: true,
                stage: 'patch',
                taskId,
                status: 'blocked',
                reason: itemResult.reason,
                tradeoff: itemResult.tradeoff,
                executorUsed: outcome.executorUsed ?? decision.runner,
                circuitOpenRunners: [...state.failedRunners.keys()],
                clock: state.buildClock(),
            };
        }
        const totalProposals = [...state.proposalsBySubject.values()].reduce(
            (sum, list) => sum + list.length,
            0,
        );
        state.emitLog(
            `${taskId} 已登记补丁方案（${spec.subjectId}/${itemResult.optionId}，累计 ${String(totalProposals)} 个方案）`,
            { taskId, subjectId: spec.subjectId, optionId: itemResult.optionId, totalProposals },
        );
        state.reportStage(
            'audit_patch',
            'running',
            `累计登记 ${String(totalProposals)} 个补丁方案`,
        );
        await state.persist();
        return {
            ok: true,
            stage: 'patch',
            taskId,
            status: 'ready',
            optionId: itemResult.optionId,
            registeredCount: itemResult.registeredCount,
            patchStats: itemResult.patchStats,
            executorUsed: outcome.executorUsed ?? decision.runner,
            ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    });
}

export async function runPatchStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    decision: EffectiveRunnerDecision;
    remainingMs: number;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
}): Promise<unknown> {
    const { state, task, decision, remainingMs, signal, getHistory } = params;
    if (remainingMs < PATCH_CUTOFF_MS && state.scanCount > 0) {
        return {
            ok: false,
            stage: 'patch',
            reason: 'timeout',
            diagnostic:
                '距离审查截止时间已不足 8 分钟，触发死线收缩策略：不再开启新 patch 子阶段，请立即调用 publishAuditArtifacts 交付已确认发现',
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    }
    const history = await getHistory();
    if (task['items'] !== undefined) {
        return runPatchBatchStage({ state, task, history, decision, remainingMs, signal });
    }
    return runPatchSingleStage({ state, task, history, decision, remainingMs, signal });
}
