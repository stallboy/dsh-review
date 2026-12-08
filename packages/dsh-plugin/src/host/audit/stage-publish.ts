/**
 * 阶段 4 产物发布与重启收缩发布统一引擎（AC-MEMORY-01 / AC-AUDIT-01 / AC-RUNNER-01 / I15 / I17 / I20）：
 * - 取消“未调用 queryAuditHistory 即拒绝发布”的强制打卡门禁，保留确定性指纹查重兜底；
 * - 自动合并阶段 0 已写入病历本的 `verifiedExternal`（含配额截断 `unverified`），总调度无需重抄；
 * - 放开 `summary`/`rootCause`/`repairPlan` 多行 Markdown，落盘前统一经 `sanitizeMarkdownSection` 确定性清洗；
 * - 若本轮已确认发现全部落入单执行器自审自核，由 Host 确定性向 `coverage` 补充独立性降级披露。
 */

import type { AuditHistorySnapshot } from '../domain/audit-history.js';
import { FINDING_ID_PATTERN } from '../domain/invariants.js';
import {
    buildIssuePublication,
    ensureModuleTitlePrefix,
    resolveIssueModule,
    sanitizeMarkdownSection,
    type PublishedFindingInput,
    type PublishedPatchProposal,
    type ReviewedExternalFindingInput,
} from '../domain/issue-publication.js';
import { findDuplicateRejection } from '../domain/memory.js';
import { parsePatch } from '../domain/patch.js';
import type { ReviewersConfig } from '../domain/reviewers.js';
import type { AuditType, IssueEvidence, IssueKind, ReviewPriority } from '../domain/types.js';
import { AuditArchive } from '../store/audit-archive.js';
import { AUDIT_TYPES, ISSUE_KINDS, REVIEW_PRIORITIES } from '../store/frontmatter.js';
import { oneLine, publishStageArtifacts } from '../store/stage-artifacts.js';
import { verifyEvidenceList } from './stage-evidence.js';
import { asObj, asStrArray, AuditStageState } from './stage-state.js';

function checkDuplicateRejectionForFinding(params: {
    findingId: string;
    title: string;
    module?: string;
    auditType: AuditType;
    evidence: readonly IssueEvidence[];
    proposals: readonly PublishedPatchProposal[];
    history: AuditHistorySnapshot;
    rejectionMemoryDays: number;
}) {
    const candidateTargets = [
        ...new Set([
            ...params.evidence.map((e) => e.path),
            ...params.proposals.flatMap((p) => parsePatch(p.patchText).paths),
        ]),
    ];
    const resolvedMod = resolveIssueModule({
        ...(params.module ? { module: params.module } : {}),
        title: params.title,
        targetFiles: candidateTargets,
    });
    const fullTitle = ensureModuleTitlePrefix(resolvedMod, params.title);
    return findDuplicateRejection(
        {
            id: '',
            meta: {
                findingId: params.findingId,
                module: resolvedMod,
                targetFiles: candidateTargets,
                auditType: params.auditType,
                title: fullTitle,
            },
        },
        params.history.allCandidates,
        params.rejectionMemoryDays,
    );
}

