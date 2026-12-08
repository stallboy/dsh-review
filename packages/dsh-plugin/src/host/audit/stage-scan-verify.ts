/**
 * 阶段 1 初审（auditScan）与阶段 2 受控中性独立复核（auditVerify）处理器（AC-HARNESS-READ / AC-RUNNER-01 / I17 / I18）：
 * - 初审记录每条线索的 `LeadRecord.scanExecutor`，为跨模型独立性判定提供精确依据；
 * - 复核支持中性 `question`（≤ 240 字）+ 可选定位链 `navigation[]`（缺省继承线索 `path:line`）+ 仅 Host 消费的 `isolate?: boolean`；
 * - Host 内部按 `auditMode` 严格保序拆批（`economy` ≤ 20，`deep` 相邻同文件普通线索静默微合批 ≤ 3）；
 * - 漏返 `subjectId` 归入 `skippedIds`（不误标 `insufficient_evidence`），撞死线/熔断/Headless 软时间片优雅截断绝不丢已完成成果。
 */

import type { AuditMode } from '@dsh-review/protocol';
import type { AuditHistorySnapshot } from '../domain/audit-history.js';
import type { ReviewPriority } from '../domain/types.js';
import { scopeCovers } from '../store/audit-archive.js';
import { REVIEW_PRIORITIES } from '../store/frontmatter.js';
import { oneLine, validSourcePath, withinScope } from '../store/stage-artifacts.js';
import { renderAuditTemplate } from './prompts.js';
import { verifyArtifactList, verifyEvidenceList } from './stage-evidence.js';
import type { AuditExecutor } from './stage-runner.js';
import { planAutoRunnerCandidates, runStageWithAutoRouting } from './stage-runner-dispatch.js';
import {
    ALLOWED_VERIFY_ITEM_KEYS,
    asObj,
    asStrArray,
    buildActionHint,
    ECONOMY_BATCH_STAGE_TIMEOUT_MS,
    parseRequirementIndexes,
    SCAN_SCHEMA,
    STAGE_MAX_TIMEOUT_MS,
    validateVerifyNavigation,
    VERIFY_BATCH_LIMIT,
    VERIFY_BATCH_SCHEMA,
    VERIFY_QUESTION_MAX_CHARS,
    type AuditStageState,
    type BatchStopReason,
    type LeadRecord,
    type NavigationPointer,
    type VerifiedLead,
} from './stage-state.js';

export interface PreparedVerifyItem {
    subjectId: string;
    lead: LeadRecord;
    question: string;
    navigation: NavigationPointer[];
    primaryFile: string;
    isMultiFile: boolean;
    isolate: boolean;
    requirementIndexes: number[];
}

/**
 * 严格保序复核拆批规划器（AC-HARNESS-READ / I17）：
 * - economy：按上限 20 顺序切片；
 * - deep：仅将相邻、主文件相同、非跨多文件调用链且未标记 `isolate` / 非 P0 的普通线索微合批（≤ 3 条）。
 */
export function planVerifyBatches(
    items: readonly PreparedVerifyItem[],
    mode: AuditMode,
): PreparedVerifyItem[][] {
    if (items.length === 0) return [];
    if (mode === 'economy') {
        const batches: PreparedVerifyItem[][] = [];
        const max = VERIFY_BATCH_LIMIT.economy;
        for (let i = 0; i < items.length; i += max) {
            batches.push(items.slice(i, i + max));
        }
        return batches;
    }

    const batches: PreparedVerifyItem[][] = [];
    const maxMicro = VERIFY_BATCH_LIMIT.deep;
    let i = 0;
    while (i < items.length) {
        const first = items[i];
        if (!first) break;
        const firstIsolated =
            first.isolate || first.lead.priorityHint === 'P0' || first.isMultiFile;
        if (firstIsolated) {
            batches.push([first]);
            i += 1;
            continue;
        }
        const group: PreparedVerifyItem[] = [first];
        i += 1;
        while (i < items.length && group.length < maxMicro) {
            const next = items[i];
            if (!next) break;
            const nextIsolated =
                next.isolate || next.lead.priorityHint === 'P0' || next.isMultiFile;
            if (nextIsolated || next.primaryFile !== first.primaryFile) break;
            group.push(next);
            i += 1;
        }
        batches.push(group);
    }
    return batches;
}

