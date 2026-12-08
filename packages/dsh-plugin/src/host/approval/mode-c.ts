/**
 * Mode C 获批冲突解决与工作区硬护栏（AC-REPAIR-ASSIST / I19）：
 * - 拆分原 465 行 `runModeCAssist` 为冲突扫描、实质变更导出提交与主协调函数；
 * - 修复 `clearSvnShadowMerge()` 吞异常与 `safeRevertOrRecover` 漏传 `patchRestore` 缺陷；
 * - 复用 `context.ts` 的 `ApprovalAttemptContext` 与统一 `detectSvnSneakyCommit()`。
 */

import { lstat, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { commitWithThreeBranchRecovery } from '../domain/commit-recovery.js';
import { isRepoRelativePath } from '../domain/invariants.js';
import { sanitizeMarkdownSection } from '../domain/issue-publication-render.js';
import { nextUpdatedAt, sha256Hex } from '../domain/issue-review.js';
import { appendReviewHistorySection } from '../domain/mode-b-ledger.js';
import { isAiReviewPath, parsePatch } from '../domain/patch.js';
import type { ApprovalOutcome, PatchEntry, ReviewFrontmatter } from '../domain/types.js';
import { hasSymlinkEscape } from '../runtime/paths.js';
import {
    buildModeCPrompt,
    loadModeCSystemPrompt,
    parseModeCOutput,
    runAgent,
    wrapAgentPrompt,
} from '../runtime/runner.js';
import { auditFiles } from '../store/audit-files.js';
import { gitBlobHash } from '../vcs/index.js';
import {
    detectSvnSneakyCommit,
    makeAbortOutcome,
    makeRecoveryOutcome,
    type ApprovalAttemptContext,
} from './context.js';
import { hasConflictMarkers } from './merge.js';
import { stampSvnApprovalSource } from '../vcs/svn-approval-source.js';
import { digestAiReviewDir, revertAndVerifyClean } from './preconditions.js';

export type ModeCAssistOutcome =
    | { kind: 'applied'; applySummary: string }
    | { kind: 'terminal'; outcome: ApprovalOutcome };

async function scanRemainingConflictMarkers(
    root: string,
    pathsToScan: readonly string[],
): Promise<string[]> {
    const remaining: string[] = [];
    for (const rel of pathsToScan) {
        if (!isRepoRelativePath(rel) || isAiReviewPath(rel)) continue;
        const abs = path.join(root, rel);
        const st = await lstat(abs).catch(() => null);
        if (!st?.isFile() || st.isSymbolicLink()) continue;
        const content = await readFile(abs).catch(() => null);
        if (content && hasConflictMarkers(content)) {
            remaining.push(rel);
        }
    }
    return remaining;
}

async function handleMaterialChangeFallback(params: {
    ctx: ApprovalAttemptContext;
    dirtyPaths: readonly string[];
    summary: string;
    aiReviewTampered: boolean;
    safeRevertOrRecover: (includeAiReview: boolean) => Promise<ModeCAssistOutcome | null>;
}): Promise<ModeCAssistOutcome> {
    const { ctx, dirtyPaths, summary, aiReviewTampered, safeRevertOrRecover } = params;
    const { deps, snapshot, preHead } = ctx;
    const { store, vcs, jobId } = deps;
    const { candidate, option, approvedPatchPaths } = snapshot;

    const abort = (
        reason: Extract<ApprovalOutcome, { status: 'ABORTED' }>['reason'],
        message: string,
    ): ModeCAssistOutcome => ({
        kind: 'terminal',
        outcome: makeAbortOutcome(jobId, reason, message),
    });

    const safePaths = [...new Set([...approvedPatchPaths, ...dirtyPaths])].filter(
        (p) => isRepoRelativePath(p) && !isAiReviewPath(p),
    );
    let exportedDiff = '';
    try {
        exportedDiff = await vcs.exportWorkingTreeDiff(preHead, safePaths);
    } catch (error) {
        const revertFail = await safeRevertOrRecover(aiReviewTampered);
        if (revertFail) return revertFail;
        return abort(
            'RUNNER_FAILED',
            `导出 Mode C 实质变更补丁失败：${error instanceof Error ? error.message : String(error)}`,
        );
    }

    const revertFail = await safeRevertOrRecover(aiReviewTampered);
    if (revertFail) return revertFail;

    if (!exportedDiff.trim()) {
        return abort('RUNNER_FAILED', 'Mode C 声明实质变化但未产生有效业务 diff');
    }
    const parsedNew = parsePatch(exportedDiff);
    if (
        parsedNew.paths.length === 0 ||
        parsedNew.paths.some((p) => !isRepoRelativePath(p) || isAiReviewPath(p)) ||
        parsedNew.unsafeModes.length > 0
    ) {
        return abort('RUNNER_FAILED', 'Mode C 导出的新补丁包含非法路径或禁止文件模式');
    }

    const { id: newPatchId, patch: newPatchName } = store.nextPatchNumber(candidate.meta);
    const relReviewPath = `.ai-review/${candidate.id}/review.md`;
    const relNewPatchPath = `.ai-review/${candidate.id}/${newPatchName}`;
    const newPatchAbs = path.join(candidate.dirPath, newPatchName);
    const newPatchBytes = Buffer.from(exportedDiff, 'utf8');

    await auditFiles(vcs.root, { op: 'write', paths: [relNewPatchPath], text: exportedDiff });
    const check = await vcs.checkPatch(newPatchAbs);
    if (!check.ok) {
        await rm(newPatchAbs, { force: true }).catch(() => undefined);
        return abort('RUNNER_FAILED', `Mode C 导出的新补丁未通过只读预检：${check.message}`);
    }

    const at = nextUpdatedAt(candidate.meta.updatedAt);
    const newPatchEntry: PatchEntry = {
        id: newPatchId,
        patch: newPatchName,
        optionId: option.id,
        baseRevision: preHead,
        author: 'ai',
        sha256: sha256Hex(newPatchBytes),
    };
    if (vcs.type === 'svn') {
        await stampSvnApprovalSource(vcs, newPatchEntry, parsedNew.paths).catch(() => undefined);
    }

    const reviewBackup =
        (await snapshot.source?.readReviewText(candidate.month, candidate.slug)) ??
        (await readFile(candidate.reviewPath, 'utf8'));
    const mergedTargets = [...new Set([...candidate.meta.targetFiles, ...parsedNew.paths])];
    const nextMeta: ReviewFrontmatter = {
        ...candidate.meta,
        status: 'open',
        baseRevision: preHead,
        targetFiles: mergedTargets,
        recordRevision: candidate.meta.recordRevision + 1,
        updatedAt: at,
        patches: [...candidate.meta.patches, newPatchEntry],
        options: candidate.meta.options.map((o) =>
            o.id === option.id ? { ...o, currentPatch: newPatchId } : o,
        ),
    };
    const safeSummary = sanitizeMarkdownSection(summary) || summary.trim();
    const nextBody = appendReviewHistorySection(
        candidate.body,
        `## 记录版本 ${String(nextMeta.recordRevision)}\n- Mode C 实质变化回退重审：方案 \`${option.id}\` 追加补丁 \`${newPatchName}\`。\n\n${safeSummary}`,
    );
    await store.write({ ...candidate, meta: nextMeta, body: nextBody }, { touchUpdatedAt: false });

    const expectedReviewBlob = gitBlobHash(await readFile(candidate.reviewPath));
    const expectedPatchBlob = gitBlobHash(newPatchBytes);
    const committed = await commitWithThreeBranchRecovery({
        vcs,
        probePaths: [relReviewPath, relNewPatchPath],
        commitInput: {
            message: `review(${candidate.id}): Mode C 实质变更生成新补丁 ${newPatchName} 重新人审 [skip ci]`,
            paths: [relReviewPath, relNewPatchPath],
            verifyEntries: [
                { path: relReviewPath, blobHash: expectedReviewBlob },
                { path: relNewPatchPath, blobHash: expectedPatchBlob },
            ],
        },
        verifyOnProbeChange: async (rev) => {
            const revReview = await vcs.readFileAt(rev, relReviewPath).catch(() => null);
            const revPatch = await vcs.readFileAt(rev, relNewPatchPath).catch(() => null);
            return (
                revReview !== null &&
                revPatch !== null &&
                gitBlobHash(revReview) === expectedReviewBlob &&
                gitBlobHash(revPatch) === expectedPatchBlob
            );
        },
        restoreOnProvenNotCommitted: async () => {
            await auditFiles(vcs.root, {
                op: 'write',
                paths: [relReviewPath],
                text: reviewBackup,
            });
            await rm(newPatchAbs, { force: true });
        },
        probeExpectation: {
            expectedReviewPath: relReviewPath,
            expectedReviewBlob,
            expectedExtraEntries: [{ path: relNewPatchPath, blobHash: expectedPatchBlob }],
        },
        ...(deps.recoveryStore
            ? {
                  recoveryStore: deps.recoveryStore,
                  recoveryContext: {
                      repoRoot: vcs.root,
                      kind: 'approve',
                      jobId,
                      candidateId: candidate.id,
                  },
              }
            : {}),
    });

    if (committed.status === 'committed') {
        return {
            kind: 'terminal',
            outcome: {
                status: 'FALLBACK_TO_OPEN',
                jobId,
                reason: 'MATERIAL_CHANGE',
                newRevision: nextMeta.recordRevision,
                message: `Mode C 冲突解决产生实质变更（${summary}），已导出新补丁 ${newPatchName}、还原业务并退回重新人审`,
            },
        };
    }
    if (committed.status === 'recovery_required') {
        return {
            kind: 'terminal',
            outcome: makeRecoveryOutcome(
                jobId,
                committed.reason,
                committed.detail,
                `Mode C 新补丁提交进入恢复态：${committed.detail}`,
            ),
        };
    }
    return abort('COMMIT_FAILED', `Mode C 新补丁提交失败并已还原：${committed.errorOutput}`);
}

export async function runModeCAssist(params: {
    ctx: ApprovalAttemptContext;
    conflictMessage: string;
    conflictPaths: readonly string[];
    preShadowGitHead?: string | null;
    patchRestore?: () => Promise<void>;
    getShadowGitHead?: () => Promise<string | null>;
    clearSvnShadowMerge?: () => Promise<void>;
}): Promise<ModeCAssistOutcome> {
    const {
        ctx,
        conflictMessage,
        conflictPaths,
        preShadowGitHead = null,
        patchRestore,
        getShadowGitHead,
        clearSvnShadowMerge,
    } = params;
    const {
        deps,
        snapshot,
        currentBase,
        preHead,
        preBranch,
        preSvnUrl,
        preSvnRemoteProbe,
        preSvnMaxWcRev,
        preAiReviewDigest,
    } = ctx;
    const { vcs, settings, jobId, log } = deps;
    const { candidate, option, patchEntry, patchText, approvedPatchPaths } = snapshot;

    const abort = (
        reason: Extract<ApprovalOutcome, { status: 'ABORTED' }>['reason'],
        message: string,
        detail?: string,
    ): ModeCAssistOutcome => ({
        kind: 'terminal',
        outcome: makeAbortOutcome(jobId, reason, message, detail ? { detail } : undefined),
    });

    const recover = (
        reason: Extract<ApprovalOutcome, { status: 'RECOVERY_REQUIRED' }>['reason'],
        detail: string,
        message?: string,
    ): ModeCAssistOutcome => ({
        kind: 'terminal',
        outcome: makeRecoveryOutcome(jobId, reason, detail, message),
    });

    const modeCPrompt = wrapAgentPrompt(
        await loadModeCSystemPrompt(),
        buildModeCPrompt({
            candidate,
            option,
            patchEntry,
            patchText,
            approvedPatchPaths,
            targetBase: currentBase,
            conflictMessage,
            vcsType: vcs.type,
            repoRoot: vcs.root,
        }),
    );

    if (!settings.autoFixOnFailure || settings.runner === 'manual') {
        const reverted = await revertAndVerifyClean({
            vcs,
            preHead,
            preBranch,
            preSvnUrl,
            preAiReviewDigest,
            ...(patchRestore ? { patchRestore } : {}),
        });
        if (!reverted.ok) {
            return recover('RESTORE_INCOMPLETE', reverted.detail);
        }
        return {
            kind: 'terminal',
            outcome: {
                status: 'FALLBACK_TO_OPEN',
                jobId,
                reason: 'PATCH_CONFLICT',
                ...(settings.runner === 'manual' ? { manualPrompt: modeCPrompt } : {}),
                message: `补丁基于 Base 合并产生真实冲突（${conflictMessage.slice(0, 300)}），已中止合并还原并退回待审核`,
            },
        };
    }

    log('合并产生真实冲突，唤起冲突解决 Agent（Mode C：仅限工作区解决冲突标记）');
    const modeCResult = deps.runModeC
        ? await deps.runModeC({ prompt: modeCPrompt, cwd: vcs.root, signal: deps.signal })
        : await runAgent({
              kind: settings.runner === 'dsh' ? 'dsh' : 'external',
              settings,
              cwd: vcs.root,
              prompt: modeCPrompt,
              log,
              ...(deps.debugLog ? { debugLog: deps.debugLog } : {}),
              timeoutMs: 30 * 60_000,
              label: 'Mode C 获批冲突解决',
              ...(deps.signal ? { signal: deps.signal } : {}),
              ...(deps.resolveCredential ? { resolveCredential: deps.resolveCredential } : {}),
          });

    if (modeCResult.processTreeStopped === false) {
        return recover(
            'RESTORE_INCOMPLETE',
            'Mode C 冲突解决执行器退出后未能确认后代进程树已完全停止，严禁盲目还原，已保留现场',
        );
    }

    // AC-REPAIR-ASSIST / I19：严禁回退 outputTail，防止非助手事件伪造 Mode C 裁决。
    const verdict = parseModeCOutput(modeCResult.assistantText);
    const postHead = await vcs.getCurrentBase();
    const postBranch = vcs.type === 'git' ? ((await vcs.getCurrentBranch?.()) ?? null) : null;
    const postSvnUrl = vcs.type === 'svn' ? ((await vcs.getSvnUrl?.()) ?? null) : null;
    const nonMergeGitOp =
        vcs.type === 'git' ? Boolean(await vcs.hasNonMergeGitOperation?.()) : false;

    const svnSneaky = await detectSvnSneakyCommit({
        vcs,
        phaseLabel: 'Mode C 执行',
        preSvnMaxWcRev,
        preSvnRemoteProbe,
        approvedPatchPaths,
        checkApprovedPaths: true,
        excludeLocalDirtyDeletions: false,
    });
    if (!svnSneaky.ok) {
        return recover('RESTORE_INCOMPLETE', svnSneaky.detail);
    }

    const postShadowGitHead =
        vcs.type === 'svn' && getShadowGitHead ? await getShadowGitHead().catch(() => null) : null;
    const shadowHeadChanged =
        vcs.type === 'svn' && preShadowGitHead !== null && postShadowGitHead !== preShadowGitHead;

    const vcsStateChanged =
        postHead !== preHead ||
        (vcs.type === 'git' && postBranch !== preBranch) ||
        (vcs.type === 'svn' && preSvnUrl !== null && postSvnUrl !== preSvnUrl) ||
        shadowHeadChanged;

    const postAiReviewDigest = await digestAiReviewDir(vcs.root).catch(() => null);
    const aiReviewTampered =
        postAiReviewDigest === null || postAiReviewDigest !== preAiReviewDigest;
    const allowedSet = new Set(approvedPatchPaths);

    const safeRevertOrRecover = async (
        includeAiReview: boolean,
    ): Promise<ModeCAssistOutcome | null> => {
        if (vcs.type === 'svn' && clearSvnShadowMerge) {
            try {
                await clearSvnShadowMerge();
            } catch (error) {
                return recover(
                    'RESTORE_INCOMPLETE',
                    `清理 SVN 影子 Git 合并态失败：${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }
        // Mode C 执行后可能触及获批补丁之外的业务文件（如 material_change 新增/删除/重命名），
        // 不可仅调用局限于原补丁范围的 patchRestore，须经 revertBusinessWorkspace 全量还原业务目录。
        const res = await revertAndVerifyClean({
            vcs,
            preHead,
            preBranch,
            preSvnUrl,
            preAiReviewDigest,
            includeAiReview,
            useResetHard: vcs.type === 'git' && (vcsStateChanged || includeAiReview),
        });
        if (!res.ok) {
            return recover('RESTORE_INCOMPLETE', res.detail);
        }
        return null;
    };

    if (vcsStateChanged || nonMergeGitOp) {
        const revertFail = await safeRevertOrRecover(aiReviewTampered);
        if (revertFail) return revertFail;
        const reason = nonMergeGitOp
            ? 'Mode C 留下未完成的 rebase/cherry-pick/revert 状态'
            : vcs.type === 'git'
              ? `Mode C 擅自改变了 Git 基线或分支（${preBranch ?? 'detached'}@${preHead.slice(0, 12)} -> ${postBranch ?? 'detached'}@${(postHead ?? 'null').slice(0, 12)}）`
              : `Mode C 擅自改变了 SVN 基线或 URL（r${preHead} -> r${postHead ?? 'null'}）`;
        return abort('RUNNER_FAILED', `Mode C 违反仅工作区约束并已回滚：${reason}`);
    }

    const preClearStatus = await vcs.ensureCleanWorkspace();
    const initialDirty = preClearStatus.dirtyPaths;
    const initialForbidden = initialDirty.some((p) => !isRepoRelativePath(p) || isAiReviewPath(p));
    const initialSymlinkBad = !initialForbidden && (await hasSymlinkEscape(vcs.root, initialDirty));

    const remainingConflicts =
        !initialForbidden && !initialSymlinkBad
            ? await scanRemainingConflictMarkers(vcs.root, [
                  ...new Set([...initialDirty, ...conflictPaths]),
              ])
            : [];

    if (vcs.type === 'git') {
        try {
            await vcs.clearMergeState?.();
        } catch (error) {
            const revertFail = await safeRevertOrRecover(aiReviewTampered);
            if (revertFail) return revertFail;
            return abort(
                'RUNNER_FAILED',
                `清理合并态失败并已还原：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    } else if (clearSvnShadowMerge) {
        try {
            await clearSvnShadowMerge();
        } catch (error) {
            return recover(
                'RESTORE_INCOMPLETE',
                `清理 SVN 影子 Git 合并态失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    const postClean = await vcs.ensureCleanWorkspace();
    const statusUnavailable =
        (!preClearStatus.clean && initialDirty.length === 0) ||
        (!postClean.clean && postClean.dirtyPaths.length === 0);
    const dirtyPaths = postClean.dirtyPaths;
    const hasForbidden =
        initialForbidden || dirtyPaths.some((p) => !isRepoRelativePath(p) || isAiReviewPath(p));
    const symlinkBad =
        initialSymlinkBad || (!hasForbidden && (await hasSymlinkEscape(vcs.root, dirtyPaths)));

    if (
        !modeCResult.ok ||
        !verdict ||
        aiReviewTampered ||
        statusUnavailable ||
        hasForbidden ||
        symlinkBad ||
        remainingConflicts.length > 0 ||
        dirtyPaths.length === 0
    ) {
        const revertFail = await safeRevertOrRecover(aiReviewTampered);
        if (revertFail) return revertFail;
        const why = aiReviewTampered
            ? 'Mode C 篡改了 .ai-review/ 目录'
            : statusUnavailable
              ? `无法读取完整工作区状态：${postClean.message}`
              : hasForbidden || symlinkBad
                ? 'Mode C 触及禁止路径或符号链接逃逸'
                : remainingConflicts.length > 0
                  ? `工作区仍残留未解决冲突标记（${remainingConflicts.join(', ')}）`
                  : !verdict
                    ? 'Mode C 未返回合法结构化 JSON 结果'
                    : dirtyPaths.length === 0
                      ? 'Mode C 未产生任何业务代码修改（净 diff 为空）'
                      : (modeCResult.errorMessage ?? 'Mode C 执行失败');
        return abort('RUNNER_FAILED', `Mode C 冲突解决失败并已还原：${why}`);
    }

    const outOfScope = dirtyPaths.filter((p) => !allowedSet.has(p));
    if (verdict.verdict === 'material_change' || outOfScope.length > 0) {
        const summary =
            verdict.verdict === 'material_change'
                ? verdict.summary
                : `业务改动超出获批源补丁范围（越界文件：${outOfScope.join(', ')}）`;
        return handleMaterialChangeFallback({
            ctx,
            dirtyPaths,
            summary,
            aiReviewTampered,
            safeRevertOrRecover,
        });
    }

    return {
        kind: 'applied',
        applySummary: `Mode C 工作区冲突等价解决：${verdict.summary}`,
    };
}
