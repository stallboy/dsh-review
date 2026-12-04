/**
 * 批准程序性应用与三方合并阶段（AC-APPROVE-01 / AC-APPROVE-MERGE-01 / AC-REPAIR-ASSIST）：
 * - SVN shadow_git 白名单与配置校验（结构化 shadowGitErrors）；
 * - 严格应用 → Git 原生三方合并 / SVN 外部影子 Git 三方合并 → 真实冲突转交 Mode C。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    defaultShadowGitConfig,
    loadReviewers,
    type ShadowGitConfig,
} from '../domain/reviewers.js';
import type { ApprovalOutcome, RepairApplyMode } from '../domain/types.js';
import {
    checkShadowWhitelist,
    mergeSvnPatchWithShadowGit,
    type ShadowGitHandle,
} from '../vcs/index.js';
import {
    makeAbortOutcome,
    makeRecoveryOutcome,
    type ApprovalAttemptContext,
    type ApprovalDeps,
    type EmitStageFn,
    type ValidatedSnapshot,
} from './context.js';
import { gitMergePatchFromBase } from './merge.js';
import { runModeCAssist } from './mode-c.js';
import { revertAndVerifyClean, verifyWorkspaceCleanState } from './preconditions.js';

export type ApplyPhaseResult =
    | {
          ok: true;
          applyMode: RepairApplyMode;
          applySummary: string;
          patchRestore?: () => Promise<void>;
          svnShadowHandle: ShadowGitHandle | null;
      }
    | { ok: false; outcome: ApprovalOutcome };

export async function resolveSvnShadowScope(
    deps: ApprovalDeps,
    snapshot: ValidatedSnapshot,
    emitStage: EmitStageFn,
): Promise<{ ok: true; config: ShadowGitConfig } | { ok: false; outcome: ApprovalOutcome }> {
    let reviewersConfig: Awaited<ReturnType<typeof loadReviewers>>;
    try {
        reviewersConfig = await loadReviewers(deps.vcs.root, snapshot.source);
    } catch (error) {
        const detail = `无法读取 .ai-review/reviewers.yml 以核验 shadow_git 范围：${error instanceof Error ? error.message : String(error)}`;
        emitStage('apply', 'failed', detail);
        emitStage('agent_assist', 'skipped');
        return { ok: false, outcome: makeAbortOutcome(deps.jobId, 'INVALID_CANDIDATE', detail) };
    }
    let config: ShadowGitConfig;
    if (reviewersConfig.exists) {
        if (reviewersConfig.shadowGitErrors.length > 0) {
            const detail = `.ai-review/reviewers.yml 的 shadow_git 配置无效，无法核验补丁范围：${reviewersConfig.shadowGitErrors.join('；')}`;
            emitStage('apply', 'failed', detail);
            emitStage('agent_assist', 'skipped');
            return {
                ok: false,
                outcome: makeAbortOutcome(deps.jobId, 'INVALID_CANDIDATE', detail),
            };
        }
        config = reviewersConfig.shadowGit;
    } else {
        config = defaultShadowGitConfig();
    }
    const scopeCheck = checkShadowWhitelist(config, snapshot.approvedPatchPaths);
    if (!scopeCheck.ok) {
        emitStage('apply', 'failed', scopeCheck.detail);
        emitStage('agent_assist', 'skipped');
        return {
            ok: false,
            outcome: makeAbortOutcome(deps.jobId, 'INVALID_CANDIDATE', scopeCheck.detail),
        };
    }
    return { ok: true, config };
}

type ThreeWayBranchResult =
    | {
          kind: 'applied';
          applyMode: RepairApplyMode;
          applySummary: string;
          patchRestore?: () => Promise<void>;
          svnShadowHandle: ShadowGitHandle | null;
      }
    | {
          kind: 'conflict';
          conflictMessage: string;
          conflictPaths: string[];
          patchRestore?: () => Promise<void>;
          svnShadowHandle: ShadowGitHandle | null;
      }
    | { kind: 'terminal'; outcome: ApprovalOutcome };

async function runGitThreeWayFallback(
    ctx: ApprovalAttemptContext,
    emitStage: EmitStageFn,
): Promise<ThreeWayBranchResult> {
    const { deps, snapshot, preHead, preBranch, preSvnUrl, preAiReviewDigest } = ctx;
    const { vcs, jobId, log } = deps;
    const { patchEntry, rawBytes, patchText, approvedPatchPaths } = snapshot;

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
        return {
            kind: 'applied',
            applyMode: 'program_3way',
            applySummary: '基于 Base 构造临时补丁提交并完成原生 Git 三方合并',
            svnShadowHandle: null,
        };
    }
    if (gitMerged.status === 'non_ancestor') {
        emitStage('apply', 'failed', gitMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: {
                status: 'FALLBACK_TO_OPEN',
                jobId,
                reason: 'PATCH_CONFLICT',
                message: `补丁基准不是当前基线祖先，无法三方合并（${gitMerged.detail}），已退回待审核`,
            },
        };
    }
    if (gitMerged.status === 'invalid_base_patch') {
        emitStage('apply', 'failed', gitMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: makeAbortOutcome(jobId, 'INVALID_CANDIDATE', gitMerged.detail),
        };
    }
    if (gitMerged.status === 'conflict') {
        if (gitMerged.conflictPaths.length > 0) {
            return {
                kind: 'conflict',
                conflictMessage: gitMerged.detail,
                conflictPaths: gitMerged.conflictPaths,
                svnShadowHandle: null,
            };
        }
        const rev = await revertAndVerifyClean({
            vcs,
            preHead,
            preBranch,
            preSvnUrl,
            preAiReviewDigest,
        });
        if (!rev.ok) {
            emitStage('apply', 'failed', rev.detail);
            return {
                kind: 'terminal',
                outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
            };
        }
        emitStage('apply', 'failed', gitMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: {
                status: 'FALLBACK_TO_OPEN',
                jobId,
                reason: 'PATCH_CONFLICT',
                message: `补丁三方合并未产生有效业务变更（${gitMerged.detail}），已退回待审核`,
            },
        };
    }
    if (gitMerged.status === 'process_tree_not_stopped') {
        emitStage('apply', 'failed', gitMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', gitMerged.detail),
        };
    }
    const rev = await revertAndVerifyClean({
        vcs,
        preHead,
        preBranch,
        preSvnUrl,
        preAiReviewDigest,
    });
    if (!rev.ok) {
        emitStage('apply', 'failed', rev.detail);
        return {
            kind: 'terminal',
            outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
        };
    }
    emitStage('apply', 'failed', gitMerged.detail);
    emitStage('agent_assist', 'skipped');
    if (deps.signal?.aborted) {
        return {
            kind: 'terminal',
            outcome: makeAbortOutcome(jobId, 'RUNNER_FAILED', '批准任务已取消'),
        };
    }
    return {
        kind: 'terminal',
        outcome: {
            status: 'FALLBACK_TO_OPEN',
            jobId,
            reason: 'PATCH_CONFLICT',
            message: `Git 三方合并不可用（${gitMerged.detail}），已退回待审核`,
        },
    };
}

async function runSvnThreeWayFallback(
    ctx: ApprovalAttemptContext,
    svnShadowConfig: ShadowGitConfig | undefined,
    strictMessage: string,
    emitStage: EmitStageFn,
): Promise<ThreeWayBranchResult> {
    const { deps, snapshot, currentBase, preHead, preBranch, preSvnUrl, preAiReviewDigest } = ctx;
    const { vcs, settings, jobId, log } = deps;
    const { patchEntry, rawBytes, patchText, approvedPatchPaths } = snapshot;

    log('严格应用遇到上下文冲突，尝试经外部纯元数据影子 Git 基于 Base 执行三方合并');
    const shadowConfig = svnShadowConfig ?? defaultShadowGitConfig();
    const shadowMerged = await mergeSvnPatchWithShadowGit({
        svnRoot: vcs.root,
        ...(settings.shadowGitRoot ? { shadowGitRoot: settings.shadowGitRoot } : {}),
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
        return {
            kind: 'applied',
            applyMode: 'program_3way',
            applySummary: '经外部纯元数据影子 Git 基于 Base 完成三方合并',
            svnShadowHandle: shadowMerged.handle,
            patchRestore: () => shadowMerged.handle.restoreOwned(),
        };
    }
    if (shadowMerged.status === 'invalid_candidate') {
        emitStage('apply', 'failed', shadowMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: makeAbortOutcome(jobId, 'INVALID_CANDIDATE', shadowMerged.detail),
        };
    }
    if (shadowMerged.status === 'source_mismatch') {
        emitStage('apply', 'failed', shadowMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: {
                status: 'FALLBACK_TO_OPEN',
                jobId,
                reason: 'PATCH_CONFLICT',
                message: `补丁程序性应用受阻（${strictMessage.slice(0, 300)}）；SVN 影子 Git 基线或来源不匹配（${shadowMerged.detail}），已退回待审核`,
            },
        };
    }
    if (shadowMerged.status === 'sync_failed') {
        emitStage('apply', 'failed', shadowMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: makeAbortOutcome(jobId, 'SYNC_FAILED', shadowMerged.detail),
        };
    }
    if (
        shadowMerged.status === 'process_tree_not_stopped' ||
        shadowMerged.status === 'restore_failed'
    ) {
        emitStage('apply', 'failed', shadowMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', shadowMerged.detail),
        };
    }
    if (shadowMerged.status === 'conflict') {
        const patchRestore = () => shadowMerged.handle.restoreOwned();
        if (shadowMerged.conflictPaths.length > 0) {
            return {
                kind: 'conflict',
                conflictMessage: shadowMerged.detail,
                conflictPaths: shadowMerged.conflictPaths,
                patchRestore,
                svnShadowHandle: shadowMerged.handle,
            };
        }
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
            return {
                kind: 'terminal',
                outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
            };
        }
        emitStage('apply', 'failed', shadowMerged.detail);
        emitStage('agent_assist', 'skipped');
        return {
            kind: 'terminal',
            outcome: {
                status: 'FALLBACK_TO_OPEN',
                jobId,
                reason: 'PATCH_CONFLICT',
                message: `SVN 影子 Git 三方合并未产生有效业务变更（${shadowMerged.detail}），已退回待审核`,
            },
        };
    }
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
        return {
            kind: 'terminal',
            outcome: makeRecoveryOutcome(
                jobId,
                'RESTORE_INCOMPLETE',
                `SVN 影子 Git 三方合并不可用且未能确认工作区洁净（${shadowMerged.detail}；${cleanCheck.detail}）`,
            ),
        };
    }
    emitStage('apply', 'failed', shadowMerged.detail);
    emitStage('agent_assist', 'skipped');
    if (deps.signal?.aborted) {
        return {
            kind: 'terminal',
            outcome: makeAbortOutcome(jobId, 'RUNNER_FAILED', '批准任务已取消'),
        };
    }
    return {
        kind: 'terminal',
        outcome: {
            status: 'FALLBACK_TO_OPEN',
            jobId,
            reason: 'PATCH_CONFLICT',
            message: `SVN 影子 Git 三方合并不可用（${shadowMerged.detail}），已退回待审核`,
        },
    };
}

export async function runProgrammaticApply(params: {
    ctx: ApprovalAttemptContext;
    svnShadowConfig: ShadowGitConfig | undefined;
    emitStage: EmitStageFn;
}): Promise<ApplyPhaseResult> {
    const { ctx, svnShadowConfig, emitStage } = params;
    const { deps, snapshot, preHead, preBranch, preSvnUrl, preAiReviewDigest } = ctx;
    const { vcs, settings, jobId, log } = deps;
    const { option, patchEntry, rawBytes } = snapshot;

    emitStage('apply', 'running');
    log(`步骤 7：程序性应用方案 ${option.id} 补丁 ${patchEntry.patch}`);

    const tempPatchDir = await mkdtemp(path.join(tmpdir(), 'dcr-approve-patch-'));
    let strict: Awaited<ReturnType<NonNullable<typeof vcs.applyPatchForApproval>>>;
    try {
        const tempPatchFile = path.join(tempPatchDir, patchEntry.patch);
        await writeFile(tempPatchFile, rawBytes);
        strict = vcs.applyPatchForApproval
            ? await vcs.applyPatchForApproval(tempPatchFile, deps.signal)
            : { ...(await vcs.applyPatch(tempPatchFile, false)), workspace: 'unknown' as const };
    } finally {
        await rm(tempPatchDir, { recursive: true, force: true }).catch(() => undefined);
    }

    if (strict.ok) {
        emitStage('apply', 'completed', '程序严格应用成功');
        emitStage('agent_assist', 'skipped', '程序性应用已成功');
        return {
            ok: true,
            applyMode: 'program_strict',
            applySummary: '程序严格应用成功',
            ...(strict.restore ? { patchRestore: strict.restore } : {}),
            svnShadowHandle: null,
        };
    }

    if (strict.workspace === 'unknown') {
        emitStage('apply', 'failed', strict.message);
        return {
            ok: false,
            outcome: makeRecoveryOutcome(
                jobId,
                'SYNC_STATE_UNKNOWN',
                `程序性应用结果不明，已保留现场：${strict.message}`,
            ),
        };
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
            return {
                ok: false,
                outcome: makeRecoveryOutcome(jobId, 'RESTORE_INCOMPLETE', rev.detail),
            };
        }
    }
    if (deps.signal?.aborted) {
        emitStage('apply', 'failed', '批准任务已取消');
        return {
            ok: false,
            outcome: makeAbortOutcome(jobId, 'RUNNER_FAILED', '批准任务已取消'),
        };
    }

    const merged =
        vcs.type === 'git'
            ? await runGitThreeWayFallback(ctx, emitStage)
            : await runSvnThreeWayFallback(ctx, svnShadowConfig, strict.message, emitStage);

    if (merged.kind === 'terminal') {
        return { ok: false, outcome: merged.outcome };
    }
    if (merged.kind === 'applied') {
        emitStage('apply', 'completed', merged.applySummary);
        emitStage('agent_assist', 'skipped', '程序性应用已成功');
        return {
            ok: true,
            applyMode: merged.applyMode,
            applySummary: merged.applySummary,
            ...(merged.patchRestore ? { patchRestore: merged.patchRestore } : {}),
            svnShadowHandle: merged.svnShadowHandle,
        };
    }

    if (ctx.input.autoFixContext) {
        // SPEC §2.5 / I19：阶段二后置自动修复强制禁用 Mode C，遇真实合并冲突直接还原并退回 open。
        if (merged.svnShadowHandle) {
            await merged.svnShadowHandle.clearMergeState().catch(() => undefined);
        }
        const reverted = await revertAndVerifyClean({
            vcs: ctx.deps.vcs,
            preHead: ctx.preHead,
            preBranch: ctx.preBranch,
            preSvnUrl: ctx.preSvnUrl,
            preAiReviewDigest: ctx.preAiReviewDigest,
            ...(merged.patchRestore ? { patchRestore: merged.patchRestore } : {}),
        });
        if (!reverted.ok) {
            emitStage('apply', 'failed', reverted.detail);
            return {
                ok: false,
                outcome: makeRecoveryOutcome(
                    ctx.deps.jobId,
                    'RESTORE_INCOMPLETE',
                    `自动修复合并冲突后还原工作区失败：${reverted.detail}`,
                ),
            };
        }
        emitStage('apply', 'failed', '阶段二自动修复合并产生冲突（禁用 Mode C），已还原退回待审');
        return {
            ok: false,
            outcome: {
                status: 'FALLBACK_TO_OPEN',
                jobId: ctx.deps.jobId,
                reason: 'PATCH_CONFLICT',
                message: `阶段二自动修复合并产生冲突（强制禁用 Mode C）：${merged.conflictMessage}`,
            },
        };
    }

    emitStage('apply', 'completed', '合并产生冲突，转入冲突解决');
    emitStage('agent_assist', 'running');
    const svnShadowHandle = merged.svnShadowHandle;
    const preShadowGitHead = svnShadowHandle
        ? await svnShadowHandle.getHead().catch(() => null)
        : null;
    const assist = await runModeCAssist({
        ctx,
        conflictMessage: merged.conflictMessage,
        conflictPaths: merged.conflictPaths,
        preShadowGitHead,
        ...(merged.patchRestore ? { patchRestore: merged.patchRestore } : {}),
        ...(svnShadowHandle
            ? {
                  getShadowGitHead: () => svnShadowHandle.getHead(),
                  clearSvnShadowMerge: () => svnShadowHandle.clearMergeState(),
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
        return { ok: false, outcome: assist.outcome };
    }
    emitStage('agent_assist', 'completed', assist.applySummary);
    return {
        ok: true,
        applyMode: 'agent_assisted',
        applySummary: assist.applySummary,
        ...(merged.patchRestore ? { patchRestore: merged.patchRestore } : {}),
        svnShadowHandle: merged.svnShadowHandle,
    };
}
