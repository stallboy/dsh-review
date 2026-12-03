/**
 * 审查统一收尾事务（SPEC §5.6 / I15 / I18）：
 * 核验执行停止 → 强制还原非 .ai-review/ 与清理 .tmp/ → 校验归档证据、review.md (schema_version: 1)、
 * 补丁 sha256 与只读应用预检（绝不应用待审补丁或跑修复门禁）→ 写入唯一插件核验块 → 原子提交并释放租约。
 */

import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
    AuditArchive,
    auditInvariantErrors,
    parseAuditMarkdown,
    scopeCovers,
    serializeAuditMarkdown,
    upsertAuditVerificationBlock,
    type AuditFrontmatter,
    type AuditTrigger,
} from './audit-archive.js';
import { auditFiles } from './audit-files.js';
import {
    assertStageArtifacts,
    compatibleAuditBase,
    type StageSeal,
} from './audit-stage-artifacts.js';
import { stampSvnApprovalSource } from './approval-merge-snapshots.js';
import { commitWithThreeBranchRecovery } from './commit-recovery.js';
import { assertAppendOnlyHistory } from './history-guard.js';
import { isRepoRelativePath } from './invariants.js';
import { sha256Hex } from './issue-review.js';
import { findDuplicateRejection } from './memory.js';
import { isAiReviewPath, parsePatch } from './patch.js';
import type { RepoRecoveryStore } from './recovery-store.js';
import { loadReviewers, resolveOwner } from './reviewers.js';
import { validateReviewData } from './review-data-validation.js';
import type { SharedCandidateSource } from './shared-facts.js';
import type { ReviewStore } from './store.js';
import { gitBlobHash, type VcsAdapter } from './vcs.js';
import type {
    AuditCandidateResult,
    AuditOutcome,
    PatchStats,
    ReviewDataFileValidation,
} from './types.js';

const EMPTY_STATS: PatchStats = { files: 0, additions: 0, deletions: 0, entries: [] };

export interface IssueFinalizeDeps {
    store: ReviewStore;
    vcs: VcsAdapter;
    log?: (line: string) => void;
    candidateSource?: SharedCandidateSource;
    signal?: AbortSignal;
    scheduledBaseMatches?: () => Promise<boolean>;
    recoveryStore?: RepoRecoveryStore;
}

export interface IssueFinalizeInput {
    auditId: string;
    baseRevision: string;
    targetPath: string;
    trigger: AuditTrigger;
    svnUrl?: string;
    beforeIds: Set<string>;
    publishedIssueIds?: string[];
    stageSeal?: StageSeal;
    runError: string | null;
    extraWarnings?: string[];
    now?: Date;
}

export interface IssueFinalizeResult {
    status: 'COMMITTED' | 'VALIDATION_FAILED' | 'ABORTED' | 'RECOVERY_REQUIRED';
    reason?: AuditOutcome['reason'];
    detail?: string;
    commitRevision: string | null;
    reportPath: string;
    body: string;
    issues: string[];
    created: AuditCandidateResult[];
    dataValidation: ReviewDataFileValidation[];
    warnings: string[];
    message: string;
}

async function collectEvidencePaths(
    repoRoot: string,
    relDir: string,
    errors: string[],
): Promise<string[]> {
    const abs = path.join(repoRoot, relDir);
    const info = await lstat(abs).catch((e: NodeJS.ErrnoException) =>
        e.code === 'ENOENT' ? null : 'error',
    );
    if (info === null) return [];
    if (info === 'error' || !info.isDirectory() || info.isSymbolicLink()) {
        errors.push(`归档证据目录非法（非普通目录或含符号链接）：${relDir}`);
        return [];
    }
    const files: string[] = [];
    const walk = async (currentRel: string): Promise<void> => {
        const entries = await readdir(path.join(repoRoot, currentRel), { withFileTypes: true });
        for (const entry of entries) {
            const nextRel = `${currentRel}/${entry.name}`;
            if (entry.isSymbolicLink()) {
                errors.push(`归档证据不允许符号链接：${nextRel}`);
                continue;
            }
            if (entry.isDirectory()) {
                await walk(nextRel);
            } else if (entry.isFile()) {
                files.push(nextRel);
            } else {
                errors.push(`归档证据包含非常规文件：${nextRel}`);
            }
        }
    };
    await walk(relDir);
    return files.sort();
}

