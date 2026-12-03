/**
 * 批准编排（SPEC §5.5 11 步原子事务）：
 * 协调前置校验、程序优先应用（严格应用 → 基于 Base 临时索引原生三方合并）、收窄 Mode C 工作区冲突解决、
 * 实际门禁复算、门禁后防篡改核验、单次线性原子落地提交与持久化恢复守卫。
 */

import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitMergePatchFromBase } from './approval-merge.js';
import { landApprovalCommit, landRepairFailureCommit } from './approval-landing.js';
import { runModeCAssist } from './approval-mode-c.js';
import {
    digestAiReviewDir,
    revertAndVerifyClean,
    validateApprovalPreconditions,
    validateHumanDecisionsCoverage,
    verifyWorkspaceCleanState,
    type ApprovalDeps,
    type ApproveInput,
} from './approval-preconditions.js';
import { isRepoRelativePath } from './domain/invariants.js';
import { isAiReviewPath } from './domain/patch.js';
import { defaultShadowGitConfig, loadReviewers, type ShadowGitConfig } from './domain/reviewers.js';
import {
    checkShadowWhitelist,
    ensureSvnShadowBaseline,
    mergeSvnPatchWithShadowGit,
    resolveShadowGitDir,
    type ShadowGitHandle,
} from './vcs/index.js';
import { runGateChecks } from './domain/validator.js';
import { collectCommitEntries } from './vcs/index.js';
import type {
    ApprovalOutcome,
    ApprovalRecoveryReason,
    ApprovalStage,
    ApprovalStageEntry,
    RepairApplyMode,
} from './domain/types.js';

export const MAX_COMMIT_RETRIES = 2;

const APPROVAL_RECOVERY_REASONS: ReadonlySet<ApprovalRecoveryReason> = new Set([
    'COMMIT_OUTCOME_UNKNOWN',
    'SYNC_STATE_UNKNOWN',
    'RESTORE_INCOMPLETE',
]);

function toApprovalRecoveryReason(reason: string): ApprovalRecoveryReason {
    return APPROVAL_RECOVERY_REASONS.has(reason as ApprovalRecoveryReason)
        ? (reason as ApprovalRecoveryReason)
        : 'COMMIT_OUTCOME_UNKNOWN';
}

export { validateHumanDecisionsCoverage, type ApprovalDeps, type ApproveInput };

