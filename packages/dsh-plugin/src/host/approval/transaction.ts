/**
 * 批准编排（AC-APPROVE-01 / AC-APPROVE-MERGE-01 / AC-RECOVERY-01）：
 * 拆分原 961 行 `runApprovalTransaction` 为高内聚阶段函数：
 * - `resolveSvnShadowScope`（基于 reviewersConfig.shadowGitErrors 的结构化校验）；
 * - `runProgrammaticApply`（严格应用 → Git/SVN 基于 Base 三方合并 → 真实冲突交 Mode C）；
 * - `runGatesAndTamperCheck`（门禁执行 + Step 9 防篡改核验，修复 Git 合并态枚举误判）；
 * - `advanceSvnShadowAfterCommit`（SVN 提交后同步推进影子 Git 映射）。
 */

import { existsSync } from 'node:fs';
import { isRepoRelativePath } from '../domain/invariants.js';
import { isAiReviewPath } from '../domain/patch.js';
import type { ShadowGitConfig } from '../domain/reviewers.js';
import type {
    ApprovalOutcome,
    ApprovalRecoveryReason,
    GateCheckResult,
    RepairApplyMode,
} from '../domain/types.js';
import { runGateChecks } from '../domain/validator.js';
import {
    collectCommitEntries,
    ensureSvnShadowBaseline,
    resolveShadowGitDir,
    type ExpectedCommitEntry,
    type ShadowGitHandle,
} from '../vcs/index.js';
import { resolveSvnShadowScope, runProgrammaticApply } from './apply.js';
import {
    detectSvnSneakyCommit,
    makeAbortOutcome,
    makeRecoveryOutcome,
    type ApprovalAttemptContext,
    type ApprovalDeps,
    type ApproveInput,
    type EmitStageFn,
} from './context.js';
import { landApprovalCommit, landRepairFailureCommit } from './landing.js';
import {
    digestAiReviewDir,
    revertAndVerifyClean,
    validateApprovalPreconditions,
    validateHumanDecisionsCoverage,
} from './preconditions.js';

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

type GatesAndTamperResult =
    | {
          ok: true;
          gateResults: GateCheckResult[];
          businessPathsToVerify: string[];
          preGateBusiness: { entries: ExpectedCommitEntry[]; missing: string[] };
      }
    | { ok: false; outcome: ApprovalOutcome };