export async function runScanStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    remainingMs: number;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
    explicitRunner?: AuditExecutor;
}): Promise<unknown> {
    const { state, task, remainingMs, signal, getHistory, explicitRunner } = params;

    if (state.options.trigger === 'scheduled') {
        const history = await getHistory();
        if (history.awaitingVerification.length > 0 && !state.historyReviewCompleted) {
            const pendingAwaiting = history.awaitingVerification
                .map((item) => item.findingId)
                .filter((fid) => !state.attemptedExternalVerifications.has(fid));
            if (pendingAwaiting.length > 0) {
                throw new Error(
                    `定时审查派发全仓 auditScan 前必须先完成阶段 0 auditHistoryReview 核验待核验外部完成项：尚未核验 ${pendingAwaiting.join(', ')}`,
                );
            }
        }
    }

    const rawTaskScope = asStrArray(
        task['taskScope'] ?? task['scope'] ?? [state.options.scope || '.'],
        'taskScope',
    );
    const taskScope = rawTaskScope.map((p) => {
        const normalized = p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
        return normalized || '.';
    });
    for (const p of taskScope) {
        if (p !== '.' && (!validSourcePath(p) || !withinScope(state.options.scope, p))) {
            throw new Error(`auditScan.taskScope 超出本轮范围或路径非法：${p}`);
        }
    }
    const scenarios = asStrArray(task['scenarios'] ?? [], 'scenarios');
    const questions = asStrArray(task['questions'] ?? [], 'questions');
    const constraints = asStrArray(task['constraints'] ?? task['ignore'] ?? [], 'constraints');

    const route = planAutoRunnerCandidates(state, {
        ...(explicitRunner ? { explicitRunner } : {}),
    });
    const taskId = `scan-${String(++state.taskSeq)}`;
    state.completePrecedingStages('audit_scan');
    state.reportStage(
        'audit_scan',
        'running',
        `正在执行 ${taskId}（${route.candidates[0] ?? 'none'}）`,
    );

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

    const outcome = await runStageWithAutoRouting({
        state,
        stage: 'scan',
        route,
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
        const clock = state.buildClock();
        const stopReason: BatchStopReason | undefined =
            outcome.reason === 'unavailable' || outcome.reason === 'auth'
                ? 'all_runners_unavailable'
                : outcome.reason === 'aborted'
                  ? 'aborted'
                  : undefined;
        const actionHint = buildActionHint(clock, stopReason);
        return {
            ok: false,
            stage: 'scan',
            taskId,
            reason: outcome.reason,
            diagnostic: outcome.diagnostic,
            ...(outcome.executorUsed ? { executorUsed: outcome.executorUsed } : {}),
            ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
            executorsUsed: outcome.executorUsed ? [outcome.executorUsed] : [],
            clock,
            ...(actionHint ? { actionHint } : {}),
        };
    }

    const usedExecutor = outcome.executorUsed ?? route.candidates[0] ?? 'dsh-subagent';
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
        // 多次局部补扫或与阶段 0 findingId 同名时确定性消歧，防止静默覆写既有线索或混淆病历本状态。
        let uniqueLeadId = leadId;
        if (
            state.leads.has(uniqueLeadId) ||
            state.verified.has(uniqueLeadId) ||
            state.verifiedExternal.has(uniqueLeadId)
        ) {
            let suffix = 2;
            const base = leadId.slice(0, 56);
            while (
                state.leads.has(`${base}-${String(suffix)}`) ||
                state.verified.has(`${base}-${String(suffix)}`) ||
                state.verifiedExternal.has(`${base}-${String(suffix)}`)
            ) {
                suffix += 1;
            }
            uniqueLeadId = `${base}-${String(suffix)}`;
        }
        const lead: LeadRecord = {
            leadId: uniqueLeadId,
            entry: oneLine(String(r['entry'] ?? '')),
            path: file,
            line,
            precondition: oneLine(String(r['precondition'] ?? '')),
            expected: oneLine(String(r['expected'] ?? '')),
            impact: oneLine(String(r['impact'] ?? '')),
            ...(priorityHint ? { priorityHint } : {}),
            scanExecutor: usedExecutor,
        };
        state.leads.set(uniqueLeadId, lead);
        registered.push(lead);
    }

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
    const clock = state.buildClock();
    const actionHint = buildActionHint(clock);
    const degraded = outcome.degradedFrom
        ? [
              `${outcome.degradedFrom} -> ${usedExecutor}${outcome.degradedReason ? ` (${outcome.degradedReason})` : ''}`,
          ]
        : [];
    return {
        ok: true,
        stage: 'scan',
        taskId,
        executorUsed: usedExecutor,
        executorsUsed: [usedExecutor],
        ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
        ...(degraded.length > 0 ? { degraded } : {}),
        leads: registered,
        coverage: Array.isArray(data['coverage']) ? data['coverage'] : [],
        limits: Array.isArray(data['limits']) ? data['limits'] : [],
        clock,
        ...(actionHint ? { actionHint } : {}),
    };
}