export async function finalizeIssueAudit(
    deps: IssueFinalizeDeps,
    input: IssueFinalizeInput,
): Promise<IssueFinalizeResult> {
    const { store, vcs } = deps;
    const log = deps.log ?? (() => undefined);
    const now = input.now ?? new Date();
    const warnings = [...(input.extraWarnings ?? [])];
    const dataValidation: ReviewDataFileValidation[] = [];
    const reportPath = `.ai-review/audits/${input.auditId}/audit.md`;
    const scope = input.targetPath || '.';

    const recovery = async (
        reason: AuditOutcome['reason'],
        detail: string,
        persist = true,
    ): Promise<IssueFinalizeResult> => {
        if (persist && deps.recoveryStore) {
            await deps.recoveryStore.markRecoveryRequired(store.repoRoot, {
                kind: 'audit',
                reason: reason ?? 'SYNC_STATE_UNKNOWN',
                detail,
            });
        }
        return {
            status: 'RECOVERY_REQUIRED',
            reason,
            detail,
            commitRevision: null,
            reportPath,
            body: '',
            issues: [],
            created: [],
            dataValidation,
            warnings,
            message: `审查收尾进入恢复态：${detail}`,
        };
    };

    const aborted = (message: string): IssueFinalizeResult => ({
        status: 'ABORTED',
        commitRevision: null,
        reportPath,
        body: '',
        issues: [],
        created: [],
        dataValidation,
        warnings: [...warnings, message],
        message,
    });

    if (deps.signal?.aborted) return aborted('审查收尾已取消');

    // AC-RECOVERY-01：在还原业务工作区之前复查持久化恢复阻塞，严禁破坏待排查现场。
    if (deps.recoveryStore) {
        try {
            deps.recoveryStore.assertNotBlocked(store.repoRoot);
        } catch {
            const blocker = deps.recoveryStore.blockerFor(store.repoRoot);
            const reason: AuditOutcome['reason'] =
                blocker?.reason === 'COMMIT_OUTCOME_UNKNOWN' ||
                blocker?.reason === 'SYNC_STATE_UNKNOWN' ||
                blocker?.reason === 'RESTORE_INCOMPLETE'
                    ? blocker.reason
                    : 'SYNC_STATE_UNKNOWN';
            return recovery(
                reason,
                blocker?.detail ?? '仓库处于待恢复态，禁止在收尾前还原业务工作区',
                false,
            );
        }
    }

    // I18：强制还原非 .ai-review/ 改动并清空 .tmp/，然后确认业务工作区彻底干净。
    await vcs.revertBusinessWorkspace().catch((error: unknown) => {
        warnings.push(
            `还原业务工作区提示：${error instanceof Error ? error.message : String(error)}`,
        );
    });
    const clean = await vcs.ensureCleanWorkspace().catch(() => null);
    if (!clean?.clean) {
        return recovery(
            'RESTORE_INCOMPLETE',
            `收尾前业务工作区未完全还原干净：${clean?.dirtyPaths.join(', ') ?? '状态不可读'}`,
        );
    }

    // 确认基线未漂移
    const baseSafe =
        (deps.scheduledBaseMatches ? await deps.scheduledBaseMatches().catch(() => false) : true) &&
        (await compatibleAuditBase(vcs, input.baseRevision, input.svnUrl).catch(() => false));
    if (!baseSafe) {
        return recovery(
            'SYNC_STATE_UNKNOWN',
            '审查收尾前起始业务基线或绑定分支发生变化，现场保留待核验',
        );
    }

    // 读取审查档案草稿（若已由 publishAuditStages 封存，先校验封存清单）
    if (input.stageSeal && input.publishedIssueIds) {
        try {
            await assertStageArtifacts(store.repoRoot, input.stageSeal, input.publishedIssueIds);
        } catch (error) {
            return recovery(
                'SYNC_STATE_UNKNOWN',
                `阶段封存产物核验失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    const archive = new AuditArchive(store.repoRoot);
    // I12：在读写正式档案前校验路径，拒绝符号链接或目录重定向。
    let rawAudit: string | null = null;
    try {
        const readRes = await auditFiles(store.repoRoot, { op: 'read', paths: [reportPath] });
        rawAudit = readRes.bytes ? readRes.bytes.toString('utf8') : null;
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        dataValidation.push({ path: reportPath, errors: [detail] });
        return recovery('SYNC_STATE_UNKNOWN', detail);
    }
    const reviewersConfig = await loadReviewers(store.repoRoot, deps.candidateSource).catch(
        () => null,
    );
    if (!reviewersConfig || !reviewersConfig.exists || !reviewersConfig.valid) {
        const errors = reviewersConfig?.errors?.length
            ? reviewersConfig.errors
            : ['缺少已提交到共享快照的有效 .ai-review/reviewers.yml，禁止直接提交审查结果'];
        dataValidation.push({ path: '.ai-review/reviewers.yml', errors });
        return {
            status: 'VALIDATION_FAILED',
            commitRevision: null,
            reportPath,
            body: '',
            issues: [],
            created: [],
            dataValidation,
            warnings,
            message: `共享 reviewers.yml 校验未通过：${errors.join('；')}`,
        };
    }
    let auditMeta: AuditFrontmatter;
    let auditBody: string;

    if (rawAudit !== null) {
        try {
            const parsed = parseAuditMarkdown(rawAudit);
            auditMeta = parsed.meta;
            auditBody = parsed.body;
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            dataValidation.push({ path: reportPath, errors: [detail] });
            return aborted(`audit.md 格式校验失败：${detail}`);
        }
    } else {
        const existingAudits = await archive.list(deps.candidateSource);
        const previous =
            existingAudits.find((a) => !a.parseError && a.auditId !== input.auditId)?.auditId ??
            null;
        const diskIds = await store.listCandidateIds();
        const discoveredIssues =
            input.publishedIssueIds ?? diskIds.filter((id) => !input.beforeIds.has(id));
        if (input.runError && discoveredIssues.length === 0) {
            return aborted(`审查执行异常且未生成任何产物：${input.runError}`);
        }
        auditMeta = {
            schemaVersion: 1,
            auditId: input.auditId,
            createdAt:
                (await import('./audit-archive.js')).auditIdTimestampUtc(input.auditId) ??
                now.toISOString(),
            baseRevision: input.baseRevision,
            scope,
            trigger: input.trigger,
            previousAudit: previous,
            issues: discoveredIssues,
        };
        auditBody = [
            '# 仓库审查报告',
            '',
            '## 审查目标与范围',
            `- 目标目录：\`${scope}\``,
            `- 起始基线：\`${input.baseRevision}\``,
            '',
            '## 优先级总览',
            ...(discoveredIssues.length === 0
                ? ['- 无']
                : discoveredIssues.map((id) => `- \`${id}\``)),
            '',
            '## 覆盖说明与未覆盖风险',
            input.runError
                ? `- 执行器异常结束：${input.runError}`
                : '- AI 未写入审查报告，已由插件生成回退索引。',
        ].join('\n');
        warnings.push('AI 未写入 audit.md，已由插件生成回退索引');
    }

    const issueIds = [...new Set(input.publishedIssueIds ?? auditMeta.issues)];
    const created: AuditCandidateResult[] = [];
    const validIssueIds: string[] = [];
    const validCommitPaths = new Set<string>([reportPath]);

    // 校验本轮 audit 级归档证据
    const evidenceErrors: string[] = [];
    for (const evFile of await collectEvidencePaths(
        store.repoRoot,
        `.ai-review/audits/${input.auditId}/evidence`,
        evidenceErrors,
    )) {
        validCommitPaths.add(evFile);
    }

    if (deps.signal?.aborted) return aborted('审查收尾已取消');

    // 预加载共享历史快照（直接从 candidateSource 读取，不得因当前轮本地改写而跳过既有共享问题！）
    const allSharedById = new Map<string, Awaited<ReturnType<ReviewStore['loadCandidate']>>>();
    const sharedFindingToId = new Map<string, string>();
    if (deps.candidateSource) {
        const sharedIds = await store.listCandidateIds(deps.candidateSource);
        for (const sharedId of sharedIds) {
            const [m, s] = sharedId.split('/');
            if (!m || !s) continue;
            const loaded = await store.loadCandidate(m, s, deps.candidateSource);
            if (!loaded) continue;
            if (!loaded.parseError) {
                const fullErrs = await store.validateFullCandidate(loaded, deps.candidateSource);
                if (fullErrs.length > 0) loaded.parseError = fullErrs.join('；');
            }
            allSharedById.set(sharedId, loaded);
            if (!loaded.parseError && loaded.meta.findingId) {
                sharedFindingToId.set(loaded.meta.findingId, sharedId);
            }
        }
    }
    const batchFindingToId = new Map<string, string>();

    // 逐问题核验：schema_version: 1 不变量、全仓 finding_id 唯一、跨轮只追加防篡改、范围覆盖、补丁 sha256 与只读应用预检
    for (const id of issueIds) {
        if (deps.signal?.aborted) return aborted('审查收尾已取消');
        const relReview = `.ai-review/${id}/review.md`;
        const result: AuditCandidateResult = {
            id,
            title: id,
            owner: '',
            status: 'open',
            patch: '',
            baseRevision: input.baseRevision,
            patchStats: EMPTY_STATS,
            gateChecks: 0,
            errors: [],
        };
        try {
            const { bytes } = await auditFiles(store.repoRoot, { op: 'read', paths: [relReview] });
            if (!bytes) throw new Error('问题 review.md 不存在');
            const quickErrs = validateReviewData(relReview, bytes);
            if (quickErrs.length > 0) result.errors.push(...quickErrs);

            const detail = await store.get(id, input.baseRevision);
            if (detail.candidate.parseError) {
                result.errors.push(detail.candidate.parseError);
            } else {
                const meta = detail.candidate.meta;
                result.findingId = meta.findingId;
                result.title = meta.title;
                result.owner = meta.owner;
                result.status = meta.status;
                result.issueKind = meta.issueKind;
                result.baseRevision = meta.baseRevision;
                result.patchStats = detail.patchStats;
                result.gateChecks = meta.options[0]?.gateChecks.length ?? 0;
                result.patch = detail.patchEntry?.patch ?? '';

                const existingOtherId = sharedFindingToId.get(meta.findingId);
                if (existingOtherId && existingOtherId !== id) {
                    result.errors.push(
                        `finding_id "${meta.findingId}" 与仓库既有问题 ${existingOtherId} 冲突`,
                    );
                }
                const batchOtherId = batchFindingToId.get(meta.findingId);
                if (batchOtherId && batchOtherId !== id) {
                    result.errors.push(
                        `finding_id "${meta.findingId}" 与本轮问题 ${batchOtherId} 重复`,
                    );
                } else {
                    batchFindingToId.set(meta.findingId, id);
                }

                const priorAny = input.beforeIds.has(id) ? allSharedById.get(id) : undefined;
                // SPEC §3.5 / I15：audit.md.issues 范围校验仅核验本轮观察的证据路径落在 scope 内（避免跨目录既有问题被历史观察误拦）。
                const roundObservations = meta.observations.filter(
                    (o) => o.auditId === input.auditId,
                );
                const observationsForRound =
                    roundObservations.length > 0
                        ? roundObservations
                        : priorAny && !priorAny.parseError
                          ? meta.observations.slice(priorAny.meta.observations.length)
                          : meta.observations;
                const roundEvidencePaths = observationsForRound.flatMap((o) =>
                    o.evidence.map((e) => e.path),
                );
                if (roundEvidencePaths.length > 0 && !scopeCovers(scope, roundEvidencePaths)) {
                    result.errors.push(`问题 ${id} 本轮观察证据路径超出审查范围 ${scope}`);
                }
                // I15：无 stageSeal 的手动收尾路径，强制要求无前置依赖的 confirm/repair 问题具备本轮有效基线代码证据，并在固定基线上补齐行号与原文核验。
                if (!input.stageSeal) {
                    const requiresBaselineEvidence =
                        meta.issueKind === 'repair' ||
                        (meta.issueKind === 'confirm' && meta.dependsOn === null);
                    if (requiresBaselineEvidence) {
                        const isNewIssue = !priorAny;
                        const isExistingUnverifiedRecordOnly =
                            Boolean(priorAny && !priorAny.parseError) &&
                            observationsForRound.length > 0 &&
                            observationsForRound.every((o) => o.verdict === 'unverified') &&
                            meta.status === priorAny!.meta.status;
                        const hasConfirmedEvidence = observationsForRound.some(
                            (o) => o.verdict === 'confirmed' && o.evidence.length > 0,
                        );
                        if (
                            isNewIssue &&
                            (!hasConfirmedEvidence || roundEvidencePaths.length === 0)
                        ) {
                            result.errors.push(
                                `问题 ${id} 缺少本轮经核验的基线代码证据（confirmed + evidence），禁止绕过范围与基线校验发布`,
                            );
                        } else if (
                            !isNewIssue &&
                            !isExistingUnverifiedRecordOnly &&
                            roundEvidencePaths.length === 0
                        ) {
                            result.errors.push(
                                `问题 ${id} 缺少本轮有效基线代码证据路径，禁止绕过范围与基线校验发布`,
                            );
                        }
                    }
                    for (const obs of observationsForRound) {
                        for (const ev of obs.evidence) {
                            const content = await vcs
                                .readFileAt(input.baseRevision, ev.path)
                                .catch(() => null);
                            if (content === null) {
                                result.errors.push(
                                    `证据文件在起始基线 ${input.baseRevision} 下不存在：${ev.path}`,
                                );
                                continue;
                            }
                            const lines = content.replace(/\r\n/g, '\n').split('\n');
                            const actualLine = lines[ev.line - 1];
                            if (
                                actualLine === undefined ||
                                !actualLine.includes(ev.excerpt.trim())
                            ) {
                                result.errors.push(
                                    `证据 ${ev.path}:${String(ev.line)} 在起始基线未包含声明原文`,
                                );
                            }
                        }
                    }
                }
                if (input.beforeIds.has(id)) {
                    if (priorAny?.parseError) {
                        // SPEC §5.1：broken 问题仅允许 Owner 人工修复，禁止 AI 审查自动覆写
                        result.errors.push(
                            `问题 ${id} 在共享快照中处于 broken 状态，禁止 AI 审查自动覆写`,
                        );
                    } else if (priorAny) {
                        result.errors.push(
                            ...assertAppendOnlyHistory(priorAny.meta, meta, { mode: 'audit' }),
                        );
                    }
                } else if (reviewersConfig?.valid) {
                    const expectedOwner = resolveOwner(reviewersConfig, {
                        paths: meta.targetFiles,
                        tags: meta.tags,
                    }).owner;
                    if (expectedOwner && meta.owner !== expectedOwner) {
                        result.errors.push(`owner 应为 ${expectedOwner}（当前为 ${meta.owner}）`);
                    }
                    // SPEC §4.6：非封存兜底收尾路径同样对新发现前置执行负向记忆查重（含纯文字 confirm 问题）。
                    if (!input.stageSeal) {
                        const dup = findDuplicateRejection(
                            detail.candidate,
                            [...allSharedById.values()].filter(
                                (c): c is NonNullable<typeof c> => c !== null,
                            ),
                            reviewersConfig.rejectionMemoryDays,
                        );
                        if (dup) {
                            result.errors.push(
                                `新发现命中负向记忆窗口内同指纹拒绝记录 ${dup.candidateId}（findingId=${dup.findingId}，rejectedAt=${dup.rejectedAt}）`,
                            );
                        }
                    }
                }
                result.errors.push(...(await store.validateFullCandidate(detail.candidate)));

                // I4 & I12：新待审/本轮变更补丁先经 auditFiles 受控句柄校验防符号链接逃逸，再执行 sha256 与只读预检。
                if (meta.status !== 'closed') {
                    const priorMeta = priorAny && !priorAny.parseError ? priorAny.meta : null;
                    for (const option of meta.options) {
                        const patchEntry = meta.patches.find((p) => p.id === option.currentPatch);
                        if (!patchEntry) continue;
                        const patchRel = `.ai-review/${id}/${patchEntry.patch}`;
                        const patchAbs = path.join(detail.candidate.dirPath, patchEntry.patch);
                        let rawBytes: Buffer | null = null;
                        try {
                            const readRes = await auditFiles(store.repoRoot, {
                                op: 'read',
                                paths: [patchRel],
                            });
                            rawBytes = readRes.bytes ?? null;
                        } catch (error) {
                            result.errors.push(
                                `补丁路径安全校验失败（${patchEntry.patch}）：${error instanceof Error ? error.message : String(error)}`,
                            );
                            continue;
                        }
                        if (!rawBytes) {
                            result.errors.push(`补丁文件缺失：${patchEntry.patch}`);
                            continue;
                        }
                        if (sha256Hex(rawBytes) !== patchEntry.sha256) {
                            result.errors.push(`补丁 ${patchEntry.patch} sha256 不匹配`);
                        }
                        const parsed = parsePatch(rawBytes.toString('utf8'));
                        if (parsed.paths.some((p) => !isRepoRelativePath(p) || isAiReviewPath(p))) {
                            result.errors.push(`补丁 ${patchEntry.patch} 触及禁止路径`);
                        }
                        if (parsed.unsafeModes.length > 0) {
                            result.errors.push(
                                `补丁 ${patchEntry.patch} 包含禁止的文件模式（${parsed.unsafeModes.join(', ')}）`,
                            );
                        }
                        const priorOpt = priorMeta?.options.find((o) => o.id === option.id);
                        const isNewOrChangedPatch =
                            !priorMeta ||
                            patchEntry.id > priorMeta.patches.length ||
                            priorOpt?.currentPatch !== option.currentPatch;
                        if (isNewOrChangedPatch) {
                            const check = await vcs.checkPatch(patchAbs);
                            if (!check.ok) {
                                result.errors.push(
                                    `补丁 ${patchEntry.patch} 只读应用预检失败：${check.message}`,
                                );
                            }
                            if (vcs.type === 'svn' && result.errors.length === 0) {
                                const stamped = await stampSvnApprovalSource(
                                    vcs,
                                    patchEntry,
                                    parsed.paths,
                                );
                                if (stamped)
                                    await store.write(detail.candidate, { touchUpdatedAt: false });
                            }
                        }
                    }
                }

                // 先校验归档 evidence/（含符号链接拒绝），确认零错误后才将问题纳入共享提交清单（I12）
                const issueEv = await collectEvidencePaths(
                    store.repoRoot,
                    `.ai-review/${id}/evidence`,
                    result.errors,
                );
                if (result.errors.length === 0) {
                    validIssueIds.push(id);
                    validCommitPaths.add(relReview);
                    for (const patchEntry of meta.patches) {
                        validCommitPaths.add(`.ai-review/${id}/${patchEntry.patch}`);
                    }
                    for (const evFile of issueEv) validCommitPaths.add(evFile);
                }
            }
        } catch (error) {
            result.errors.push(error instanceof Error ? error.message : String(error));
        }
        dataValidation.push({ path: relReview, errors: result.errors });
        created.push(result);
    }

    if (evidenceErrors.length > 0) {
        dataValidation.push({
            path: `.ai-review/audits/${input.auditId}/evidence`,
            errors: evidenceErrors,
        });
        return aborted(
            `审查级归档证据校验失败（禁止符号链接或非法文件）：${evidenceErrors.join('；')}`,
        );
    }

    // 当本轮存在候选问题且全部未通过校验时，拒绝推进共享提交并保留现场供修正
    if (created.length > 0 && validIssueIds.length === 0) {
        return {
            status: 'VALIDATION_FAILED',
            commitRevision: null,
            reportPath,
            body: auditBody,
            issues: [],
            created,
            dataValidation,
            warnings,
            message: `本轮全部 ${String(created.length)} 个问题均未通过校验，未执行共享提交`,
        };
    }

    // 生成唯一插件核验块并写回 audit.md
    const verificationBlock = [
        '## 插件核验',
        `- 核验时间：${now.toISOString()}`,
        `- 起始基线：${input.baseRevision}`,
        `- 范围：${scope}`,
        '- 执行器停止状态：已确认全部阶段及子进程树退出',
        '- 工作区还原状态：业务工作区干净，非 .ai-review/ 零残留，.ai-review/.tmp/ 已清理',
        `- 索引问题数：${String(validIssueIds.length)}（总计检查 ${String(created.length)} 项，失败 ${String(created.filter((c) => c.errors.length > 0).length)} 项）`,
        '- 门禁声明：审查阶段未应用待审补丁，仅完成格式、哈希与只读预检；实际修复门禁留待人工批准后执行。',
        ...(warnings.length > 0 ? ['', '### 核验提示', ...warnings.map((w) => `- ${w}`)] : []),
    ].join('\n');

    const finalAuditMeta: AuditFrontmatter = { ...auditMeta, issues: validIssueIds };
    const finalBody = upsertAuditVerificationBlock(auditBody, verificationBlock);
    const auditErrors = auditInvariantErrors(finalAuditMeta, input.auditId, finalBody);
    if (auditErrors.length > 0) {
        dataValidation.push({ path: reportPath, errors: auditErrors });
        return aborted(`正式 audit.md 不变量校验失败：${auditErrors.join('；')}`);
    }

    if (deps.signal?.aborted) return aborted('审查收尾已取消');

    await archive.writeAudit(finalAuditMeta, finalBody);
    const finalAuditText = serializeAuditMarkdown(finalAuditMeta, finalBody);
    dataValidation.push({ path: reportPath, errors: [] });

    const commitPathList = [...validCommitPaths].sort();
    const snapshot = await auditFiles(store.repoRoot, {
        op: 'snapshot',
        paths: commitPathList,
    }).catch(() => null);
    if (!snapshot?.entries) {
        return aborted('无法安全采集审查收尾提交快照');
    }
    if (deps.signal?.aborted) return aborted('审查收尾已取消');

    await deps.recoveryStore?.beginWriteWindow(store.repoRoot, {
        kind: 'audit',
        reason: 'AUDIT_FINALIZE_COMMIT',
        detail: `审查收尾提交 ${input.auditId}`,
    });
    let commitOutcome;
    try {
        commitOutcome = await commitWithThreeBranchRecovery({
            vcs,
            probePaths: commitPathList,
            commitInput: {
                message: `audit(${scope === '.' ? 'repo' : scope}): 仓库审查归档 ${String(validIssueIds.length)} 个问题 [skip ci]`,
                paths: commitPathList,
                verifyEntries: snapshot.entries,
            },
            verifyOnProbeChange: async (probeAfter) => {
                const committedReport = await vcs
                    .readFileAt(probeAfter, reportPath)
                    .catch(() => null);
                return (
                    committedReport !== null &&
                    gitBlobHash(committedReport) === gitBlobHash(finalAuditText)
                );
            },
            restoreOnProvenNotCommitted: async () => undefined,
            ...(deps.recoveryStore
                ? {
                      recoveryStore: deps.recoveryStore,
                      recoveryContext: { repoRoot: store.repoRoot, kind: 'audit' as const },
                  }
                : {}),
        });
    } finally {
        await deps.recoveryStore?.finishWriteWindow(store.repoRoot).catch(() => undefined);
    }

    if (commitOutcome.status === 'committed') {
        const hasInvalid = created.some((item) => item.errors.length > 0);
        const status = hasInvalid ? 'VALIDATION_FAILED' : 'COMMITTED';
        log(`审查收尾提交成功（${commitOutcome.commitRevision.slice(0, 12)}），状态 ${status}`);
        return {
            status,
            commitRevision: commitOutcome.commitRevision,
            reportPath,
            body: finalBody,
            issues: validIssueIds,
            created,
            dataValidation,
            warnings,
            message: commitOutcome.recoveredFromProbe
                ? `提交命令异常但核实已落地（${commitOutcome.commitRevision.slice(0, 12)}）`
                : hasInvalid
                  ? `审查部分问题未通过校验，已提交 ${String(validIssueIds.length)} 个合法问题与报告`
                  : `审查收尾已提交（${String(validIssueIds.length)} 个问题，${commitOutcome.commitRevision.slice(0, 12)}）`,
        };
    }

    if (commitOutcome.status === 'recovery_required') {
        const auditReason =
            commitOutcome.reason === 'COMMIT_OUTCOME_UNKNOWN'
                ? 'COMMIT_OUTCOME_UNKNOWN'
                : 'SYNC_STATE_UNKNOWN';
        return recovery(auditReason, commitOutcome.detail, false);
    }

    return aborted(`审查收尾提交失败（未产生共享提交）：${commitOutcome.errorOutput}`);
}