async function runGatesAndTamperCheck(params: {
    ctx: ApprovalAttemptContext;
    applyMode: RepairApplyMode;
    applySummary: string;
    patchRestore?: () => Promise<void>;
    svnShadowHandle: ShadowGitHandle | null;
    runGatesFn: typeof runGateChecks;
    emitStage: EmitStageFn;
}): Promise<GatesAndTamperResult> {
    const { ctx, applyMode, applySummary, patchRestore, svnShadowHandle, runGatesFn, emitStage } =
        params;
    const {
        deps,
        input,
        snapshot,
        preHead,
        preBranch,
        preSvnUrl,
        preSvnRemoteProbe,
        preSvnMaxWcRev,
        preAiReviewDigest,
    } = ctx;
    const { vcs, settings, jobId, log } = deps;
    const { option, approvedPatchPaths } = snapshot;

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
        ...(deps.debugLog
            ? {
                  onLine: (line, stream) => {
                      if (line.trim()) deps.debugLog?.(`[门禁:${stream}] ${line.slice(0, 1000)}`);
                  },
              }
            : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
    });

    const treeNotStopped = gateResults.find((r) => r.processTreeStopped === false);
    if (treeNotStopped) {
        emitStage('gate_checks', 'failed', '门禁子进程树未确认停止');
        return {
            ok: false,
            outcome: makeRecoveryOutcome(
                jobId,
                'RESTORE_INCOMPLETE',
                `门禁命令 "${treeNotStopped.command}" 的子进程树未能确认停止，严禁还原或继续提交，已保留现场`,
            ),
        };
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
        if (!rev.ok) {
            return {
                ok: false,
                outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
            };
        }
        return {
            ok: false,
            outcome: makeAbortOutcome(
                jobId,
                'RUNNER_FAILED',
                '门禁执行期间任务已取消，已终止门禁并还原工作区',
            ),
        };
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
        if (!rev.ok) {
            return {
                ok: false,
                outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
            };
        }
        return {
            ok: false,
            outcome: await landRepairFailureCommit({ ctx, applyMode, applySummary, gateResults }),
        };
    }
    emitStage('gate_checks', 'completed', `全部 ${String(gateResults.length)} 项门禁通过`);

    // Step 9: 门禁后二次防篡改核验
    log('步骤 9：门禁后二次核验 VCS 状态、共享守卫、.ai-review 完整性与业务内容快照');
    const postGateHead = await vcs.getCurrentBase().catch(() => null);
    if (postGateHead !== preHead) {
        return {
            ok: false,
            outcome: makeRecoveryOutcome(
                jobId,
                'SYNC_STATE_UNKNOWN',
                `门禁期间 VCS 基线发生变化（${preHead} -> ${postGateHead ?? 'null'}），已保留现场并停止提交`,
            ),
        };
    }
    if (vcs.type === 'git' && preBranch !== null) {
        const branchAfterGate = (await vcs.getCurrentBranch?.()) ?? null;
        if (branchAfterGate !== preBranch) {
            return {
                ok: false,
                outcome: makeRecoveryOutcome(
                    jobId,
                    'SYNC_STATE_UNKNOWN',
                    `门禁期间当前分支发生切换（${preBranch} -> ${branchAfterGate ?? 'detached'}），已保留现场并停止提交`,
                ),
            };
        }
    }
    if (vcs.type === 'git') {
        if (vcs.getActiveGitOperation) {
            const activeOp = await vcs.getActiveGitOperation().catch(() => 'unknown' as const);
            // 三方合并路径下此时合法持有 MERGE_HEAD（直到 Step 10 落地前清理），仅阻断 rebase/cherry-pick/revert/bisect 等非 merge 进行态。
            if (activeOp !== 'none' && activeOp !== 'merge') {
                return {
                    ok: false,
                    outcome: makeRecoveryOutcome(
                        jobId,
                        'SYNC_STATE_UNKNOWN',
                        `门禁期间检测到进行中的 Git 状态（${activeOp}），已保留现场并停止提交`,
                    ),
                };
            }
        } else if (vcs.hasNonMergeGitOperation) {
            const nonMerge = await vcs.hasNonMergeGitOperation().catch(() => true);
            if (nonMerge) {
                return {
                    ok: false,
                    outcome: makeRecoveryOutcome(
                        jobId,
                        'SYNC_STATE_UNKNOWN',
                        '门禁期间检测到进行中的非合并 Git 状态，已保留现场并停止提交',
                    ),
                };
            }
        }
    }
    if (vcs.type === 'svn' && svnShadowHandle && preGateShadowGitHead !== null) {
        const postGateShadowHead = await svnShadowHandle.getHead().catch(() => null);
        if (postGateShadowHead !== preGateShadowGitHead) {
            return {
                ok: false,
                outcome: makeRecoveryOutcome(
                    jobId,
                    'SYNC_STATE_UNKNOWN',
                    `门禁期间 SVN 外部影子 Git HEAD 发生变化（${preGateShadowGitHead} -> ${postGateShadowHead ?? 'null'}），已保留现场并停止提交`,
                ),
            };
        }
    }
    if (vcs.type === 'svn' && preSvnUrl !== null) {
        const urlAfterGate = (await vcs.getSvnUrl?.().catch(() => null)) ?? null;
        if (urlAfterGate !== preSvnUrl) {
            return {
                ok: false,
                outcome: makeRecoveryOutcome(
                    jobId,
                    'SYNC_STATE_UNKNOWN',
                    `门禁期间 SVN URL 发生变化（${preSvnUrl} -> ${urlAfterGate ?? 'null'}），已保留现场并停止提交`,
                ),
            };
        }
    }

    const svnSneaky = await detectSvnSneakyCommit({
        vcs,
        phaseLabel: '门禁',
        preSvnMaxWcRev,
        preSvnRemoteProbe,
        approvedPatchPaths,
        checkApprovedPaths: false,
        excludeLocalDirtyDeletions: true,
    });
    if (!svnSneaky.ok) {
        return {
            ok: false,
            outcome: makeRecoveryOutcome(jobId, 'SYNC_STATE_UNKNOWN', svnSneaky.detail),
        };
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
        if (!rev.ok) {
            return {
                ok: false,
                outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
            };
        }
        return {
            ok: false,
            outcome: makeAbortOutcome(
                jobId,
                'BUSINESS_CONTENT_CHANGED',
                '门禁执行期间 .ai-review/ 文件发生变化，已拒绝提交并还原工作区',
            ),
        };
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
        if (!rev.ok) {
            return {
                ok: false,
                outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
            };
        }
        return { ok: false, outcome: postGateRecheck };
    }

    let contentChanged = false;
    try {
        const postGateBusiness = await collectCommitEntries(vcs.root, businessPathsToVerify);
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
        contentChanged = true;
    }
    if (!contentChanged) {
        const statusNow = await vcs.ensureCleanWorkspace();
        if (!statusNow.clean && statusNow.dirtyPaths.length === 0) {
            contentChanged = true;
        } else if (statusNow.dirtyPaths.some((p) => !businessPathsToVerify.includes(p))) {
            contentChanged = true;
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
        if (!rev.ok) {
            return {
                ok: false,
                outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
            };
        }
        return {
            ok: false,
            outcome: makeAbortOutcome(
                jobId,
                'BUSINESS_CONTENT_CHANGED',
                '门禁执行期间业务文件内容发生变化，已拒绝提交并还原工作区',
            ),
        };
    }

    return { ok: true, gateResults, businessPathsToVerify, preGateBusiness };
}

