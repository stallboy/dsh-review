/**
 * 分阶段审查初审（scan）与独立复核（verify 单条/批量）处理器（AC-AUDIT-04 / I18）。
 */

import type { AuditHistorySnapshot } from '../domain/audit-history.js';
import type { ReviewPriority } from '../domain/types.js';
import { scopeCovers } from '../store/audit-archive.js';
import { REVIEW_PRIORITIES } from '../store/frontmatter.js';
import { renderAuditTemplate } from './prompts.js';
import { oneLine, validSourcePath, withinScope } from '../store/stage-artifacts.js';
import { verifyArtifactList, verifyEvidenceList } from './stage-evidence.js';
import { AuditStopUnknown, type AuditExecutor, type StageRunOutcome } from './stage-runner.js';
import {
    runStageWithHandoffCleanup,
    type EffectiveRunnerDecision,
} from './stage-runner-dispatch.js';
import {
    ALLOWED_VERIFY_BATCH_ITEM_KEYS,
    ALLOWED_VERIFY_TASK_KEYS,
    asObj,
    asStrArray,
    ECONOMY_BATCH_STAGE_TIMEOUT_MS,
    parseExpectationIndexes,
    SCAN_SCHEMA,
    STAGE_MAX_TIMEOUT_MS,
    validateVerifyNavigation,
    VERIFY_BATCH_LIMIT,
    VERIFY_BATCH_SCHEMA,
    VERIFY_EXTERNAL_SCHEMA,
    VERIFY_SCHEMA,
    type AuditStageState,
    type LeadRecord,
    type VerifiedExternalReview,
    type VerifiedLead,
} from './stage-state.js';

