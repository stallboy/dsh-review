/**
 * 审查统一收尾事务（I15 / I18）：
 * 拆分原 605 行 `finalizeIssueAudit` 为 4 个高内聚阶段：
 * 1. `runFinalizePreflightGuards`（恢复守卫、业务工作区还原与基线/封存核验）；
 * 2. `loadOrSynthesizeAuditDraft`（读取或生成 `audit.md` 与 `reviewers.yml` 校验）；
 * 3. `validateAuditCandidates`（单遍校验问题记录、不变量、补丁与归档证据）；
 * 4. `commitFinalizedAudit`（写入核验块、采集快照并走三分支恢复原子提交）。
 */

import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { isAiReviewPath, isRepoRelativePath } from '@dsh-review/protocol';
import { stampSvnApprovalSource } from '../vcs/svn-approval-source.js';
import {
    assertStageArtifacts,
    compatibleAuditBase,
    type StageSeal,
} from '../store/stage-artifacts.js';
import {
    AuditArchive,
    auditIdTimestampUtc,
    auditInvariantErrors,
    parseAuditMarkdown,
    scopeCovers,
    serializeAuditMarkdown,
    upsertAuditVerificationBlock,
    type AuditFrontmatter,
    type AuditTrigger,
} from '../store/audit-archive.js';
import { auditFiles } from '../store/audit-files.js';
import type { ReviewStore } from '../store/index.js';
import type { RepoRecoveryStore } from '../store/recovery-store.js';
import type { SharedCandidateSource } from '../store/shared-facts.js';
import { gitBlobHash, type VcsAdapter } from '../vcs/index.js';
import { commitWithThreeBranchRecovery } from './commit-recovery.js';
import { assertAppendOnlyHistory } from './history-guard.js';
import { sha256Hex } from './issue-review.js';
import { findDuplicateRejection } from './memory.js';
import { parsePatch } from './patch.js';
import { validateReviewData } from './review-data-validation.js';
import { DEFAULT_REJECTION_MEMORY_DAYS, loadReviewers, type ReviewersConfig } from './reviewers.js';
import type {
    AuditCandidateResult,
    AuditOutcome,
    PatchStats,
    ReviewCandidate,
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
    owner: string;
    svnUrl?: string;
    beforeIds: Set<string>;
    publishedIssueIds?: string[];
    stageSeal?: StageSeal;
    runError: string | null;
    extraWarnings?: string[];
    autoFix?: boolean;
    stage2SkippedNote?: string;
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

interface FinalizeContext {
    deps: IssueFinalizeDeps;
    input: IssueFinalizeInput;
    now: Date;
    reportPath: string;
    scope: string;
    warnings: string[];
    dataValidation: ReviewDataFileValidation[];
    recovery: (
        reason: AuditOutcome['reason'],
        detail: string,
        persist?: boolean,
    ) => Promise<IssueFinalizeResult>;
    aborted: (message: string) => IssueFinalizeResult;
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

async function runFinalizePreflightGuards(
    ctx: FinalizeContext,
): Promise<IssueFinalizeResult | null> {
    const { deps, input, warnings } = ctx;
    const { store, vcs } = deps;

    if (deps.signal?.aborted) return ctx.aborted('审查收尾已取消');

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
            return ctx.recovery(
                reason,
                blocker?.detail ?? '仓库处于待恢复态，禁止在收尾前还原业务工作区',
                false,
            );
        }
    }

    await vcs.revertBusinessWorkspace().catch((error: unknown) => {
        warnings.push(
            `还原业务工作区提示：${error instanceof Error ? error.message : String(error)}`,
        );
    });
    const clean = await vcs.ensureCleanWorkspace().catch(() => null);
    if (!clean?.clean) {
        return ctx.recovery(
            'RESTORE_INCOMPLETE',
            `收尾前业务工作区未完全还原干净：${clean?.dirtyPaths.join(', ') ?? '状态不可读'}`,
        );
    }

    const baseSafe =
        (deps.scheduledBaseMatches ? await deps.scheduledBaseMatches().catch(() => false) : true) &&
        (await compatibleAuditBase(vcs, input.baseRevision, input.svnUrl).catch(() => false));
    if (!baseSafe) {
        return ctx.recovery(
            'SYNC_STATE_UNKNOWN',
            '审查收尾前起始业务基线或绑定分支发生变化，现场保留待核验',
        );
    }

    if (input.stageSeal && input.publishedIssueIds) {
        try {
            await assertStageArtifacts(store.repoRoot, input.stageSeal, input.publishedIssueIds);
        } catch (error) {
            return ctx.recovery(
                'SYNC_STATE_UNKNOWN',
                `阶段封存产物核验失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    return null;
}

async function loadOrSynthesizeAuditDraft(
    ctx: FinalizeContext,
    archive: AuditArchive,
): Promise<
    | {
          ok: true;
          auditMeta: AuditFrontmatter;
          auditBody: string;
          reviewersConfig: ReviewersConfig | null;
      }
    | { ok: false; result: IssueFinalizeResult }
> {
    const { deps, input, now, reportPath, scope, warnings, dataValidation } = ctx;
    const { store } = deps;

    let rawAudit: string | null = null;
    try {
        const readRes = await auditFiles(store.repoRoot, { op: 'read', paths: [reportPath] });
        rawAudit = readRes.bytes ? readRes.bytes.toString('utf8') : null;
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        dataValidation.push({ path: reportPath, errors: [detail] });
        return { ok: false, result: await ctx.recovery('SYNC_STATE_UNKNOWN', detail) };
    }

    const reviewersConfig = await loadReviewers(store.repoRoot, deps.candidateSource).catch(
        () => null,
    );
    if (reviewersConfig?.exists && !reviewersConfig.valid) {
        const errors = reviewersConfig.errors;
        dataValidation.push({ path: '.ai-review/reviewers.yml', errors });
        return {
            ok: false,
            result: {
                status: 'VALIDATION_FAILED',
                commitRevision: null,
                reportPath,
                body: '',
                issues: [],
                created: [],
                dataValidation,
                warnings,
                message: `共享 reviewers.yml 校验未通过：${errors.join('；')}`,
            },
        };
    }

    if (rawAudit !== null) {
        try {
            const parsed = parseAuditMarkdown(rawAudit);
            return {
                ok: true,
                auditMeta: parsed.meta,
                auditBody: parsed.body,
                reviewersConfig,
            };
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            dataValidation.push({ path: reportPath, errors: [detail] });
            return { ok: false, result: ctx.aborted(`audit.md 格式校验失败：${detail}`) };
        }
    }

    const existingAudits = await archive.list(deps.candidateSource);
    const previous =
        existingAudits.find((a) => !a.parseError && a.auditId !== input.auditId)?.auditId ?? null;
    const diskIds = await store.listCandidateIds();
    const discoveredIssues =
        input.publishedIssueIds ?? diskIds.filter((id) => !input.beforeIds.has(id));
    if (input.runError && discoveredIssues.length === 0) {
        return {
            ok: false,
            result: ctx.aborted(`审查执行异常且未生成任何产物：${input.runError}`),
        };
    }
    const auditMeta: AuditFrontmatter = {
        schemaVersion: 1,
        auditId: input.auditId,
        createdAt: auditIdTimestampUtc(input.auditId) ?? now.toISOString(),
        baseRevision: input.baseRevision,
        scope,
        trigger: input.trigger,
        previousAudit: previous,
        issues: discoveredIssues,
    };
    const auditBody = [
        '# 仓库审查报告',
        '',
        '## 审查目标与范围',
        `- 目标目录：\`${scope}\``,
        `- 起始基线：\`${input.baseRevision}\``,
        '',
        '## 优先级总览',
        ...(discoveredIssues.length === 0 ? ['- 无'] : discoveredIssues.map((id) => `- \`${id}\``)),
        '',
        '## 覆盖说明与未覆盖风险',
        input.runError
            ? `- 执行器异常结束：${input.runError}`
            : '- AI 未写入审查报告，已由插件生成回退索引。',
    ].join('\n');
    warnings.push('AI 未写入 audit.md，已由插件生成回退索引');
    return { ok: true, auditMeta, auditBody, reviewersConfig };
}

async function validateAuditCandidates(
    ctx: FinalizeContext,
    issueIds: readonly string[],
    reviewersConfig: ReviewersConfig | null,
    validCommitPaths: Set<string>,
): Promise<
    | { ok: true; created: AuditCandidateResult[]; validIssueIds: string[] }
    | { ok: false; result: IssueFinalizeResult }
> {
    const { deps, input, scope, dataValidation } = ctx;
    const { store, vcs } = deps;

    // 预加载共享历史快照（直接从 candidateSource 读取，避免因本轮改写跳过既有共享问题）。
    const allSharedById = new Map<string, ReviewCandidate | null>();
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
    const created: AuditCandidateResult[] = [];
    const validIssueIds: string[] = [];

    for (const id of issueIds) {
        if (deps.signal?.aborted) return { ok: false, result: ctx.aborted('审查收尾已取消') };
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
                if (!result.errors.includes(detail.candidate.parseError)) {
                    result.errors.push(detail.candidate.parseError);
                }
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
                            meta.status === priorAny?.meta.status;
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
                        result.errors.push(
                            `问题 ${id} 在共享快照中处于 broken 状态，禁止 AI 审查自动覆写`,
                        );
                    } else if (priorAny) {
                        result.errors.push(
                            ...assertAppendOnlyHistory(priorAny.meta, meta, { mode: 'audit' }),
                        );
                    }
                } else {
                    const expectedOwner = input.owner.trim();
                    if (expectedOwner && meta.owner !== expectedOwner) {
                        result.errors.push(`owner 应为 ${expectedOwner}（当前为 ${meta.owner}）`);
                    }
                    if (!input.stageSeal) {
                        const dup = findDuplicateRejection(
                            detail.candidate,
                            [...allSharedById.values()].filter(
                                (c): c is NonNullable<typeof c> => c !== null,
                            ),
                            reviewersConfig?.rejectionMemoryDays ?? DEFAULT_REJECTION_MEMORY_DAYS,
                        );
                        if (dup) {
                            result.errors.push(
                                `新发现命中负向记忆窗口内同指纹拒绝记录 ${dup.candidateId}（findingId=${dup.findingId}，rejectedAt=${dup.rejectedAt}）`,
                            );
                        }
                    }
                }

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
                                if (stamped) {
                                    await store.write(detail.candidate, { touchUpdatedAt: false });
                                }
                            }
                        }
                    }
                }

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

    return { ok: true, created, validIssueIds };
}