async function evaluateVerifiedLeadRecord(
    state: AuditStageState,
    item: PreparedVerifyItem,
    rec: Record<string, unknown>,
    usedExecutor: AuditExecutor,
): Promise<{
    record: VerifiedLead;
    evidenceErrors: string[];
    artifacts: Awaited<ReturnType<typeof verifyArtifactList>>['valid'];
    artifactErrors: string[];
}> {
    const rawVerdict = rec['verdict'];
    const isValidVerdict =
        rawVerdict === 'confirmed' ||
        rawVerdict === 'refuted' ||
        rawVerdict === 'insufficient_evidence';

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

    const leadScanExecutor = item.lead.scanExecutor;
    const independenceDegraded = leadScanExecutor
        ? leadScanExecutor === usedExecutor
        : state.scanExecutors.size > 0 && state.scanExecutors.has(usedExecutor);

    const record: VerifiedLead = {
        subjectId: item.subjectId,
        verdict: finalVerdict,
        reason:
            checked.errors.length > 0
                ? `${reason}（证据校验提示：${checked.errors.join('；')}）`
                : reason,
        evidence: checked.valid,
        ...(checkedArtifacts.valid.length > 0 ? { artifacts: checkedArtifacts.valid } : {}),
        executor: usedExecutor,
        independenceDegraded,
    };
    state.verified.set(item.subjectId, record);
    return {
        record,
        evidenceErrors: checked.errors,
        artifacts: checkedArtifacts.valid,
        artifactErrors: checkedArtifacts.errors,
    };
}