/** 基于本机持久态构建重启收缩发布载荷（纳入已确认 finding、阶段 0 外部复核与独立性降级披露）。 */
export async function buildRecoveryPublicationPayload(
    state: AuditStageState,
    getHistory: () => Promise<AuditHistorySnapshot>,
    getReviewers: () => Promise<ReviewersConfig>,
): Promise<Record<string, unknown> | null> {
    const confirmed = [...state.verified.values()].filter((v) => v.verdict === 'confirmed');
    if (state.scanCount === 0 && state.verifiedExternal.size === 0) return null;
    const history = await getHistory();
    const reviewers = await getReviewers().catch(() => null);
    const skippedDuplicates: string[] = [];
    const findings: Array<Record<string, unknown>> = [];

    for (const record of confirmed) {
        const lead = state.leads.get(record.subjectId);
        const proposals = state.proposalsBySubject.get(record.subjectId) ?? [];
        const hasProposals = proposals.length > 0;
        // 阶段 0 确认的外部完成项在未产出新补丁时交由 reviewedFindings[] 无损保留既有字段与正文（仅翻转 awaiting -> in_progress）。
        if (state.verifiedExternal.has(record.subjectId) && !hasProposals) {
            continue;
        }
        const findingId =
            proposals[0]?.findingId ??
            (state.verifiedExternal.has(record.subjectId) ? record.subjectId : undefined);
        const existingIssue = history.allCandidates.find(
            (item) => !item.parseError && item.meta.findingId === (findingId ?? record.subjectId),
        );
        const auditType =
            proposals[0]?.proposal.auditType ?? existingIssue?.meta.auditType ?? 'bugfix';
        const title = existingIssue
            ? existingIssue.meta.title
            : oneLine(
                  lead?.impact || lead?.entry || record.reason || `已核验问题 ${record.subjectId}`,
              ).slice(0, 120);
        if (!existingIssue && reviewers?.valid) {
            const dup = checkDuplicateRejectionForFinding({
                findingId: findingId ?? record.subjectId,
                title,
                auditType,
                evidence: record.evidence,
                proposals: proposals.map((p) => p.proposal),
                history,
                rejectionMemoryDays: reviewers.rejectionMemoryDays,
            });
            if (dup) {
                skippedDuplicates.push(`${record.subjectId}（命中负向记忆 ${dup.candidateId}）`);
                continue;
            }
        }
        findings.push({
            subjectId: record.subjectId,
            ...(findingId ? { findingId } : {}),
            auditType,
            title,
            priority: existingIssue?.meta.priority ?? lead?.priorityHint ?? 'P2',
            kind: hasProposals ? 'repair' : 'confirm',
            summary: existingIssue?.sections.problem.trim() || record.reason,
            rootCause: existingIssue?.sections.rootCause.trim() || record.reason,
            repairPlan: hasProposals
                ? proposals[0]?.proposal.summary ||
                  existingIssue?.sections.solution.trim() ||
                  record.reason
                : existingIssue?.sections.solution.trim() ||
                  `本轮审查因节点中断由持久化核验状态收缩交付；请根据复核证据处理：${record.reason}`,
        });
    }

    const reviewedFindings: Array<Record<string, unknown>> = [];
    const coveredExternal = new Set<string>();
    for (const ext of state.verifiedExternal.values()) {
        coveredExternal.add(ext.findingId);
        reviewedFindings.push({
            findingId: ext.findingId,
            status: ext.verdict,
            reason: ext.reason || '节点中断后沿用已完成的独立外部复核结果',
        });
    }
    if (state.options.trigger === 'scheduled') {
        for (const item of history.awaitingVerification) {
            if (coveredExternal.has(item.findingId)) continue;
            reviewedFindings.push({
                findingId: item.findingId,
                status: 'unverified',
                reason: '节点中断后基于持久化状态自动收缩交付，本项尚未完成独立复核',
            });
        }
    }

    const unverifiedIds = [...state.leads.keys()].filter((id) => !state.verified.has(id));
    const verifiedLeadCount = [...state.leads.keys()].filter((id) => state.verified.has(id)).length;
    const coverage = [
        `本轮审查在节点重启后基于持久化阶段状态完成收缩发布（已完成 ${String(state.scanCount)} 次初审，独立核验 ${String(verifiedLeadCount)}/${String(state.leads.size)} 条线索，确认 ${String(confirmed.length)} 条，外部复核 ${String(state.verifiedExternal.size)} 条）。`,
        ...(state.historyReviewTruncated
            ? ['阶段 0 历史核验触及配额上限，未核验外部项已记为 unverified 留待下轮。']
            : []),
        ...(unverifiedIds.length > 0
            ? [`未完成独立复核的悬置线索（不得直接采信）：${unverifiedIds.join(', ')}`]
            : []),
        ...(skippedDuplicates.length > 0
            ? [`重启收缩发布跳过命中负向记忆的新发现：${skippedDuplicates.join('；')}`]
            : []),
    ];
    return {
        findings,
        reviewedFindings,
        coverage,
        requirements: [],
        history: ['重启后自动收缩交付，沿用本轮已核验阶段产物。'],
    };
}