async function commitFinalizedAudit(params: {
    ctx: FinalizeContext;
    archive: AuditArchive;
    auditMeta: AuditFrontmatter;
    auditBody: string;
    created: AuditCandidateResult[];
    validIssueIds: string[];
    validCommitPaths: Set<string>;
}): Promise<IssueFinalizeResult> {
    const { ctx, archive, auditMeta, auditBody, created, validIssueIds, validCommitPaths } = params;
    const { deps, input, now, reportPath, scope, warnings, dataValidation } = ctx;
    const { store, vcs } = deps;
    const log = deps.log ?? (() => undefined);

    const verificationBlock = [
        '## 插件核验',
        `- 核验时间：${now.toISOString()}`,
        `- 起始基线：${input.baseRevision}`,
        `- 范围：${scope}`,
        '- 执行器停止状态：已确认全部阶段及子进程树退出',
        '- 工作区还原状态：业务工作区干净，非 .ai-review/ 零残留，.ai-review/.tmp/ 已清理',
        `- 索引问题数：${String(validIssueIds.length)}（总计检查 ${String(created.length)} 项，失败 ${String(created.filter((c) => c.errors.length > 0).length)} 项）`,
        input.autoFix
            ? '- 门禁声明：阶段一审查未应用待审补丁，仅完成格式、哈希与只读预检；已授权开启阶段二后置自动修复。'
            : '- 门禁声明：审查阶段未应用待审补丁，仅完成格式、哈希与只读预检；实际修复门禁留待人工批准后执行。',
        ...(input.stage2SkippedNote ? [`- 阶段二说明：${input.stage2SkippedNote}`] : []),
        ...(warnings.length > 0 ? ['', '### 核验提示', ...warnings.map((w) => `- ${w}`)] : []),
    ].join('\n');

    const finalAuditMeta: AuditFrontmatter = {
        ...auditMeta,
        issues: validIssueIds,
        autoFix: input.autoFix === true,
        autoFixes: [],
    };
    const finalBody = upsertAuditVerificationBlock(auditBody, verificationBlock);
    const auditErrors = auditInvariantErrors(finalAuditMeta, input.auditId, finalBody);
    if (auditErrors.length > 0) {
        dataValidation.push({ path: reportPath, errors: auditErrors });
        return ctx.aborted(`正式 audit.md 不变量校验失败：${auditErrors.join('；')}`);
    }

    if (deps.signal?.aborted) return ctx.aborted('审查收尾已取消');

    await archive.writeAudit(finalAuditMeta, finalBody);
    const finalAuditText = serializeAuditMarkdown(finalAuditMeta, finalBody);
    dataValidation.push({ path: reportPath, errors: [] });

    const commitPathList = [...validCommitPaths].sort();
    const snapshot = await auditFiles(store.repoRoot, {
        op: 'snapshot',
        paths: commitPathList,
    }).catch(() => null);
    if (!snapshot?.entries) return ctx.aborted('无法安全采集审查收尾提交快照');
    if (deps.signal?.aborted) return ctx.aborted('审查收尾已取消');

    await deps.recoveryStore?.beginWriteWindow(store.repoRoot, {
        kind: 'audit',
        reason: 'AUDIT_FINALIZE_COMMIT',
        detail: `审查收尾提交 ${input.auditId}`,
    });
    let commitOutcome: Awaited<ReturnType<typeof commitWithThreeBranchRecovery>>;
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
        return ctx.recovery(auditReason, commitOutcome.detail, false);
    }

    return ctx.aborted(`审查收尾提交失败（未产生共享提交）：${commitOutcome.errorOutput}`);
}