async function advanceSvnShadowAfterCommit(params: {
    deps: ApprovalDeps;
    commitRevision: string;
    svnShadowHandle: ShadowGitHandle | null;
    svnShadowConfig: ShadowGitConfig | undefined;
}): Promise<void> {
    const { deps, commitRevision, svnShadowHandle, svnShadowConfig } = params;
    if (deps.vcs.type !== 'svn') return;
    if (svnShadowHandle) {
        await svnShadowHandle.advanceAfterCommit(commitRevision).catch(() => undefined);
        return;
    }
    const resolvedShadow = await resolveShadowGitDir(
        deps.vcs.root,
        deps.settings.shadowGitRoot,
    ).catch(() => null);
    if (resolvedShadow && existsSync(resolvedShadow.metaPath)) {
        await ensureSvnShadowBaseline({
            svnRoot: deps.vcs.root,
            currentSvnRev: commitRevision,
            ...(deps.settings.shadowGitRoot ? { shadowGitRoot: deps.settings.shadowGitRoot } : {}),
            ...(svnShadowConfig ? { config: svnShadowConfig } : {}),
        }).catch(() => undefined);
    }
}

export async function runApprovalTransaction(
    deps: ApprovalDeps,
    input: ApproveInput,
): Promise<ApprovalOutcome> {
    const { vcs, settings, jobId, log, recoveryStore } = deps;
    const runGatesFn = deps.runGates ?? runGateChecks;
    const emitStage: EmitStageFn = (stage, status, detail) => {
        deps.onStage?.(stage, status, detail);
    };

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
                return finalizeOutcome(makeAbortOutcome(jobId, 'RUNNER_FAILED', '批准任务已取消'));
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

            log('步骤 5：检查业务工作区干净状态');
            const clean = await vcs.ensureCleanWorkspace();
            if (!clean.clean) {
                emitStage('workspace_check', 'failed', clean.message);
                return finalizeOutcome(
                    makeAbortOutcome(
                        jobId,
                        'DIRTY_WORKSPACE',
                        `批准要求业务工作区干净：${clean.message}`,
                    ),
                );
            }
            if (vcs.type === 'git') {
                if (await vcs.hasActiveGitOperation?.()) {
                    emitStage('workspace_check', 'failed', '存在未完成的 Git 合并或变基操作');
                    return finalizeOutcome(
                        makeAbortOutcome(
                            jobId,
                            'SYNC_FAILED',
                            'Git 仓库正处于 merge/rebase/cherry-pick/revert 进行态，已中止批准并保留现场',
                        ),
                    );
                }
                if (!(await vcs.getCurrentBranch?.())) {
                    emitStage('workspace_check', 'failed', 'Git 处于 detached HEAD');
                    return finalizeOutcome(
                        makeAbortOutcome(
                            jobId,
                            'SYNC_FAILED',
                            'Git 仓库处于 detached HEAD 状态，请先切换到目标分支后再批准',
                        ),
                    );
                }
            }
            emitStage('workspace_check', 'completed');

            let snapshot = initial;
            if (settings.syncBeforeApprove && !input.autoFixContext) {
                emitStage('sync', 'running');
                log('步骤 6：同步远端基线并重绑共享快照');
                const sync = await vcs.syncAndGetLatestBase();
                if (sync.uncertain) {
                    emitStage('sync', 'failed', sync.message);
                    return finalizeOutcome(
                        makeRecoveryOutcome(jobId, 'SYNC_STATE_UNKNOWN', sync.message),
                    );
                }
                if (sync.failed) {
                    emitStage('sync', 'failed', sync.message);
                    return finalizeOutcome(makeAbortOutcome(jobId, 'SYNC_FAILED', sync.message));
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
                    makeRecoveryOutcome(jobId, 'SYNC_STATE_UNKNOWN', '无法读取当前 VCS 基线版本'),
                );
            }

            let svnShadowConfig: ShadowGitConfig | undefined;
            if (vcs.type === 'svn') {
                const scopeRes = await resolveSvnShadowScope(deps, snapshot, emitStage);
                if (!scopeRes.ok) return finalizeOutcome(scopeRes.outcome);
                svnShadowConfig = scopeRes.config;
            }

            const preBranch =
                vcs.type === 'git' ? ((await vcs.getCurrentBranch?.()) ?? null) : null;
            if (vcs.type === 'git' && !preBranch) {
                return finalizeOutcome(
                    makeAbortOutcome(
                        jobId,
                        'SYNC_FAILED',
                        'Git 仓库处于 detached HEAD 状态，已中止批准',
                    ),
                );
            }

            let preAiReviewDigest: string;
            try {
                preAiReviewDigest = await digestAiReviewDir(vcs.root);
            } catch (error) {
                return finalizeOutcome(
                    makeAbortOutcome(
                        jobId,
                        'INVALID_CANDIDATE',
                        `无法计算 .ai-review/ 完整性摘要（可能存在非法符号链接或权限异常）：${error instanceof Error ? error.message : String(error)}`,
                    ),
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
                          .getRemoteCommitProbe?.(`.ai-review/${snapshot.candidate.id}/review.md`)
                          .catch(() => null)) ?? null)
                    : null;
            const preSvnMaxWcRev =
                vcs.type === 'svn'
                    ? ((await vcs.getSvnMaxWorkingRevision?.().catch(() => null)) ?? null)
                    : null;

            const ctx: ApprovalAttemptContext = {
                deps,
                input,
                snapshot,
                currentBase,
                preHead: currentBase,
                preBranch,
                preSvnUrl,
                preSvnRemoteProbe,
                preSvnReviewRemoteProbe,
                preSvnMaxWcRev,
                preAiReviewDigest,
            };

            await recoveryStore?.beginWriteWindow(vcs.root, {
                kind: 'approve',
                reason: 'APPROVAL_WRITE_IN_PROGRESS',
                detail: `正在应用并提交 ${snapshot.candidate.id}（${snapshot.option.id} / #${String(snapshot.patchEntry.id)}）`,
                jobId,
                candidateId: snapshot.candidate.id,
                attemptSnapshot: {
                    optionId: snapshot.option.id,
                    patchId: snapshot.patchEntry.id,
                    patchSha256: snapshot.patchEntry.sha256,
                    baseRevision: snapshot.patchEntry.baseRevision,
                    preHead: currentBase,
                    preBranch,
                    preSvnUrl,
                    preSvnMaxWcRev: preSvnMaxWcRev !== null ? String(preSvnMaxWcRev) : null,
                    preSvnRemoteProbe:
                        vcs.type === 'svn'
                            ? { head: preSvnRemoteProbe, file: preSvnReviewRemoteProbe }
                            : null,
                    preAiReviewDigest,
                    approvedPatchPaths: [...snapshot.approvedPatchPaths],
                },
            });
            writeWindowOpened = true;

            const applied = await runProgrammaticApply({ ctx, svnShadowConfig, emitStage });
            if (!applied.ok) return finalizeOutcome(applied.outcome);

            const checked = await runGatesAndTamperCheck({
                ctx,
                applyMode: applied.applyMode,
                applySummary: applied.applySummary,
                ...(applied.patchRestore ? { patchRestore: applied.patchRestore } : {}),
                svnShadowHandle: applied.svnShadowHandle,
                runGatesFn,
                emitStage,
            });
            if (!checked.ok) return finalizeOutcome(checked.outcome);

            emitStage('commit', 'running');
            log('步骤 10：写入批准记录并执行原子落地提交');
            const landed = await landApprovalCommit({
                ctx,
                applyMode: applied.applyMode,
                applySummary: applied.applySummary,
                gateResults: checked.gateResults,
                businessPathsToVerify: checked.businessPathsToVerify,
                preGateBusiness: checked.preGateBusiness,
                ...(applied.patchRestore ? { patchRestore: applied.patchRestore } : {}),
                attemptNumber,
                maxRetries: MAX_COMMIT_RETRIES,
            });
            if (landed.retry) {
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
            if (landed.outcome.status === 'COMMITTED' && !input.autoFixContext) {
                // 阶段二自动修复在 SVN 下由外层先执行干净 svn update -r <rev> 再同步影子 Git，避免混合版本污染 revMap。
                await advanceSvnShadowAfterCommit({
                    deps,
                    commitRevision: landed.outcome.commitRevision,
                    svnShadowHandle: applied.svnShadowHandle,
                    svnShadowConfig,
                });
            }
            emitStage(
                'commit',
                landed.outcome.status === 'COMMITTED' ? 'completed' : 'failed',
                landed.outcome.message,
            );
            return finalizeOutcome(landed.outcome);
        }

        emitStage('commit', 'failed', '批准重试次数耗尽');
        return finalizeOutcome(makeAbortOutcome(jobId, 'MAX_RETRIES_EXCEEDED', '批准重试次数耗尽'));
    } catch (error) {
        if (writeWindowOpened) {
            const detail = error instanceof Error ? error.message : String(error);
            return finalizeOutcome(
                makeRecoveryOutcome(
                    jobId,
                    'COMMIT_OUTCOME_UNKNOWN',
                    `批准写入窗口内发生未预期异常：${detail}`,
                ),
            );
        }
        throw error;
    }
}