export async function runScanStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    decision: EffectiveRunnerDecision;
    remainingMs: number;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
}): Promise<unknown> {
    const { state, task, decision, remainingMs, signal, getHistory } = params;

    if (state.options.trigger === 'scheduled') {
        const history = await getHistory();
        const { open, duePaused, awaitingVerification } = history.summary.counts;
        const hasFollowUpHistory = open > 0 || duePaused > 0 || awaitingVerification > 0;
        if (hasFollowUpHistory && state.historyQueryCount === 0) {
            throw new Error(
                `定时审查范围存在待跟进历史项（开放 ${String(open)}、到期暂停 ${String(duePaused)}、待核验外部完成 ${String(awaitingVerification)}），派发全仓 scan 前必须先调用 queryAuditHistory 查阅并覆盖历史待跟进项`,
            );
        }
        if (history.awaitingVerification.length > 0) {
            const pendingAwaiting = history.awaitingVerification
                .map((item) => item.findingId)
                .filter((fid) => !state.attemptedExternalVerifications.has(fid));
            if (pendingAwaiting.length > 0) {
                throw new Error(
                    `定时审查派发全仓 scan 前必须先对本轮范围内的待核验外部完成项（human_takeover / awaiting）派发独立 verify：尚未核验 ${pendingAwaiting.join(', ')}`,
                );
            }
        }
    }

    const rawTaskScope = asStrArray(task['taskScope'] ?? [state.options.scope || '.'], 'taskScope');
    const taskScope = rawTaskScope.map((p) => {
        const normalized = p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
        return normalized || '.';
    });
    for (const p of taskScope) {
        if (p !== '.' && (!validSourcePath(p) || !withinScope(state.options.scope, p))) {
            throw new Error(`scan.taskScope 超出本轮范围或路径非法：${p}`);
        }
    }
    const scenarios = asStrArray(task['scenarios'] ?? [], 'scenarios');
    const questions = asStrArray(task['questions'] ?? [], 'questions');
    const constraints = asStrArray(task['constraints'] ?? [], 'constraints');
    const taskId = `scan-${String(++state.taskSeq)}`;
    state.completePrecedingStages('audit_scan');
    state.reportStage('audit_scan', 'running', `正在执行 ${taskId}（${decision.runner}）`);
    const prompt = await renderAuditTemplate('scan', {
        auditId: state.options.auditId,
        baseRevision: state.options.baseRevision,
        scope: state.options.scope || '.',
        vcsType: state.options.vcs.type,
        taskId,
        taskScope,
        scenarios,
        questions,
        constraints,
    });

    const outcome = await runStageWithHandoffCleanup({
        state,
        stage: 'scan',
        decision,
        remainingMs,
        taskId,
        prompt,
        schema: SCAN_SCHEMA,
        signal,
    });
    if (!outcome.ok) {
        state.stageFailures += 1;
        state.reportStage(
            'audit_scan',
            'running',
            `${taskId} 未成功（${outcome.reason ?? 'failed'}）`,
        );
        await state.persist();
        return {
            ok: false,
            stage: 'scan',
            taskId,
            reason: outcome.reason,
            diagnostic: outcome.diagnostic,
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    }

    const data = asObj(outcome.output, 'scan.output');
    const rawLeads = Array.isArray(data['leads']) ? data['leads'] : [];
    const registered: LeadRecord[] = [];
    for (const item of rawLeads) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const r = item as Record<string, unknown>;
        const leadId = typeof r['leadId'] === 'string' ? r['leadId'].trim() : '';
        const file =
            typeof r['path'] === 'string'
                ? r['path'].trim().replaceAll('\\', '/').replace(/^\.\//, '')
                : '';
        const line = typeof r['line'] === 'number' && Number.isInteger(r['line']) ? r['line'] : 0;
        if (
            !leadId ||
            !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(leadId) ||
            !validSourcePath(file) ||
            line < 1
        ) {
            continue;
        }
        const rawHint = typeof r['priorityHint'] === 'string' ? r['priorityHint'].trim() : '';
        const priorityHint = REVIEW_PRIORITIES.includes(rawHint as ReviewPriority)
            ? (rawHint as ReviewPriority)
            : undefined;
        const lead: LeadRecord = {
            leadId,
            entry: oneLine(String(r['entry'] ?? '')),
            path: file,
            line,
            precondition: oneLine(String(r['precondition'] ?? '')),
            expected: oneLine(String(r['expected'] ?? '')),
            impact: oneLine(String(r['impact'] ?? '')),
            ...(priorityHint ? { priorityHint } : {}),
        };
        state.leads.set(leadId, lead);
        registered.push(lead);
    }

    const usedExecutor = outcome.executorUsed ?? decision.runner;
    state.scanExecutors.add(usedExecutor);
    state.scanCount += 1;
    state.emitLog(
        `${taskId} 发现 ${String(registered.length)} 条线索（累计 ${String(state.leads.size)} 条，执行器 ${usedExecutor}）`,
        {
            taskId,
            leads: registered.length,
            totalLeads: state.leads.size,
            executorUsed: usedExecutor,
        },
    );
    state.reportStage(
        'audit_scan',
        'running',
        `已完成 ${String(state.scanCount)} 次初审，累计发现 ${String(state.leads.size)} 条线索`,
    );
    await state.persist();
    return {
        ok: true,
        stage: 'scan',
        taskId,
        executorUsed: usedExecutor,
        ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
        leads: registered,
        coverage: Array.isArray(data['coverage']) ? data['coverage'] : [],
        limits: Array.isArray(data['limits']) ? data['limits'] : [],
        circuitOpenRunners: [...state.failedRunners.keys()],
        clock: state.buildClock(),
    };
}

/** 统一单条与批量普通 lead 的独立复核结论、基线证据与 scope 门控。 */
async function evaluateVerifiedLeadRecord(
    state: AuditStageState,
    subjectId: string,
    rec: Record<string, unknown>,
    usedExecutor: AuditExecutor,
    strictVerdict: boolean,
): Promise<
    | { ok: false }
    | {
          ok: true;
          record: VerifiedLead;
          evidenceErrors: string[];
          artifacts: Awaited<ReturnType<typeof verifyArtifactList>>['valid'];
          artifactErrors: string[];
      }
> {
    const rawVerdict = rec['verdict'];
    const isValidVerdict =
        rawVerdict === 'confirmed' ||
        rawVerdict === 'refuted' ||
        rawVerdict === 'insufficient_evidence';
    if (strictVerdict && !isValidVerdict) return { ok: false };

    const reason = oneLine(String(rec['reason'] ?? ''));
    const [checked, checkedArtifacts] = await Promise.all([
        verifyEvidenceList(state.options.vcs, state.options.baseRevision, rec['evidence']),
        verifyArtifactList(state.options.root, state.options.auditId, rec['artifacts']),
    ]);

    let finalVerdict: VerifiedLead['verdict'] = isValidVerdict
        ? rawVerdict
        : 'insufficient_evidence';
    if (finalVerdict === 'confirmed') {
        if (checked.valid.length === 0) {
            finalVerdict = 'insufficient_evidence';
        } else if (
            !scopeCovers(
                state.options.scope,
                checked.valid.map((e) => e.path),
            )
        ) {
            finalVerdict = 'insufficient_evidence';
            checked.errors.push(
                `核验通过的证据路径超出本轮审查范围 "${state.options.scope || '.'}"，已降级为 insufficient_evidence`,
            );
        }
    }

    const record: VerifiedLead = {
        subjectId,
        verdict: finalVerdict,
        reason:
            checked.errors.length > 0
                ? `${reason}（证据校验提示：${checked.errors.join('；')}）`
                : reason,
        evidence: checked.valid,
        ...(checkedArtifacts.valid.length > 0 ? { artifacts: checkedArtifacts.valid } : {}),
        executor: usedExecutor,
    };
    state.verified.set(subjectId, record);
    return {
        ok: true,
        record,
        evidenceErrors: checked.errors,
        artifacts: checkedArtifacts.valid,
        artifactErrors: checkedArtifacts.errors,
    };
}

async function runVerifyBatchStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    extraReqs: string[];
    decision: EffectiveRunnerDecision;
    remainingMs: number;
    signal: AbortSignal;
}): Promise<unknown> {
    const { state, task, extraReqs, decision, remainingMs, signal } = params;
    const maxVerifyBatch = VERIFY_BATCH_LIMIT[state.auditMode];
    if (
        !Array.isArray(task['items']) ||
        task['items'].length === 0 ||
        task['items'].length > maxVerifyBatch
    ) {
        throw new Error(
            `verify.items 必须是长度为 1–${String(maxVerifyBatch)} 的对象数组（当前模式：${state.auditMode}）`,
        );
    }
    if (task['subjectId'] !== undefined) {
        throw new Error('verify.items 与 verify.subjectId 不能同时指定');
    }
    const seenBatchIds = new Set<string>();
    const batchItems = (task['items'] as unknown[]).map((rawItem, idx) => {
        const itemObj = asObj(rawItem, `verify.items[${String(idx)}]`);
        const itemForbidden = Object.keys(itemObj).filter(
            (k) => !ALLOWED_VERIFY_BATCH_ITEM_KEYS.has(k),
        );
        if (itemForbidden.length > 0) {
            throw new Error(
                `verify.items[${String(idx)}] 包含禁止透传的字段（防初审推理泄漏）：${itemForbidden.join(', ')}`,
            );
        }
        const sid = typeof itemObj['subjectId'] === 'string' ? itemObj['subjectId'].trim() : '';
        const lead = state.leads.get(sid);
        if (!lead) {
            throw new Error(
                `verify.items[${String(idx)}].subjectId 必须是已登记的初审线索（批量核验不支持待核验外部完成项）：${sid}`,
            );
        }
        if (seenBatchIds.has(sid)) {
            throw new Error(`verify.items 包含重复的 subjectId：${sid}`);
        }
        seenBatchIds.add(sid);
        const scenario =
            typeof itemObj['scenario'] === 'string'
                ? itemObj['scenario'].trim()
                : 'reachable_behavior';
        if (!scenario || scenario.length > 120 || /\r|\n/.test(scenario)) {
            throw new Error(
                `verify.items[${String(idx)}].scenario 必须是简短单行中性场景标识（不超过 120 字符）`,
            );
        }
        const fallbackNav = { path: lead.path, line: lead.line };
        const navigation = validateVerifyNavigation(itemObj['navigation'], fallbackNav);
        const indexes = parseExpectationIndexes(
            itemObj['expectationIndexes'],
            extraReqs.length,
            `verify.items[${String(idx)}].expectationIndexes`,
        );
        return { subjectId: sid, scenario, fallbackNav, navigation, indexes };
    });

    const taskId = `verify-${String(++state.taskSeq)}`;
    state.completePrecedingStages('audit_verify');
    state.reportStage(
        'audit_verify',
        'running',
        `正在执行 ${taskId}（${decision.runner}，批量 ${String(batchItems.length)} 条）`,
    );
    const flattenedNav = batchItems.flatMap((it) =>
        Array.isArray(it.navigation) ? it.navigation : [it.navigation],
    );
    const expectedBehavior = batchItems.map((it) => {
        const extraText =
            it.indexes.length > 0
                ? `；额外业务约束：${it.indexes.map((i) => extraReqs[i] ?? '').join(' / ')}`
                : '';
        return `[${it.subjectId}] 场景 ${it.scenario}（定位 ${it.fallbackNav.path}:${String(it.fallbackNav.line)}）：独立核查是否成立，并在 results[] 中返回对应 subjectId 的 verdict、reason、evidence（仅基线业务源码）与可选 artifacts${extraText}`;
    });
    const prompt = await renderAuditTemplate('verify', {
        auditId: state.options.auditId,
        baseRevision: state.options.baseRevision,
        scope: state.options.scope || '.',
        vcsType: state.options.vcs.type,
        taskId,
        subjectId: batchItems.map((it) => it.subjectId).join(','),
        question: `请在单次独立复核中逐条核查以下 ${String(batchItems.length)} 条线索并按 results[] 返回结论：${batchItems.map((it) => `${it.subjectId}(${it.fallbackNav.path}:${String(it.fallbackNav.line)} ${it.scenario})`).join('；')}`,
        navigation: flattenedNav,
        expectedBehavior,
    });

    const outcome = await runStageWithHandoffCleanup({
        state,
        stage: 'verify',
        decision,
        remainingMs,
        taskId,
        prompt,
        schema: VERIFY_BATCH_SCHEMA,
        signal,
        timeoutOverrideMs:
            state.auditMode === 'economy'
                ? ECONOMY_BATCH_STAGE_TIMEOUT_MS.verify
                : STAGE_MAX_TIMEOUT_MS.verify,
    });
    if (!outcome.ok) {
        state.stageFailures += 1;
        state.reportStage(
            'audit_verify',
            'running',
            `${taskId} 批量复核未成功（${outcome.reason ?? 'failed'}）`,
        );
        await state.persist();
        return {
            ok: false,
            stage: 'verify',
            taskId,
            batch: true,
            reason: outcome.reason,
            diagnostic: outcome.diagnostic,
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    }

    const data = asObj(outcome.output, 'verify.batch.output');
    const rawResults = Array.isArray(data['results']) ? data['results'] : [];
    const bySubject = new Map<string, Record<string, unknown>>();
    for (const rawRes of rawResults) {
        if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) continue;
        const rec = rawRes as Record<string, unknown>;
        const sid = typeof rec['subjectId'] === 'string' ? rec['subjectId'].trim() : '';
        if (sid) bySubject.set(sid, rec);
    }
    const usedExecutor = outcome.executorUsed ?? decision.runner;
    const independenceDegraded =
        state.scanExecutors.size > 0 && state.scanExecutors.has(usedExecutor);
    const results = [];
    for (const item of batchItems) {
        const rec = bySubject.get(item.subjectId);
        if (!rec) {
            const fallbackRecord: VerifiedLead = {
                subjectId: item.subjectId,
                verdict: 'insufficient_evidence',
                reason: '批量复核输出未包含该线索结论',
                evidence: [],
                executor: usedExecutor,
            };
            state.verified.set(item.subjectId, fallbackRecord);
            results.push({
                subjectId: item.subjectId,
                verdict: fallbackRecord.verdict,
                reason: fallbackRecord.reason,
                evidence: [],
                evidenceErrors: ['批量复核结果缺失该 subjectId'],
                artifacts: [],
                artifactErrors: [],
            });
            continue;
        }
        const evaluated = await evaluateVerifiedLeadRecord(
            state,
            item.subjectId,
            rec,
            usedExecutor,
            false,
        );
        if (evaluated.ok) {
            results.push({
                subjectId: item.subjectId,
                verdict: evaluated.record.verdict,
                reason: evaluated.record.reason,
                evidence: evaluated.record.evidence,
                evidenceErrors: evaluated.evidenceErrors,
                artifacts: evaluated.artifacts,
                artifactErrors: evaluated.artifactErrors,
            });
        }
    }
    let confirmedCount = 0;
    let refutedCount = 0;
    let insufficientCount = 0;
    for (const v of state.verified.values()) {
        if (v.verdict === 'confirmed') confirmedCount += 1;
        else if (v.verdict === 'refuted') refutedCount += 1;
        else insufficientCount += 1;
    }
    const verifySummary = `已复核 ${String(state.verified.size)}/${String(state.leads.size)} 条（确认 ${String(confirmedCount)} / 驳回 ${String(refutedCount)} / 证据不足 ${String(insufficientCount)}）`;
    state.emitLog(`${taskId} 批量复核汇总：${verifySummary}`, {
        taskId,
        confirmedCount,
        refutedCount,
        insufficientCount,
    });
    state.reportStage('audit_verify', 'running', verifySummary);
    await state.persist();
    return {
        ok: true,
        stage: 'verify',
        taskId,
        batch: true,
        results,
        executorUsed: usedExecutor,
        ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
        independenceDegraded,
        circuitOpenRunners: [...state.failedRunners.keys()],
        clock: state.buildClock(),
    };
}