export async function finalizeIssueAudit(
    deps: IssueFinalizeDeps,
    input: IssueFinalizeInput,
): Promise<IssueFinalizeResult> {
    const now = input.now ?? new Date();
    const warnings = [...(input.extraWarnings ?? [])];
    const dataValidation: ReviewDataFileValidation[] = [];
    const reportPath = `.ai-review/audits/${input.auditId}/audit.md`;
    const scope = input.targetPath || '.';

    const ctx: FinalizeContext = {
        deps,
        input,
        now,
        reportPath,
        scope,
        warnings,
        dataValidation,
        recovery: async (reason, detail, persist = true) => {
            if (persist && deps.recoveryStore) {
                await deps.recoveryStore.markRecoveryRequired(deps.store.repoRoot, {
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
        },
        aborted: (message) => ({
            status: 'ABORTED',
            commitRevision: null,
            reportPath,
            body: '',
            issues: [],
            created: [],
            dataValidation,
            warnings: [...warnings, message],
            message,
        }),
    };

    const guardFailure = await runFinalizePreflightGuards(ctx);
    if (guardFailure) return guardFailure;

    const archive = new AuditArchive(deps.store.repoRoot);
    const draft = await loadOrSynthesizeAuditDraft(ctx, archive);
    if (!draft.ok) return draft.result;

    const issueIds = [...new Set(input.publishedIssueIds ?? draft.auditMeta.issues)];
    const validCommitPaths = new Set<string>([reportPath]);

    const evidenceErrors: string[] = [];
    for (const evFile of await collectEvidencePaths(
        deps.store.repoRoot,
        `.ai-review/audits/${input.auditId}/evidence`,
        evidenceErrors,
    )) {
        validCommitPaths.add(evFile);
    }
    if (deps.signal?.aborted) return ctx.aborted('审查收尾已取消');

    const validated = await validateAuditCandidates(
        ctx,
        issueIds,
        draft.reviewersConfig,
        validCommitPaths,
    );
    if (!validated.ok) return validated.result;

    if (evidenceErrors.length > 0) {
        dataValidation.push({
            path: `.ai-review/audits/${input.auditId}/evidence`,
            errors: evidenceErrors,
        });
        return ctx.aborted(
            `审查级归档证据校验失败（禁止符号链接或非法文件）：${evidenceErrors.join('；')}`,
        );
    }

    if (validated.created.length > 0 && validated.validIssueIds.length === 0) {
        return {
            status: 'VALIDATION_FAILED',
            commitRevision: null,
            reportPath,
            body: draft.auditBody,
            issues: [],
            created: validated.created,
            dataValidation,
            warnings,
            message: `本轮全部 ${String(validated.created.length)} 个问题均未通过校验，未执行共享提交`,
        };
    }

    return commitFinalizedAudit({
        ctx,
        archive,
        auditMeta: draft.auditMeta,
        auditBody: draft.auditBody,
        created: validated.created,
        validIssueIds: validated.validIssueIds,
        validCommitPaths,
    });
}