export async function runVerifyStage(params: {
    state: AuditStageState;
    task: Record<string, unknown>;
    remainingMs: number;
    signal: AbortSignal;
    explicitRunner?: AuditExecutor;
}): Promise<unknown> {
    const { state, task, signal, explicitRunner } = params;
    const rawItems = task['items'];
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
        throw new Error('auditVerify.items 必须是非空对象数组');
    }

    const extraReqs = state.options.note.trim()
        ? state.options.note
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
        : [];

    const seenIds = new Set<string>();
    const preparedItems: PreparedVerifyItem[] = rawItems.map((rawItem, idx) => {
        const obj = asObj(rawItem, `auditVerify.items[${String(idx)}]`);
        const forbidden = Object.keys(obj).filter((k) => !ALLOWED_VERIFY_ITEM_KEYS.has(k));
        if (forbidden.length > 0) {
            throw new Error(
                `auditVerify.items[${String(idx)}] 包含禁止透传的字段（防初审推理泄漏）：${forbidden.join(', ')}`,
            );
        }
        const subjectId = typeof obj['subjectId'] === 'string' ? obj['subjectId'].trim() : '';
        const lead = state.leads.get(subjectId);
        if (!lead) {
            throw new Error(
                `auditVerify.items[${String(idx)}].subjectId 必须是已登记的初审线索：${subjectId}`,
            );
        }
        if (seenIds.has(subjectId)) {
            throw new Error(`auditVerify.items 包含重复的 subjectId：${subjectId}`);
        }
        seenIds.add(subjectId);

        const rawQuestion = typeof obj['question'] === 'string' ? obj['question'].trim() : '';
        const question = rawQuestion.replace(/\s+/g, ' ').trim();
        if (!question || question.length > VERIFY_QUESTION_MAX_CHARS) {
            throw new Error(
                `auditVerify.items[${String(idx)}].question 必须是非空中性待证问题且不超过 ${String(VERIFY_QUESTION_MAX_CHARS)} 字符`,
            );
        }
        const navigation = validateVerifyNavigation(obj['navigation'], {
            path: lead.path,
            line: lead.line,
        });
        const uniqueFiles = new Set(navigation.map((n) => n.path));
        const primaryFile = navigation[0]?.path ?? lead.path;
        const isMultiFile = uniqueFiles.size > 1;
        const isolateRaw = obj['isolate'];
        if (isolateRaw !== undefined && typeof isolateRaw !== 'boolean') {
            throw new Error(`auditVerify.items[${String(idx)}].isolate 必须是布尔值`);
        }
        const requirementIndexes = parseRequirementIndexes(
            obj['requirementIndexes'],
            extraReqs.length,
            `auditVerify.items[${String(idx)}].requirementIndexes`,
        );
        return {
            subjectId,
            lead,
            question,
            navigation,
            primaryFile,
            isMultiFile,
            isolate: isolateRaw === true,
            requirementIndexes,
        };
    });

    const batches = planVerifyBatches(preparedItems, state.auditMode);
    const callStartedAt = Date.now();
    const completedResults: Array<Record<string, unknown>> = [];
    const skippedIds: string[] = [];
    const executorsUsed = new Set<AuditExecutor>();
    const degradedNotes: string[] = [];
    let anyIndependenceDegraded = false;
    let lastExecutorUsed: AuditExecutor | undefined;
    let lastDegradedFrom: AuditExecutor | undefined;
    let lastDiagnostic: string | undefined;
    let stopReason: BatchStopReason | undefined;

    for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
        const batch = batches[bIdx] ?? [];
        const restItems = batches.slice(bIdx).flat();

        if (signal.aborted) {
            stopReason = 'aborted';
            for (const it of restItems) skippedIds.push(it.subjectId);
            break;
        }
        const leftMs = Math.max(0, Date.parse(state.options.deadlineAt) - Date.now());
        if (leftMs <= 10_000) {
            stopReason = 'deadline';
            for (const it of restItems) skippedIds.push(it.subjectId);
            break;
        }
        if (bIdx > 0 && state.buildClock().shouldWrapUp) {
            stopReason = 'wrap_up';
            for (const it of restItems) skippedIds.push(it.subjectId);
            break;
        }
        if (
            state.options.isHeadlessChannel &&
            bIdx > 0 &&
            Date.now() - callStartedAt >= state.headlessSliceSoftLimitMs
        ) {
            stopReason = 'slice_budget';
            for (const it of restItems) skippedIds.push(it.subjectId);
            break;
        }

        const avoidExecutors = new Set<AuditExecutor>();
        for (const it of batch) {
            if (it.lead.scanExecutor) avoidExecutors.add(it.lead.scanExecutor);
        }
        const route = planAutoRunnerCandidates(state, {
            ...(avoidExecutors.size > 0 ? { avoidExecutors } : {}),
            ...(explicitRunner ? { explicitRunner } : {}),
        });
        if (route.circuitShortCircuit || route.candidates.length === 0) {
            stopReason = 'all_runners_unavailable';
            lastDiagnostic = route.circuitShortCircuit?.diagnostic ?? '无可用阶段执行器';
            for (const it of restItems) skippedIds.push(it.subjectId);
            break;
        }

        const taskId = `verify-${String(++state.taskSeq)}`;
        state.completePrecedingStages('audit_verify');
        state.reportStage(
            'audit_verify',
            'running',
            `正在执行 ${taskId}（${route.candidates[0] ?? 'auto'}，本批 ${String(batch.length)} 条）`,
        );

        const promptItems = batch.map((it) => ({
            subjectId: it.subjectId,
            question: it.question,
            navigation: it.navigation,
            expectedBehavior: [
                `以反证视角独立核查 ${it.primaryFile} 附近是否存在待验证行为，并在 results[] 中返回对应 subjectId 的 verdict、reason、evidence（仅基线业务源码）与可选 artifacts。`,
                ...it.requirementIndexes.map((idx) => `额外业务约束：${extraReqs[idx] ?? ''}`),
            ],
        }));

        const prompt = await renderAuditTemplate('verify', {
            auditId: state.options.auditId,
            baseRevision: state.options.baseRevision,
            scope: state.options.scope || '.',
            vcsType: state.options.vcs.type,
            taskId,
            items: promptItems,
        });

        const outcome = await runStageWithAutoRouting({
            state,
            stage: 'verify',
            route,
            remainingMs: leftMs,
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
            lastDiagnostic = outcome.diagnostic;
            if (outcome.executorUsed) lastExecutorUsed = outcome.executorUsed;
            if (outcome.degradedFrom) lastDegradedFrom = outcome.degradedFrom;
            state.reportStage(
                'audit_verify',
                'running',
                `${taskId} 复核未成功（${outcome.reason ?? 'failed'}）`,
            );
            for (const it of batch) skippedIds.push(it.subjectId);
            await state.persist();
            if (outcome.reason === 'aborted') {
                stopReason = 'aborted';
                for (const it of batches.slice(bIdx + 1).flat()) skippedIds.push(it.subjectId);
                break;
            }
            if (outcome.reason === 'unavailable' || outcome.reason === 'auth') {
                stopReason = 'all_runners_unavailable';
                for (const it of batches.slice(bIdx + 1).flat()) skippedIds.push(it.subjectId);
                break;
            }
            continue;
        }

        const usedExecutor = outcome.executorUsed ?? route.candidates[0] ?? 'dsh-subagent';
        lastExecutorUsed = usedExecutor;
        if (outcome.degradedFrom) {
            lastDegradedFrom = outcome.degradedFrom;
            degradedNotes.push(
                `${outcome.degradedFrom} -> ${usedExecutor}${outcome.degradedReason ? ` (${outcome.degradedReason})` : ''}`,
            );
        }
        executorsUsed.add(usedExecutor);

        const data = asObj(outcome.output, 'verify.output');
        const rawResults = Array.isArray(data['results']) ? data['results'] : [];
        const bySubject = new Map<string, Record<string, unknown>>();
        for (const rawRes of rawResults) {
            if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) continue;
            const rec = rawRes as Record<string, unknown>;
            const sid = typeof rec['subjectId'] === 'string' ? rec['subjectId'].trim() : '';
            if (sid) bySubject.set(sid, rec);
        }

        for (const it of batch) {
            const rec = bySubject.get(it.subjectId);
            if (!rec) {
                // AC-HARNESS-READ：批量复核漏返条目必须归入 skippedIds，绝不静默误标为 insufficient_evidence。
                skippedIds.push(it.subjectId);
                continue;
            }
            const evaluated = await evaluateVerifiedLeadRecord(state, it, rec, usedExecutor);
            if (evaluated.record.independenceDegraded) anyIndependenceDegraded = true;
            completedResults.push({
                subjectId: it.subjectId,
                verdict: evaluated.record.verdict,
                reason: evaluated.record.reason,
                evidence: evaluated.record.evidence,
                evidenceErrors: evaluated.evidenceErrors,
                artifacts: evaluated.artifacts,
                artifactErrors: evaluated.artifactErrors,
                executorUsed: usedExecutor,
                independenceDegraded: Boolean(evaluated.record.independenceDegraded),
            });
        }

        let verifiedLeadsCount = 0;
        let confirmedCount = 0;
        let refutedCount = 0;
        let insufficientCount = 0;
        for (const leadId of state.leads.keys()) {
            const v = state.verified.get(leadId);
            if (!v) continue;
            verifiedLeadsCount += 1;
            if (v.verdict === 'confirmed') confirmedCount += 1;
            else if (v.verdict === 'refuted') refutedCount += 1;
            else insufficientCount += 1;
        }
        const verifySummary = `已复核 ${String(verifiedLeadsCount)}/${String(state.leads.size)} 条（确认 ${String(confirmedCount)} / 驳回 ${String(refutedCount)} / 证据不足 ${String(insufficientCount)}）`;
        state.emitLog(`${taskId} 复核汇总：${verifySummary}`, {
            taskId,
            confirmedCount,
            refutedCount,
            insufficientCount,
            skipped: skippedIds.length,
        });
        state.reportStage('audit_verify', 'running', verifySummary);
        await state.persist();
    }

    const clock = state.buildClock();
    const actionHint = buildActionHint(clock, stopReason, skippedIds.length);
    const ok = completedResults.length > 0 || skippedIds.length === 0;
    return {
        ok,
        stage: 'verify',
        completedResults,
        skippedIds,
        ...(stopReason ? { stopReason } : {}),
        ...(lastDiagnostic && !ok ? { diagnostic: lastDiagnostic } : {}),
        ...(lastExecutorUsed ? { executorUsed: lastExecutorUsed } : {}),
        ...(lastDegradedFrom ? { degradedFrom: lastDegradedFrom } : {}),
        executorsUsed: [...executorsUsed],
        ...(degradedNotes.length > 0 ? { degraded: degradedNotes } : {}),
        independenceDegraded: anyIndependenceDegraded,
        clock,
        ...(actionHint ? { actionHint } : {}),
    };
}