async function runVerifySingleStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    extraReqs: string[];
    decision: EffectiveRunnerDecision;
    remainingMs: number;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
}): Promise<unknown> {
    const { state, task, extraReqs, decision, remainingMs, signal, getHistory } = params;
    const subjectId = typeof task['subjectId'] === 'string' ? task['subjectId'].trim() : '';
    const lead = state.leads.get(subjectId);
    const history = lead ? null : await getHistory();
    const awaitingCandidate =
        !lead && history
            ? (history.byFindingId.get(subjectId) ?? history.byDirId.get(subjectId))
            : undefined;
    const isAwaitingExternal = Boolean(
        awaitingCandidate &&
            awaitingCandidate.meta.status === 'human_takeover' &&
            awaitingCandidate.meta.verification === 'awaiting',
    );
    if (!lead && !isAwaitingExternal) {
        throw new Error(
            `verify.subjectId 未在初审阶段登记且非待核验（human_takeover / awaiting）历史问题：${subjectId}`,
        );
    }

    const fallbackNav = lead
        ? { path: lead.path, line: lead.line }
        : {
              path:
                  awaitingCandidate?.meta.observations.at(-1)?.evidence[0]?.path ??
                  awaitingCandidate?.meta.targetFiles[0] ??
                  '',
              line: awaitingCandidate?.meta.observations.at(-1)?.evidence[0]?.line ?? 1,
          };

    const scenario =
        typeof task['scenario'] === 'string' ? task['scenario'].trim() : 'reachable_behavior';
    if (!scenario || scenario.length > 120 || /\r|\n/.test(scenario)) {
        throw new Error('verify.scenario 必须是简短单行中性场景标识（不超过 120 字符）');
    }
    const navigation = validateVerifyNavigation(task['navigation'], fallbackNav);
    const indexes = parseExpectationIndexes(
        task['expectationIndexes'],
        extraReqs.length,
        'verify.expectationIndexes',
    );
    const taskId = `verify-${String(++state.taskSeq)}`;
    state.completePrecedingStages('audit_verify');
    state.reportStage(
        'audit_verify',
        'running',
        `正在执行 ${taskId}（${decision.runner}，${subjectId}）`,
    );
    const expectedBehavior = isAwaitingExternal
        ? [
              `请针对场景 ${scenario} 独立核查：在 ${fallbackNav.path}:${String(fallbackNav.line)} 附近，原待核验问题是否已由当前基线代码真正修复（resolved）或仍然成立（confirmed），并给出可回读代码证据。`,
              ...indexes.map((i) => `额外业务约束：${extraReqs[i] ?? ''}`),
          ]
        : [
              `请针对场景 ${scenario} 独立核查：在 ${fallbackNav.path}:${String(fallbackNav.line)} 附近是否存在可触发的缺陷或冗余行为。`,
              ...indexes.map((i) => `额外业务约束：${extraReqs[i] ?? ''}`),
          ];

    const prompt = await renderAuditTemplate('verify', {
        auditId: state.options.auditId,
        baseRevision: state.options.baseRevision,
        scope: state.options.scope || '.',
        vcsType: state.options.vcs.type,
        taskId,
        subjectId,
        question: isAwaitingExternal
            ? `独立核验 ${fallbackNav.path}:${String(fallbackNav.line)}（场景：${scenario}）在当前基线上是否已解决或仍然存在，并附真实代码证据。`
            : `核查 ${fallbackNav.path}:${String(fallbackNav.line)}（场景：${scenario}）是否成立，以及实际触发前提与后果。`,
        navigation,
        expectedBehavior,
    });

    let outcome: StageRunOutcome;
    try {
        outcome = await runStageWithHandoffCleanup({
            state,
            stage: 'verify',
            decision,
            remainingMs,
            taskId,
            prompt,
            schema: isAwaitingExternal ? VERIFY_EXTERNAL_SCHEMA : VERIFY_SCHEMA,
            signal,
        });
    } catch (error) {
        if (error instanceof AuditStopUnknown) throw error;
        if (isAwaitingExternal && awaitingCandidate && !signal.aborted) {
            state.attemptedExternalVerifications.add(awaitingCandidate.meta.findingId);
            state.stageFailures += 1;
            await state.persist();
        }
        throw error;
    }
    if (isAwaitingExternal && awaitingCandidate && (outcome.ok || outcome.reason !== 'aborted')) {
        state.attemptedExternalVerifications.add(awaitingCandidate.meta.findingId);
    }
    if (!outcome.ok) {
        state.stageFailures += 1;
        state.reportStage(
            'audit_verify',
            'running',
            `${taskId} 复核未成功（${outcome.reason ?? 'failed'}）`,
        );
        await state.persist();
        return {
            ok: false,
            stage: 'verify',
            taskId,
            reason: outcome.reason,
            diagnostic: outcome.diagnostic,
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    }

    const data = asObj(outcome.output, 'verify.output');
    const usedExecutor = outcome.executorUsed ?? decision.runner;
    const independenceDegraded =
        state.scanExecutors.size > 0 && state.scanExecutors.has(usedExecutor);

    if (isAwaitingExternal && awaitingCandidate) {
        const rawVerdict = data['verdict'];
        if (
            rawVerdict !== 'confirmed' &&
            rawVerdict !== 'resolved' &&
            rawVerdict !== 'refuted' &&
            rawVerdict !== 'insufficient_evidence'
        ) {
            return {
                ok: false,
                stage: 'verify',
                taskId,
                reason: 'invalid_output',
                diagnostic: 'verify verdict 非法',
                circuitOpenRunners: [...state.failedRunners.keys()],
                clock: state.buildClock(),
            };
        }
        const reason = oneLine(String(data['reason'] ?? ''));
        const [checked, checkedArtifacts] = await Promise.all([
            verifyEvidenceList(state.options.vcs, state.options.baseRevision, data['evidence']),
            verifyArtifactList(state.options.root, state.options.auditId, data['artifacts']),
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
            findingId: awaitingCandidate.meta.findingId,
            verdict: mappedVerdict,
            reason:
                checked.errors.length > 0
                    ? `${reason}（证据校验提示：${checked.errors.join('；')}）`
                    : reason,
            evidence: checked.valid,
            ...(checkedArtifacts.valid.length > 0 ? { artifacts: checkedArtifacts.valid } : {}),
            executor: usedExecutor,
        };
        state.verifiedExternal.set(extRecord.findingId, extRecord);
        if (mappedVerdict === 'confirmed') {
            state.verified.set(subjectId, {
                subjectId,
                verdict: 'confirmed',
                reason: extRecord.reason,
                evidence: extRecord.evidence,
                ...(extRecord.artifacts ? { artifacts: extRecord.artifacts } : {}),
                executor: extRecord.executor,
            });
        }
        state.emitLog(
            `${taskId} 外部完成项复核（${extRecord.findingId}）：verdict=${extRecord.verdict}`,
            { taskId, findingId: extRecord.findingId, verdict: extRecord.verdict },
        );
        state.reportStage(
            'audit_verify',
            'running',
            `已复核外部完成项 ${String(state.verifiedExternal.size)} 条（最新 ${extRecord.findingId}: ${extRecord.verdict}）`,
        );
        await state.persist();
        return {
            ok: true,
            stage: 'verify',
            taskId,
            subjectId,
            findingId: extRecord.findingId,
            verdict: extRecord.verdict,
            reason: extRecord.reason,
            evidence: extRecord.evidence,
            evidenceErrors: checked.errors,
            artifacts: checkedArtifacts.valid,
            artifactErrors: checkedArtifacts.errors,
            executorUsed: usedExecutor,
            ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
            independenceDegraded,
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    }

    const evaluated = await evaluateVerifiedLeadRecord(state, subjectId, data, usedExecutor, true);
    if (!evaluated.ok) {
        return {
            ok: false,
            stage: 'verify',
            taskId,
            reason: 'invalid_output',
            diagnostic: 'verify verdict 非法',
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    }
    let singleConfirmed = 0;
    let singleRefuted = 0;
    let singleInsufficient = 0;
    for (const v of state.verified.values()) {
        if (v.verdict === 'confirmed') singleConfirmed += 1;
        else if (v.verdict === 'refuted') singleRefuted += 1;
        else singleInsufficient += 1;
    }
    const singleVerifySummary = `已复核 ${String(state.verified.size)}/${String(state.leads.size)} 条（确认 ${String(singleConfirmed)} / 驳回 ${String(singleRefuted)} / 证据不足 ${String(singleInsufficient)}）`;
    state.emitLog(
        `${taskId} 复核结果（${subjectId}）：verdict=${evaluated.record.verdict}；${singleVerifySummary}`,
        { taskId, subjectId, verdict: evaluated.record.verdict },
    );
    state.reportStage('audit_verify', 'running', singleVerifySummary);
    await state.persist();
    return {
        ok: true,
        stage: 'verify',
        taskId,
        subjectId,
        verdict: evaluated.record.verdict,
        reason: evaluated.record.reason,
        evidence: evaluated.record.evidence,
        evidenceErrors: evaluated.evidenceErrors,
        artifacts: evaluated.artifacts,
        artifactErrors: evaluated.artifactErrors,
        executorUsed: usedExecutor,
        ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
        independenceDegraded,
        circuitOpenRunners: [...state.failedRunners.keys()],
        clock: state.buildClock(),
    };
}

export async function runVerifyStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    decision: EffectiveRunnerDecision;
    remainingMs: number;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
}): Promise<unknown> {
    const { state, task, decision, remainingMs, signal, getHistory } = params;
    const forbiddenKeys = Object.keys(task).filter((k) => !ALLOWED_VERIFY_TASK_KEYS.has(k));
    if (forbiddenKeys.length > 0) {
        throw new Error(
            `verify.task 包含禁止透传的字段（防初审推理泄漏）：${forbiddenKeys.join(', ')}`,
        );
    }
    const extraReqs = state.options.note.trim()
        ? state.options.note
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
        : [];
    if (task['items'] !== undefined) {
        return runVerifyBatchStage({ state, task, extraReqs, decision, remainingMs, signal });
    }
    return runVerifySingleStage({
        state,
        task,
        extraReqs,
        decision,
        remainingMs,
        signal,
        getHistory,
    });
}