export async function runApprovalTransaction(
    deps: ApprovalDeps,
    input: ApproveInput,
): Promise<ApprovalOutcome> {
    const { vcs, settings, jobId, log, recoveryStore } = deps;
    const runGatesFn = deps.runGates ?? runGateChecks;
    const emitStage = (
        stage: ApprovalStage,
        status: ApprovalStageEntry['status'],
        detail?: string,
    ): void => {
        deps.onStage?.(stage, status, detail);
    };

    const abort = (
        reason: Extract<ApprovalOutcome, { status: 'ABORTED' }>['reason'],
        message: string,
        detail?: string,
    ): ApprovalOutcome => ({
        status: 'ABORTED',
        jobId,
        reason,
        ...(detail ? { detail } : {}),
        message,
    });

    const recoverOutcome = (
        reason: Extract<ApprovalOutcome, { status: 'RECOVERY_REQUIRED' }>['reason'],
        detail: string,
        message?: string,
    ): ApprovalOutcome => ({
        status: 'RECOVERY_REQUIRED',
        jobId,
        reason,
        detail,
        message: message ?? `批准进入恢复态：${detail}`,
    });

    // 若仓库当前存在未解除的持久化恢复阻塞，直接拒绝进入事务并保留合法恢复原因枚举（AC-RECOVERY-01）
    const existingBlocker = recoveryStore?.blockerFor(vcs.root);
    if (existingBlocker) {
        return {
            status: 'RECOVERY_REQUIRED',
            jobId,
            reason: toApprovalRecoveryReason(existingBlocker.reason),
            detail: existingBlocker.detail,
            message: `仓库处于待恢复阻塞态（${existingBlocker.reason}），请先人工核对现场并解除阻塞`,
        };
    }

    let writeWindowOpened = false;

    const finalizeOutcome = async (outcome: ApprovalOutcome): Promise<ApprovalOutcome> => {
        if (outcome.status === 'RECOVERY_REQUIRED') {
            // 避免与 commitWithThreeBranchRecovery 重复写入相同的 recovery 记录；若需更新则显式保留已持久化的探针与上下文。
            const currentBlocker = recoveryStore?.blockerFor(vcs.root);
            if (
                !currentBlocker ||
                currentBlocker.jobId !== jobId ||
                currentBlocker.reason !== outcome.reason
            ) {
                await recoveryStore?.markRecoveryRequired(vcs.root, {
                    kind: 'approve',
                    reason: outcome.reason,
                    detail: outcome.detail,
                    jobId,
                    candidateId: input.id,
                    ...(currentBlocker?.jobId === jobId && currentBlocker.attemptSnapshot
                        ? { attemptSnapshot: currentBlocker.attemptSnapshot }
                        : {}),
                    ...(currentBlocker?.jobId === jobId && currentBlocker.commitProbe
                        ? { commitProbe: currentBlocker.commitProbe }
                        : {}),
                });
            }
        } else if (writeWindowOpened) {
            await recoveryStore?.finishWriteWindow(vcs.root);
        }
        return outcome;
    };

    try {
        for (let attemptNumber = 0; attemptNumber <= MAX_COMMIT_RETRIES; attemptNumber += 1) {
            if (deps.signal?.aborted) {
                return finalizeOutcome(abort('RUNNER_FAILED', '批准任务已取消'));
            }

            emitStage('workspace_check', 'running');
            log(
                `步骤 1–4：校验并发守卫、方案选择、人工判断与完整性（尝试 ${String(attemptNumber + 1)}/${String(MAX_COMMIT_RETRIES + 1)}）`,
            );
            const initial = await validateApprovalPreconditions(deps, input);
            if ('status' in initial) {
                emitStage('workspace_check', 'failed', initial.message);
                return finalizeOutcome(initial);
            }

            // Step 5: 检查工作区干净、无未完成 Git 操作且非 detached HEAD
            log('步骤 5：检查业务工作区干净状态');
            const clean = await vcs.ensureCleanWorkspace();
            if (!clean.clean) {
                emitStage('workspace_check', 'failed', clean.message);
                return finalizeOutcome(
                    abort('DIRTY_WORKSPACE', `批准要求业务工作区干净：${clean.message}`),
                );
            }
            if (vcs.type === 'git') {
                if (await vcs.hasActiveGitOperation?.()) {
                    emitStage('workspace_check', 'failed', '存在未完成的 Git 合并或变基操作');
                    return finalizeOutcome(
                        abort(
                            'SYNC_FAILED',
                            'Git 仓库正处于 merge/rebase/cherry-pick/revert 进行态，已中止批准并保留现场',
                        ),
                    );
                }
                if (!(await vcs.getCurrentBranch?.())) {
                    emitStage('workspace_check', 'failed', 'Git 处于 detached HEAD');
                    return finalizeOutcome(
                        abort(
                            'SYNC_FAILED',
                            'Git 仓库处于 detached HEAD 状态，请先切换到目标分支后再批准',
                        ),
                    );
                }
            }
            emitStage('workspace_check', 'completed');

            // Step 6: 按配置同步并重绑共享快照
            let snapshot = initial;
            if (settings.syncBeforeApprove) {
                emitStage('sync', 'running');
                log('步骤 6：同步远端基线并重绑共享快照');
                const sync = await vcs.syncAndGetLatestBase();
                if (sync.uncertain) {
                    emitStage('sync', 'failed', sync.message);
                    return finalizeOutcome(recoverOutcome('SYNC_STATE_UNKNOWN', sync.message));
                }
                if (sync.failed) {
                    emitStage('sync', 'failed', sync.message);
                    return finalizeOutcome(abort('SYNC_FAILED', sync.message));
                }
                const rechecked = await validateApprovalPreconditions(deps, input);
                if ('status' in rechecked) {
                    emitStage('sync', 'failed', rechecked.message);
                    return finalizeOutcome(rechecked);
                }
                snapshot = rechecked;
                emitStage('sync', 'completed', sync.message);
            } else {
                emitStage('sync', 'skipped', '配置未开启批准前同步');
            }

            const currentBase = await vcs.getCurrentBase();
            if (!currentBase) {
                return finalizeOutcome(
                    recoverOutcome('SYNC_STATE_UNKNOWN', '无法读取当前 VCS 基线版本'),
                );
            }

            const { candidate, option, patchEntry, rawBytes, patchText, approvedPatchPaths } =
                snapshot;
            let svnShadowConfig: ShadowGitConfig | undefined;
            if (vcs.type === 'svn') {
                // AC-APPROVE-MERGE-01：首次修改业务工作区前执行纯配置范围核验，防止严格应用跳过白名单/排除拦截且不提前建影子库；
                // 若 reviewers.yml 存在但 YAML 损坏或 shadow_git 配置非法，必须 fail-closed 阻断而非回落默认配置。
                let reviewersConfig: Awaited<ReturnType<typeof loadReviewers>>;
                try {
                    reviewersConfig = await loadReviewers(vcs.root, snapshot.source);
                } catch (error) {
                    const detail = `无法读取 .ai-review/reviewers.yml 以核验 shadow_git 范围：${error instanceof Error ? error.message : String(error)}`;
                    emitStage('apply', 'failed', detail);
                    emitStage('agent_assist', 'skipped');
                    return finalizeOutcome(abort('INVALID_CANDIDATE', detail));
                }
                if (reviewersConfig.exists) {
                    const shadowConfigErrors = reviewersConfig.errors.filter(
                        (err) =>
                            err.includes('shadow_git') ||
                            err.includes('YAML 解析失败') ||
                            err.includes('顶层必须是对象'),
                    );
                    if (shadowConfigErrors.length > 0) {
                        const detail = `.ai-review/reviewers.yml 的 shadow_git 配置无效，无法核验补丁范围：${shadowConfigErrors.join('；')}`;
                        emitStage('apply', 'failed', detail);
                        emitStage('agent_assist', 'skipped');
                        return finalizeOutcome(abort('INVALID_CANDIDATE', detail));
                    }
                    svnShadowConfig = reviewersConfig.shadowGit;
                } else {
                    svnShadowConfig = defaultShadowGitConfig();
                }
                const scopeCheck = checkShadowWhitelist(svnShadowConfig, approvedPatchPaths);
                if (!scopeCheck.ok) {
                    emitStage('apply', 'failed', scopeCheck.detail);
                    emitStage('agent_assist', 'skipped');
                    return finalizeOutcome(abort('INVALID_CANDIDATE', scopeCheck.detail));
                }
            }

            const preHead = currentBase;
            const preBranch =
                vcs.type === 'git' ? ((await vcs.getCurrentBranch?.()) ?? null) : null;
            if (vcs.type === 'git' && !preBranch) {
                return finalizeOutcome(
                    abort('SYNC_FAILED', 'Git 仓库处于 detached HEAD 状态，已中止批准'),
                );
            }
            const preSvnUrl = vcs.type === 'svn' ? ((await vcs.getSvnUrl?.()) ?? null) : null;
            const preSvnRemoteProbe =
                vcs.type === 'svn'
                    ? ((await vcs.getRemoteCommitProbe?.('.').catch(() => null)) ?? null)
                    : null;
            const preSvnReviewRemoteProbe =
                vcs.type === 'svn'
                    ? ((await vcs
                          .getRemoteCommitProbe?.(`.ai-review/${candidate.id}/review.md`)
                          .catch(() => null)) ?? null)
                    : null;
            const preSvnMaxWcRev =
                vcs.type === 'svn'
                    ? ((await vcs.getSvnMaxWorkingRevision?.().catch(() => null)) ?? null)
                    : null;
            const preAiReviewDigest = await digestAiReviewDir(vcs.root);

            // 进入业务写入窗口前持久化登记尝试上下文与工作副本快照，确保进程硬中断重启后自动转入 RECOVERY_REQUIRED 并保留核对证据
            await recoveryStore?.beginWriteWindow(vcs.root, {
                kind: 'approve',
                reason: 'APPROVAL_WRITE_IN_PROGRESS',
                detail: `正在应用并提交 ${candidate.id}（${option.id} / #${String(patchEntry.id)}）`,
                jobId,
                candidateId: candidate.id,
                attemptSnapshot: {
                    optionId: option.id,
                    patchId: patchEntry.id,
                    patchSha256: patchEntry.sha256,
                    baseRevision: patchEntry.baseRevision,
                    preHead,
                    preBranch,
                    preSvnUrl,
                    preSvnMaxWcRev: preSvnMaxWcRev !== null ? String(preSvnMaxWcRev) : null,
                    preSvnRemoteProbe:
                        vcs.type === 'svn'
                            ? { head: preSvnRemoteProbe, file: preSvnReviewRemoteProbe }
                            : null,
                    preAiReviewDigest,
                    approvedPatchPaths: [...approvedPatchPaths],
                },
            });
            writeWindowOpened = true;

            // Step 7: 程序优先应用（严格应用 → 基于 Base 临时索引原生三方合并）→ 真实冲突才唤起收窄 Mode C
            emitStage('apply', 'running');
            log(`步骤 7：程序性应用方案 ${option.id} 补丁 ${patchEntry.patch}`);
            let applyMode: RepairApplyMode = 'program_strict';
            let applySummary = '程序严格应用成功';
            let appliedOk = false;
            let conflictMessage = '';
            let conflictPaths: string[] = [];
            let hasRealConflict = false;
            let patchRestore: (() => Promise<void>) | undefined;
            let svnShadowHandle: ShadowGitHandle | null = null;

            // 从已校验共享快照 rawBytes 物化临时补丁文件执行严格应用，不直接依赖磁盘补丁路径。
            const tempPatchDir = await mkdtemp(path.join(tmpdir(), 'dcr-approve-patch-'));
            let strict: Awaited<ReturnType<NonNullable<typeof vcs.applyPatchForApproval>>>;
            try {
                const tempPatchFile = path.join(tempPatchDir, patchEntry.patch);
                await writeFile(tempPatchFile, rawBytes);
                strict = vcs.applyPatchForApproval
                    ? await vcs.applyPatchForApproval(tempPatchFile, deps.signal)
                    : {
                          ...(await vcs.applyPatch(tempPatchFile, false)),
                          workspace: 'unknown' as const,
                      };
            } finally {
                await rm(tempPatchDir, { recursive: true, force: true }).catch(() => undefined);
            }

            if (strict.ok) {
                appliedOk = true;
                patchRestore = strict.restore;
            } else {
                conflictMessage = strict.message;
                if (strict.workspace === 'unknown') {
                    emitStage('apply', 'failed', strict.message);
                    return finalizeOutcome(
                        recoverOutcome(
                            'SYNC_STATE_UNKNOWN',
                            `程序性应用结果不明，已保留现场：${strict.message}`,
                        ),
                    );
                }
                if (strict.workspace !== 'untouched') {
                    const rev = await revertAndVerifyClean({
                        vcs,
                        preHead,
                        preBranch,
                        preSvnUrl,
                        preAiReviewDigest,
                    });
                    if (!rev.ok) {
                        emitStage('apply', 'failed', rev.detail);
                        return finalizeOutcome(recoverOutcome('RESTORE_INCOMPLETE', rev.detail));
                    }
                }
                if (deps.signal?.aborted) {
                    emitStage('apply', 'failed', '批准任务已取消');
                    return finalizeOutcome(abort('RUNNER_FAILED', '批准任务已取消'));
                }

                if (vcs.type === 'git') {
                    log('严格应用遇到上下文冲突，尝试基于 Base 构造临时补丁提交并执行原生三方合并');
                    const gitMerged = await gitMergePatchFromBase({
                        root: vcs.root,
                        baseRevision: patchEntry.baseRevision,
                        preHead,
                        patchBytes: rawBytes,
                        patchText,
                        approvedPatchPaths,
                        ...(deps.signal ? { signal: deps.signal } : {}),
                    });
                    if (gitMerged.status === 'merged') {
                        appliedOk = true;
                        applyMode = 'program_3way';
                        applySummary = '基于 Base 构造临时补丁提交并完成原生 Git 三方合并';
                    } else if (gitMerged.status === 'non_ancestor') {
                        emitStage('apply', 'failed', gitMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        return finalizeOutcome({
                            status: 'FALLBACK_TO_OPEN',
                            jobId,
                            reason: 'PATCH_CONFLICT',
                            message: `补丁基准不是当前基线祖先，无法三方合并（${gitMerged.detail}），已退回待审核`,
                        });
                    } else if (gitMerged.status === 'invalid_base_patch') {
                        emitStage('apply', 'failed', gitMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        return finalizeOutcome(abort('INVALID_CANDIDATE', gitMerged.detail));
                    } else if (gitMerged.status === 'conflict') {
                        conflictMessage = gitMerged.detail;
                        conflictPaths = gitMerged.conflictPaths;
                        if (conflictPaths.length > 0) {
                            hasRealConflict = true;
                        } else {
                            // 合并结果为空（已生效等无冲突标记情况），中止合并并退回 PATCH_CONFLICT，不唤起 Mode C
                            const rev = await revertAndVerifyClean({
                                vcs,
                                preHead,
                                preBranch,
                                preSvnUrl,
                                preAiReviewDigest,
                            });
                            if (!rev.ok) {
                                emitStage('apply', 'failed', rev.detail);
                                return finalizeOutcome(
                                    recoverOutcome('RESTORE_INCOMPLETE', rev.detail),
                                );
                            }
                            emitStage('apply', 'failed', gitMerged.detail);
                            emitStage('agent_assist', 'skipped');
                            return finalizeOutcome({
                                status: 'FALLBACK_TO_OPEN',
                                jobId,
                                reason: 'PATCH_CONFLICT',
                                message: `补丁三方合并未产生有效业务变更（${gitMerged.detail}），已退回待审核`,
                            });
                        }
                    } else if (gitMerged.status === 'process_tree_not_stopped') {
                        emitStage('apply', 'failed', gitMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        return finalizeOutcome(
                            recoverOutcome('RESTORE_INCOMPLETE', gitMerged.detail),
                        );
                    } else {
                        const rev = await revertAndVerifyClean({
                            vcs,
                            preHead,
                            preBranch,
                            preSvnUrl,
                            preAiReviewDigest,
                        });
                        if (!rev.ok) {
                            emitStage('apply', 'failed', rev.detail);
                            return finalizeOutcome(
                                recoverOutcome('RESTORE_INCOMPLETE', rev.detail),
                            );
                        }
                        emitStage('apply', 'failed', gitMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        if (deps.signal?.aborted) {
                            return finalizeOutcome(abort('RUNNER_FAILED', '批准任务已取消'));
                        }
                        return finalizeOutcome({
                            status: 'FALLBACK_TO_OPEN',
                            jobId,
                            reason: 'PATCH_CONFLICT',
                            message: `Git 三方合并不可用（${gitMerged.detail}），已退回待审核`,
                        });
                    }
                } else {
                    // SVN（AC-APPROVE-MERGE-01）：经项目外纯元数据影子 Git 基于 Base 构造 P_k 并执行原生三方合并
                    log(
                        '严格应用遇到上下文冲突，尝试经外部纯元数据影子 Git 基于 Base 执行三方合并',
                    );
                    const shadowConfig = svnShadowConfig ?? defaultShadowGitConfig();
                    const shadowMerged = await mergeSvnPatchWithShadowGit({
                        svnRoot: vcs.root,
                        ...(settings.shadowGitRoot
                            ? { shadowGitRoot: settings.shadowGitRoot }
                            : {}),
                        config: shadowConfig,
                        baseRevision: patchEntry.baseRevision,
                        preSvnRev: currentBase,
                        patchBytes: rawBytes,
                        patchText,
                        approvedPatchPaths,
                        ...(patchEntry.svnApprovalSource
                            ? { svnApprovalSource: patchEntry.svnApprovalSource }
                            : {}),
                        ...(deps.signal ? { signal: deps.signal } : {}),
                    });
                    if (shadowMerged.status === 'merged') {
                        appliedOk = true;
                        applyMode = 'program_3way';
                        applySummary = '经外部纯元数据影子 Git 基于 Base 完成三方合并';
                        svnShadowHandle = shadowMerged.handle;
                        patchRestore = () => shadowMerged.handle.restoreOwned();
                    } else if (shadowMerged.status === 'invalid_candidate') {
                        emitStage('apply', 'failed', shadowMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        return finalizeOutcome(abort('INVALID_CANDIDATE', shadowMerged.detail));
                    } else if (shadowMerged.status === 'source_mismatch') {
                        emitStage('apply', 'failed', shadowMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        return finalizeOutcome({
                            status: 'FALLBACK_TO_OPEN',
                            jobId,
                            reason: 'PATCH_CONFLICT',
                            message: `补丁程序性应用受阻（${conflictMessage.slice(0, 300)}）；SVN 影子 Git 基线或来源不匹配（${shadowMerged.detail}），已退回待审核`,
                        });
                    } else if (shadowMerged.status === 'sync_failed') {
                        emitStage('apply', 'failed', shadowMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        return finalizeOutcome(abort('SYNC_FAILED', shadowMerged.detail));
                    } else if (
                        shadowMerged.status === 'process_tree_not_stopped' ||
                        shadowMerged.status === 'restore_failed'
                    ) {
                        emitStage('apply', 'failed', shadowMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        return finalizeOutcome(
                            recoverOutcome('RESTORE_INCOMPLETE', shadowMerged.detail),
                        );
                    } else if (shadowMerged.status === 'conflict') {
                        svnShadowHandle = shadowMerged.handle;
                        patchRestore = () => shadowMerged.handle.restoreOwned();
                        conflictMessage = shadowMerged.detail;
                        conflictPaths = shadowMerged.conflictPaths;
                        if (conflictPaths.length > 0) {
                            hasRealConflict = true;
                        } else {
                            const rev = await revertAndVerifyClean({
                                vcs,
                                preHead,
                                preBranch,
                                preSvnUrl,
                                preAiReviewDigest,
                                patchRestore,
                            });
                            if (!rev.ok) {
                                emitStage('apply', 'failed', rev.detail);
                                return finalizeOutcome(
                                    recoverOutcome('RESTORE_INCOMPLETE', rev.detail),
                                );
                            }
                            emitStage('apply', 'failed', shadowMerged.detail);
                            emitStage('agent_assist', 'skipped');
                            return finalizeOutcome({
                                status: 'FALLBACK_TO_OPEN',
                                jobId,
                                reason: 'PATCH_CONFLICT',
                                message: `SVN 影子 Git 三方合并未产生有效业务变更（${shadowMerged.detail}），已退回待审核`,
                            });
                        }
                    } else {
                        // I19：SVN 影子 Git 不可用时必须核验工作区已完整洁净，未确认洁净前绝不关闭写入窗口或退回待审。
                        const cleanCheck = await verifyWorkspaceCleanState({
                            vcs,
                            preHead,
                            preBranch,
                            preSvnUrl,
                            preAiReviewDigest,
                        });
                        if (!cleanCheck.ok) {
                            emitStage('apply', 'failed', cleanCheck.detail);
                            emitStage('agent_assist', 'skipped');
                            return finalizeOutcome(
                                recoverOutcome(
                                    'RESTORE_INCOMPLETE',
                                    `SVN 影子 Git 三方合并不可用且未能确认工作区洁净（${shadowMerged.detail}；${cleanCheck.detail}）`,
                                ),
                            );
                        }
                        emitStage('apply', 'failed', shadowMerged.detail);
                        emitStage('agent_assist', 'skipped');
                        if (deps.signal?.aborted) {
                            return finalizeOutcome(abort('RUNNER_FAILED', '批准任务已取消'));
                        }
                        return finalizeOutcome({
                            status: 'FALLBACK_TO_OPEN',
                            jobId,
                            reason: 'PATCH_CONFLICT',
                            message: `SVN 影子 Git 三方合并不可用（${shadowMerged.detail}），已退回待审核`,
                        });
                    }
                }
            }

            if (appliedOk) {
                emitStage('apply', 'completed', applySummary);
                emitStage('agent_assist', 'skipped', '程序性应用已成功');
            } else {
                if (!hasRealConflict) {
                    const rev = await revertAndVerifyClean({
                        vcs,
                        preHead,
                        preBranch,
                        preSvnUrl,
                        preAiReviewDigest,
                    });
                    if (!rev.ok) {
                        emitStage('apply', 'failed', rev.detail);
                        return finalizeOutcome(recoverOutcome('RESTORE_INCOMPLETE', rev.detail));
                    }
                    emitStage('apply', 'failed', conflictMessage);
                    emitStage('agent_assist', 'skipped');
                    return finalizeOutcome({
                        status: 'FALLBACK_TO_OPEN',
                        jobId,
                        reason: 'PATCH_CONFLICT',
                        message: `补丁程序性应用受阻（${conflictMessage.slice(0, 300)}），已退回待审核`,
                    });
                }
                emitStage('apply', 'completed', '合并产生冲突，转入冲突解决');
                emitStage('agent_assist', 'running');
                applyMode = 'agent_assisted';
                const preShadowGitHead = svnShadowHandle
                    ? await svnShadowHandle.getHead().catch(() => null)
                    : null;
                const assist = await runModeCAssist({
                    deps,
                    snapshot,
                    currentBase,
                    conflictMessage,
                    conflictPaths,
                    preHead,
                    preBranch,
                    preSvnUrl,
                    preSvnRemoteProbe,
                    preSvnMaxWcRev,
                    preShadowGitHead,
                    preAiReviewDigest,
                    ...(patchRestore ? { patchRestore } : {}),
                    ...(svnShadowHandle
                        ? {
                              getShadowGitHead: () => svnShadowHandle!.getHead(),
                              clearSvnShadowMerge: () => svnShadowHandle!.clearMergeState(),
                          }
                        : {}),
                });
                if (assist.kind === 'terminal') {
                    emitStage(
                        'agent_assist',
                        assist.outcome.status === 'FALLBACK_TO_OPEN' && !settings.autoFixOnFailure
                            ? 'skipped'
                            : 'failed',
                        assist.outcome.message,
                    );
                    return finalizeOutcome(assist.outcome);
                }
                applySummary = assist.applySummary;
                appliedOk = true;
                emitStage('agent_assist', 'completed', applySummary);
            }

            // 记录步骤 7 业务快照（用于步骤 9 门禁后防篡改核验）
            const businessPathsToVerify = approvedPatchPaths.filter(
                (p) => isRepoRelativePath(p) && !isAiReviewPath(p),
            );
            const preGateBusiness = await collectCommitEntries(vcs.root, businessPathsToVerify);
            const preGateSnapshotMap = new Map(
                preGateBusiness.entries.map((e) => [e.path, `${e.blobHash}:${e.mode ?? ''}`]),
            );
            const preGateMissingSet = new Set(preGateBusiness.missing);

            const preGateShadowGitHead = svnShadowHandle
                ? await svnShadowHandle.getHead().catch(() => null)
                : null;

            // Step 8: 顺序执行所选方案的全部 gate_checks
            emitStage('gate_checks', 'running');
            log(`步骤 8：在仓库根目录执行 ${String(option.gateChecks.length)} 条实际门禁`);
            const gateResults = await runGatesFn(option.gateChecks, {
                cwd: vcs.root,
                timeoutMs: settings.gateTimeoutMs,
                log,
                ...(deps.signal ? { signal: deps.signal } : {}),
            });

            const treeNotStopped = gateResults.find((r) => r.processTreeStopped === false);
            if (treeNotStopped) {
                emitStage('gate_checks', 'failed', '门禁子进程树未确认停止');
                return finalizeOutcome(
                    recoverOutcome(
                        'RESTORE_INCOMPLETE',
                        `门禁命令 "${treeNotStopped.command}" 的子进程树未能确认停止，严禁还原或继续提交，已保留现场`,
                    ),
                );
            }

            if (deps.signal?.aborted) {
                emitStage('gate_checks', 'failed', '门禁期间任务已取消');
                const rev = await revertAndVerifyClean({
                    vcs,
                    preHead,
                    preBranch,
                    preSvnUrl,
                    preAiReviewDigest,
                    ...(patchRestore ? { patchRestore } : {}),
                });
                if (!rev.ok)
                    return finalizeOutcome(recoverOutcome('RESTORE_INCOMPLETE', rev.detail));
                return finalizeOutcome(
                    abort('RUNNER_FAILED', '门禁执行期间任务已取消，已终止门禁并还原工作区'),
                );
            }

            const allGatesPassed =
                gateResults.length === option.gateChecks.length &&
                gateResults.every((r) => r.passed && r.exitCode === 0);
            if (!allGatesPassed) {
                emitStage('gate_checks', 'failed', '门禁验证未通过');
                log(
                    '门禁验证失败：绝不自动调用 Agent，开始还原业务并记录 verification_failed（保持 status=open）',
                );
                const rev = await revertAndVerifyClean({
                    vcs,
                    preHead,
                    preBranch,
                    preSvnUrl,
                    preAiReviewDigest,
                    ...(patchRestore ? { patchRestore } : {}),
                });
                if (!rev.ok)
                    return finalizeOutcome(recoverOutcome('RESTORE_INCOMPLETE', rev.detail));

                return finalizeOutcome(
                    await landRepairFailureCommit({
                        deps,
                        input,
                        snapshot,
                        currentBase,
                        preHead,
                        applyMode,
                        applySummary,
                        gateResults,
                    }),
                );
            }
            emitStage('gate_checks', 'completed', `全部 ${String(gateResults.length)} 项门禁通过`);

            // Step 9: 门禁后二次防篡改核验（VCS 状态、分支/URL、共享守卫、.ai-review 防篡改、工作区残留与业务内容快照）
            log('步骤 9：门禁后二次核验 VCS 状态、共享守卫、.ai-review 完整性与业务内容快照');
            const postGateHead = await vcs.getCurrentBase().catch(() => null);
            if (postGateHead !== preHead) {
                return finalizeOutcome(
                    recoverOutcome(
                        'SYNC_STATE_UNKNOWN',
                        `门禁期间 VCS 基线发生变化（${preHead} -> ${postGateHead ?? 'null'}），已保留现场并停止提交`,
                    ),
                );
            }
            if (vcs.type === 'git' && preBranch !== null) {
                const branchAfterGate = (await vcs.getCurrentBranch?.()) ?? null;
                if (branchAfterGate !== preBranch) {
                    return finalizeOutcome(
                        recoverOutcome(
                            'SYNC_STATE_UNKNOWN',
                            `门禁期间当前分支发生切换（${preBranch} -> ${branchAfterGate ?? 'detached'}），已保留现场并停止提交`,
                        ),
                    );
                }
            }
            if (vcs.type === 'git' && vcs.hasActiveGitOperation) {
                const activeOp = await vcs.hasActiveGitOperation().catch(() => 'unknown');
                // 三方合并路径下此时仍合法持有 MERGE_HEAD（直到 Step 10 落地前清理），仅阻断门禁期间意外引入的 rebase / cherry-pick / revert 等进行态。
                if (activeOp && activeOp !== 'merge') {
                    return finalizeOutcome(
                        recoverOutcome(
                            'SYNC_STATE_UNKNOWN',
                            `门禁期间检测到进行中的 Git 状态（${activeOp}），已保留现场并停止提交`,
                        ),
                    );
                }
            }
            if (vcs.type === 'svn' && svnShadowHandle && preGateShadowGitHead !== null) {
                const postGateShadowHead = await svnShadowHandle.getHead().catch(() => null);
                if (postGateShadowHead !== preGateShadowGitHead) {
                    return finalizeOutcome(
                        recoverOutcome(
                            'SYNC_STATE_UNKNOWN',
                            `门禁期间 SVN 外部影子 Git HEAD 发生变化（${preGateShadowGitHead} -> ${postGateShadowHead ?? 'null'}），已保留现场并停止提交`,
                        ),
                    );
                }
            }
            if (vcs.type === 'svn' && preSvnUrl !== null) {
                const urlAfterGate = (await vcs.getSvnUrl?.().catch(() => null)) ?? null;
                if (urlAfterGate !== preSvnUrl) {
                    return finalizeOutcome(
                        recoverOutcome(
                            'SYNC_STATE_UNKNOWN',
                            `门禁期间 SVN URL 发生变化（${preSvnUrl} -> ${urlAfterGate ?? 'null'}），已保留现场并停止提交`,
                        ),
                    );
                }
            }
            // AC-APPROVE-01：核验 SVN 工作副本全部节点最大 revision（及 WC-NG 删除提交），防止门禁偷跑子路径 svn commit 分裂原子提交。
            if (vcs.type === 'svn' && vcs.getSvnMaxWorkingRevision) {
                const postGateSvnMaxWcRev =
                    (await vcs.getSvnMaxWorkingRevision().catch(() => null)) ?? null;
                if (preSvnMaxWcRev === null || postGateSvnMaxWcRev === null) {
                    return finalizeOutcome(
                        recoverOutcome(
                            'SYNC_STATE_UNKNOWN',
                            '门禁结束后无法核验 SVN 工作副本最大 revision，已保留现场并停止提交',
                        ),
                    );
                }
                if (postGateSvnMaxWcRev !== preSvnMaxWcRev) {
                    return finalizeOutcome(
                        recoverOutcome(
                            'SYNC_STATE_UNKNOWN',
                            `门禁期间 SVN 工作副本最大 revision 发生变化（r${String(preSvnMaxWcRev)} -> r${String(postGateSvnMaxWcRev)}），疑似发生偷跑提交或外部更新，已保留现场并停止提交`,
                        ),
                    );
                }
            }
            if (vcs.type === 'svn' && preSvnRemoteProbe !== null && vcs.getRemoteCommitProbe) {
                const postGateRemote =
                    (await vcs.getRemoteCommitProbe('.').catch(() => null)) ?? null;
                if (postGateRemote === null) {
                    return finalizeOutcome(
                        recoverOutcome(
                            'SYNC_STATE_UNKNOWN',
                            '门禁结束后无法读取 SVN 远端版本探针，无法证明未发生偷跑提交，已保留现场并停止提交',
                        ),
                    );
                }
                if (Number(postGateRemote) > Number(preSvnRemoteProbe)) {
                    const remoteChanges =
                        (await vcs
                            .listSvnRemoteChangesBetween?.(preSvnRemoteProbe, postGateRemote)
                            .catch(() => null)) ?? null;
                    const localStatus = await vcs.ensureCleanWorkspace().catch(() => null);
                    const localDirtySet = new Set(localStatus?.dirtyPaths ?? []);
                    const sneakyDeleteCommit =
                        remoteChanges === null ||
                        remoteChanges.some(
                            (item) =>
                                item.action === 'D' &&
                                !existsSync(path.join(vcs.root, item.path)) &&
                                !localDirtySet.has(item.path),
                        );
                    if (sneakyDeleteCommit) {
                        return finalizeOutcome(
                            recoverOutcome(
                                'SYNC_STATE_UNKNOWN',
                                `门禁期间 SVN 远端从 r${preSvnRemoteProbe} 推进至 r${postGateRemote} 且检测到删除路径偷跑提交，已保留现场并停止提交`,
                            ),
                        );
                    }
                }
            }

            const postGateAiDigest = await digestAiReviewDir(vcs.root).catch(() => null);
            if (postGateAiDigest === null || postGateAiDigest !== preAiReviewDigest) {
                const rev = await revertAndVerifyClean({
                    vcs,
                    preHead,
                    preBranch,
                    preSvnUrl,
                    preAiReviewDigest,
                    includeAiReview: true,
                    useResetHard: vcs.type === 'git',
                });
                if (!rev.ok)
                    return finalizeOutcome(recoverOutcome('RESTORE_INCOMPLETE', rev.detail));
                return finalizeOutcome(
                    abort(
                        'BUSINESS_CONTENT_CHANGED',
                        '门禁执行期间 .ai-review/ 文件发生变化，已拒绝提交并还原工作区',
                    ),
                );
            }

            const postGateRecheck = await validateApprovalPreconditions(deps, input);
            if ('status' in postGateRecheck) {
                const rev = await revertAndVerifyClean({
                    vcs,
                    preHead,
                    preBranch,
                    preSvnUrl,
                    preAiReviewDigest,
                    ...(patchRestore ? { patchRestore } : {}),
                });
                if (!rev.ok)
                    return finalizeOutcome(recoverOutcome('RESTORE_INCOMPLETE', rev.detail));
                return finalizeOutcome(postGateRecheck);
            }

            let contentChanged = false;
            try {
                const postGateBusiness = await collectCommitEntries(
                    vcs.root,
                    businessPathsToVerify,
                );
                const postGateMap = new Map(
                    postGateBusiness.entries.map((e) => [e.path, `${e.blobHash}:${e.mode ?? ''}`]),
                );
                const postGateMissing = new Set(postGateBusiness.missing);
                contentChanged =
                    postGateMap.size !== preGateSnapshotMap.size ||
                    postGateMissing.size !== preGateMissingSet.size;
                if (!contentChanged) {
                    for (const [p, sig] of preGateSnapshotMap) {
                        if (postGateMap.get(p) !== sig) {
                            contentChanged = true;
                            break;
                        }
                    }
                }
            } catch {
                // 如门禁将目标业务路径替换为符号链接，应归入内容变化并安全还原返 BUSINESS_CONTENT_CHANGED。
                contentChanged = true;
            }
            if (!contentChanged) {
                const statusNow = await vcs.ensureCleanWorkspace();
                // status 命令失败或输出超限截断时返回 clean=false 且 dirtyPaths=[]，必须 fail-closed 拦截。
                if (!statusNow.clean && statusNow.dirtyPaths.length === 0) {
                    contentChanged = true;
                } else {
                    const extraDirty = statusNow.dirtyPaths.filter(
                        (p) => !businessPathsToVerify.includes(p),
                    );
                    if (extraDirty.length > 0) contentChanged = true;
                }
            }

            if (contentChanged) {
                emitStage('commit', 'failed', '门禁执行期间业务文件内容发生变化');
                const rev = await revertAndVerifyClean({
                    vcs,
                    preHead,
                    preBranch,
                    preSvnUrl,
                    preAiReviewDigest,
                    ...(patchRestore ? { patchRestore } : {}),
                });
                if (!rev.ok)
                    return finalizeOutcome(recoverOutcome('RESTORE_INCOMPLETE', rev.detail));
                return finalizeOutcome(
                    abort(
                        'BUSINESS_CONTENT_CHANGED',
                        '门禁执行期间业务文件内容发生变化，已拒绝提交并还原工作区',
                    ),
                );
            }

            // Step 10: 单次线性原子落地提交
            emitStage('commit', 'running');
            log('步骤 10：写入批准记录并执行原子落地提交');
            const landed = await landApprovalCommit({
                deps,
                input,
                snapshot,
                currentBase,
                preHead,
                preBranch,
                preSvnUrl,
                preAiReviewDigest,
                applyMode,
                applySummary,
                gateResults,
                businessPathsToVerify,
                preGateBusiness,
                ...(patchRestore ? { patchRestore } : {}),
                attemptNumber,
                maxRetries: MAX_COMMIT_RETRIES,
            });
            if (landed.retry) {
                // 上一轮撞车已证实未落地并安全还原，关闭写入窗口并重置后续阶段进度准备重试。
                await recoveryStore?.finishWriteWindow(vcs.root);
                writeWindowOpened = false;
                for (const resetStage of [
                    'workspace_check',
                    'sync',
                    'apply',
                    'agent_assist',
                    'gate_checks',
                    'commit',
                ] as const) {
                    emitStage(resetStage, 'pending');
                }
                emitStage('commit', 'running', '提交撞车，准备重试');
                continue;
            }
            if (landed.outcome.status === 'COMMITTED' && vcs.type === 'svn') {
                if (svnShadowHandle) {
                    await svnShadowHandle
                        .advanceAfterCommit(landed.outcome.commitRevision)
                        .catch(() => undefined);
                } else {
                    // 即使严格应用未触发三方合并，若影子 Git 目录已存在也同步推进 revMap 保持祖先链连续。
                    const resolvedShadow = await resolveShadowGitDir(
                        vcs.root,
                        settings.shadowGitRoot,
                    ).catch(() => null);
                    if (resolvedShadow && existsSync(resolvedShadow.metaPath)) {
                        await ensureSvnShadowBaseline({
                            svnRoot: vcs.root,
                            currentSvnRev: landed.outcome.commitRevision,
                            ...(settings.shadowGitRoot
                                ? { shadowGitRoot: settings.shadowGitRoot }
                                : {}),
                            ...(svnShadowConfig ? { config: svnShadowConfig } : {}),
                        }).catch(() => undefined);
                    }
                }
            }
            emitStage(
                'commit',
                landed.outcome.status === 'COMMITTED' ? 'completed' : 'failed',
                landed.outcome.message,
            );
            return finalizeOutcome(landed.outcome);
        }

        emitStage('commit', 'failed', '批准重试次数耗尽');
        return finalizeOutcome(abort('MAX_RETRIES_EXCEEDED', '批准重试次数耗尽'));
    } catch (error) {
        if (writeWindowOpened) {
            const detail = error instanceof Error ? error.message : String(error);
            return finalizeOutcome(
                recoverOutcome('COMMIT_OUTCOME_UNKNOWN', `批准写入窗口内发生未预期异常：${detail}`),
            );
        }
        throw error;
    }
}