export async function publishAuditPayload(params: {
    state: AuditStageState;
    rawPublication: unknown;
    isRecovery: boolean;
    getHistory: () => Promise<AuditHistorySnapshot>;
    getReviewers: () => Promise<ReviewersConfig>;
}): Promise<unknown> {
    const { state, rawPublication, getHistory, getReviewers } = params;
    state.completePrecedingStages('audit_publish');
    state.reportStage('audit_publish', 'running', '正在校验并归档本轮审查产物');
    const pub = asObj(rawPublication, 'publication');
    const rawFindings = Array.isArray(pub['findings']) ? pub['findings'] : [];
    const coverageLines = asStrArray(pub['coverage'] ?? [], 'coverage');
    const requirementLines = asStrArray(pub['requirements'] ?? [], 'requirements');
    const historyLines = asStrArray(pub['history'] ?? [], 'history');

    const [history, reviewers] = await Promise.all([getHistory(), getReviewers()]);
    const existingDirIds = new Set(
        await state.options.store.listCandidateIds(state.options.source),
    );
    const findings: PublishedFindingInput[] = [];
    const publishedSubjectIds: string[] = [];

    for (const rawItem of rawFindings) {
        const item = asObj(rawItem, 'findings[]');
        const subjectId = typeof item['subjectId'] === 'string' ? item['subjectId'].trim() : '';
        const verified = state.verified.get(subjectId);
        if (verified?.verdict !== 'confirmed') {
            throw new Error(`发布发现 ${subjectId} 未通过独立复核 confirmed`);
        }
        publishedSubjectIds.push(subjectId);

        const rawKind = typeof item['kind'] === 'string' ? item['kind'].trim() : '';
        if (!ISSUE_KINDS.includes(rawKind as IssueKind)) {
            throw new Error(`非法分类：${rawKind || '(空)'}（仅支持 repair / confirm）`);
        }
        const issueKind = rawKind as IssueKind;

        const priority = (
            typeof item['priority'] === 'string' ? item['priority'].trim() : 'P2'
        ) as ReviewPriority;
        if (!REVIEW_PRIORITIES.includes(priority)) {
            throw new Error(`非法优先级：${priority}`);
        }

        const rawFindingId =
            typeof item['findingId'] === 'string' && item['findingId'].trim()
                ? item['findingId'].trim()
                : subjectId
                      .toLowerCase()
                      .replace(/[^a-z0-9-]+/g, '-')
                      .replace(/^-+|-+$/g, '');
        if (!FINDING_ID_PATTERN.test(rawFindingId)) {
            throw new Error(`findingId 格式非法：${rawFindingId}`);
        }

        const existingIssue = history.byFindingId.get(rawFindingId);
        // 阶段 0 轻量扫描跳过了 closed 历史补丁字节校验；在准备跨轮重开某个 closed 问题前按需补跑单条全量校验，提前拦截损坏目录。
        if (existingIssue?.meta.status === 'closed') {
            const fullClosedErrors = await state.options.store.validateFullCandidate(
                existingIssue,
                state.options.source,
            );
            if (fullClosedErrors.length > 0) {
                throw new Error(
                    `历史已关闭问题 ${existingIssue.id} 记录损坏，无法重开：${fullClosedErrors.join('；')}`,
                );
            }
        }
        const registeredProposals = (state.proposalsBySubject.get(subjectId) ?? []).map(
            (r) => r.proposal,
        );
        const effectiveKind: IssueKind =
            issueKind === 'repair' && registeredProposals.length === 0 ? 'confirm' : issueKind;
        const dependsOnRaw =
            typeof item['dependsOn'] === 'string' && item['dependsOn'].trim()
                ? item['dependsOn'].trim()
                : null;
        const unresolvedDependsOn =
            dependsOnRaw && !history.closedFindingIds.has(dependsOnRaw) ? dependsOnRaw : null;

        let finalKind: IssueKind = effectiveKind;
        let finalProposals = effectiveKind === 'repair' ? registeredProposals : [];
        if (unresolvedDependsOn) {
            finalKind = 'confirm';
            finalProposals = [];
        }
        if (existingIssue?.meta.status === 'rejected') {
            finalProposals = [];
        }

        let auditType: AuditType;
        if (item['auditType'] !== undefined && item['auditType'] !== '') {
            const rawAuditType =
                typeof item['auditType'] === 'string' ? item['auditType'].trim() : '';
            if (!AUDIT_TYPES.includes(rawAuditType as AuditType)) {
                throw new Error(`非法审查类型 auditType：${String(item['auditType'])}`);
            }
            auditType = rawAuditType as AuditType;
        } else {
            auditType = finalProposals[0]?.auditType ?? 'bugfix';
        }

        const rawTitle = oneLine(String(item['title'] ?? rawFindingId));
        const explicitModule =
            typeof item['module'] === 'string' && item['module'].trim()
                ? item['module'].trim()
                : undefined;

        if (!existingIssue) {
            const dup = checkDuplicateRejectionForFinding({
                findingId: rawFindingId,
                title: rawTitle,
                ...(explicitModule ? { module: explicitModule } : {}),
                auditType,
                evidence: verified.evidence,
                proposals: finalProposals,
                history,
                rejectionMemoryDays: reviewers.rejectionMemoryDays,
            });
            if (dup) {
                throw new Error(
                    `新发现 ${rawFindingId} 命中负向记忆窗口内同指纹拒绝记录，拒绝重复发布：原记录 ${dup.candidateId}（findingId=${dup.findingId}，rejectedAt=${dup.rejectedAt}，category=${dup.category}，reason=${dup.reason}）`,
                );
            }
        }

        const baseRepairPlan = sanitizeMarkdownSection(
            String(item['repairPlan'] ?? item['decision'] ?? ''),
        );
        const artifactNote =
            verified.artifacts && verified.artifacts.length > 0
                ? `归档取证产物：${verified.artifacts.map((a) => `${a.path}（${a.summary}）`).join('；')}`
                : '';
        const repairPlan = artifactNote
            ? baseRepairPlan
                ? `${baseRepairPlan}\n\n${artifactNote}`
                : artifactNote
            : baseRepairPlan;

        // AC-AUDIT-01：放开多行 Markdown 正文并统一经 sanitizeMarkdownSection 确定性清洗，不再以 oneLine 压扁换行。
        const problemSummary =
            sanitizeMarkdownSection(String(item['summary'] ?? '')) || verified.reason;
        const rootCause =
            sanitizeMarkdownSection(String(item['rootCause'] ?? '')) || verified.reason;

        findings.push({
            findingId: rawFindingId,
            title: rawTitle,
            ...(explicitModule ? { module: explicitModule } : {}),
            auditType,
            issueKind: finalKind,
            dependsOn: finalKind === 'confirm' ? unresolvedDependsOn : null,
            priority,
            reason: verified.reason,
            problemSummary,
            rootCause,
            repairPlan,
            tags: Array.isArray(item['tags']) ? asStrArray(item['tags'], 'tags') : [],
            evidence: verified.evidence,
            proposals: finalProposals,
        });
    }

    const reviewedExternal: ReviewedExternalFindingInput[] = [];
    const coveredExternalIds = new Set<string>();
    if (Array.isArray(pub['reviewedFindings'])) {
        for (const rawRev of pub['reviewedFindings']) {
            const rev = asObj(rawRev, 'reviewedFindings[]');
            const rawRef =
                typeof rev['findingId'] === 'string' && rev['findingId'].trim()
                    ? rev['findingId'].trim()
                    : typeof rev['id'] === 'string'
                      ? rev['id'].trim()
                      : '';
            const matchedExisting = history.byFindingId.get(rawRef) ?? history.byDirId.get(rawRef);
            const findingId = matchedExisting?.meta.findingId ?? rawRef;
            const status = rev['status'];
            const requestedVerdict: ReviewedExternalFindingInput['verdict'] =
                status === 'resolved'
                    ? 'resolved'
                    : status === 'confirmed'
                      ? 'confirmed'
                      : 'unverified';
            const verifiedExt = state.verifiedExternal.get(findingId);
            const verifiedLead =
                state.verified.get(findingId) ??
                (matchedExisting ? state.verified.get(matchedExisting.id) : undefined);

            if (requestedVerdict === 'resolved' || requestedVerdict === 'confirmed') {
                if (verifiedExt && verifiedExt.verdict === requestedVerdict) {
                    coveredExternalIds.add(findingId);
                    reviewedExternal.push({
                        findingId,
                        verdict: verifiedExt.verdict,
                        reason: oneLine(String(rev['reason'] ?? verifiedExt.reason)),
                        evidence: verifiedExt.evidence,
                    });
                    continue;
                }
                if (
                    requestedVerdict === 'confirmed' &&
                    verifiedLead &&
                    verifiedLead.verdict === 'confirmed'
                ) {
                    coveredExternalIds.add(findingId);
                    reviewedExternal.push({
                        findingId,
                        verdict: 'confirmed',
                        reason: oneLine(String(rev['reason'] ?? verifiedLead.reason)),
                        evidence: verifiedLead.evidence,
                    });
                    continue;
                }
                throw new Error(
                    `外部完成项 ${findingId} 声明结论 ${requestedVerdict} 但尚未通过阶段 0 auditHistoryReview 独立核验，请先执行 auditHistoryReview`,
                );
            }

            if (state.options.trigger === 'scheduled') {
                if (status !== 'unverified') {
                    throw new Error(
                        `定时审查中外部完成项 ${findingId} 的 reviewedFindings.status 非法：${String(status ?? '(空)')}（须为 resolved / confirmed / unverified）`,
                    );
                }
                const rawReason = typeof rev['reason'] === 'string' ? oneLine(rev['reason']) : '';
                if (!rawReason) {
                    throw new Error(
                        `定时审查中外部完成项 ${findingId} 标记为 unverified 时必须附具体未核验理由（reason）`,
                    );
                }
            }

            const rawEv = rev['evidence']
                ? Array.isArray(rev['evidence'])
                    ? rev['evidence']
                    : [rev['evidence']]
                : [];
            const checked = await verifyEvidenceList(
                state.options.vcs,
                state.options.baseRevision,
                rawEv,
            );
            coveredExternalIds.add(findingId);
            reviewedExternal.push({
                findingId,
                verdict: 'unverified',
                reason: oneLine(String(rev['reason'] ?? '外部完成项暂未完成独立核验')),
                evidence: checked.valid,
            });
        }
    }

    // 自动合并阶段 0 已写入病历本的外部核验结论（含配额截断 unverified），总调度无需重复抄写。
    for (const ext of state.verifiedExternal.values()) {
        if (coveredExternalIds.has(ext.findingId)) continue;
        coveredExternalIds.add(ext.findingId);
        reviewedExternal.push({
            findingId: ext.findingId,
            verdict: ext.verdict,
            reason: ext.reason || '沿用阶段 0 独立外部核验结果',
            evidence: ext.evidence,
        });
    }

    if (state.options.trigger === 'scheduled') {
        if (history.awaitingVerification.length > 0) {
            const missing = history.awaitingVerification
                .map((item) => item.findingId)
                .filter((fid) => !coveredExternalIds.has(fid));
            if (missing.length > 0) {
                throw new Error(
                    `定时审查发布前必须在阶段 0 auditHistoryReview 或 reviewedFindings 中覆盖全部本轮待核验外部完成项：缺失 ${missing.join(', ')}`,
                );
            }
        }
        if (
            (history.summary.counts.open > 0 || history.summary.counts.duePaused > 0) &&
            historyLines.length === 0
        ) {
            throw new Error(
                `定时审查范围存在开放或到期暂停历史项（开放 ${String(history.summary.counts.open)}、到期暂停 ${String(history.summary.counts.duePaused)}），发布前必须在 history 中交代跟进结果或未覆盖理由`,
            );
        }
    }

    const archive = new AuditArchive(state.options.root);
    const existingAudits = await archive.list(state.options.source);
    const previousAudit =
        existingAudits.find((a) => !a.parseError && a.auditId !== state.options.auditId)?.auditId ??
        null;

    const unverifiedIds = [...state.leads.keys()].filter((id) => !state.verified.has(id));
    const modeLabel =
        state.auditMode === 'deep'
            ? '审查模式：重度模式（deep，高精复核与逐条补丁）'
            : '审查模式：经济模式（economy，批量独立复核与批量补丁预检）';
    const finalCoverageLines = coverageLines.some((line) => line.includes('审查模式：'))
        ? [...coverageLines]
        : [modeLabel, ...coverageLines];
    if (
        state.isAllConfirmedIndependenceDegraded(publishedSubjectIds) &&
        !finalCoverageLines.some((line) => line.includes('独立性降级'))
    ) {
        finalCoverageLines.push(
            '独立性降级披露：本轮已确认发现均由与初审相同的执行器完成独立复核（受可用执行器或熔断策略限制）。',
        );
    }
    if (
        unverifiedIds.length > 0 &&
        !finalCoverageLines.some((line) => line.includes('未完成独立复核'))
    ) {
        finalCoverageLines.push(
            `未完成独立复核的悬置线索（未采信为正式问题）：${unverifiedIds.join(', ')}`,
        );
    }

    const built = await buildIssuePublication(state.options.root, {
        auditId: state.options.auditId,
        baseRevision: state.options.baseRevision,
        scope: state.options.scope || '.',
        trigger: state.options.trigger,
        previousAudit,
        owner: state.options.owner,
        existingByFindingId: history.byFindingId,
        existingDirIds,
        ...(state.options.source ? { source: state.options.source } : {}),
        findings,
        reviewedExternal,
        coverageLines: finalCoverageLines,
        requirementLines,
        historyLines,
    });

    await publishStageArtifacts(
        state.options.root,
        built.reportPath,
        built.reportText,
        built.candidates,
        async (manifest) => {
            await state.options.onSeal?.(manifest, built.auditMeta.issues);
        },
    );

    state.published = true;
    await AuditStageState.clearOnDisk(state.options.stateFilePath);
    state.emitLog(
        `已发布本轮审查产物（${String(built.auditMeta.issues.length)} 条问题，报告 ${built.reportPath}）`,
        { issues: built.auditMeta.issues.length, reportPath: built.reportPath },
    );
    state.reportStage(
        'audit_publish',
        'running',
        `已归档 ${String(built.auditMeta.issues.length)} 条问题，等待最终核验提交`,
    );
    return {
        ok: true,
        reportPath: built.reportPath,
        issues: built.auditMeta.issues,
        overview: built.overview,
        clock: state.buildClock(),
    };
}
