/**
 * 共享写接口入口与 Mode B 提案修订编排：
 * 同步写端点委托给 api-sync-writers.ts，审批事务委托给 api-approve.ts，本模块承载 Mode B 修订/Rebase/收尾并保持统一导出。
 */

import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
    guardFrom,
    readJson,
    requireSelectionFrom,
    sendJson,
    sharedSourceFor,
    stringField,
    type ApiHost,
    type ApiRequest,
    type ApiResponse,
    type Runtime,
} from './api-context.js';
import { assertOwner } from './api-sync-writers.js';
import { stampSvnApprovalSource } from './approval-merge-snapshots.js';
import { auditFiles } from './audit-files.js';
import { commitWithThreeBranchRecovery } from './commit-recovery.js';
import { assertAppendOnlyHistory } from './history-guard.js';
import { COMMENTABLE_STATUSES, requireExplicitSelection, sha256Hex } from './issue-review.js';
import { isAiReviewPath, parsePatch } from './patch.js';
import {
    buildModeBPrompt,
    loadProposalSystemPrompt,
    runAgent,
    unresolvedCommentsForOption,
    wrapAgentPrompt,
} from './runner.js';
import { gitBlobHash } from './vcs.js';
import {
    ApiError,
    type AiFixOutcome,
    type ConcurrencyGuard,
    type IssueSelection,
    type JobRecord,
} from './types.js';

export {
    handlePutSettings,
    handleReviewersInit,
    handleComment,
    handleCommentsBatch,
    handleCommentStatus,
    handleTakeover,
    handleResume,
    handleFindingDecision,
    handleSync,
} from './api-sync-writers.js';
export { handleApprove } from './api-approve.js';

/**
 * I18 / AC-RECOVERY-01：自动化 Mode B 退出（完成、取消或失败）时强制还原业务工作区并核验洁净；
 * 还原异常或工作区仍残留脏文件时持久化 RECOVERY_REQUIRED / RESTORE_INCOMPLETE 并返回恢复终态。
 */
async function revertAndVerifyModeBWorkspace(params: {
    host: ApiHost;
    runtime: Runtime;
    candidateId: string;
    contextLabel: string;
}): Promise<Extract<AiFixOutcome, { status: 'RECOVERY_REQUIRED' }> | null> {
    const { host, runtime, candidateId, contextLabel } = params;
    let revertError: string | null = null;
    try {
        await runtime.vcs.revertBusinessWorkspace();
    } catch (error) {
        revertError = error instanceof Error ? error.message : String(error);
    }
    let cleanError: string | null = null;
    let clean: Awaited<ReturnType<Runtime['vcs']['ensureCleanWorkspace']>> | null = null;
    try {
        clean = await runtime.vcs.ensureCleanWorkspace();
    } catch (error) {
        cleanError = error instanceof Error ? error.message : String(error);
    }
    if (revertError !== null || !clean?.clean) {
        const parts: string[] = [];
        if (revertError) parts.push(`还原异常：${revertError}`);
        if (cleanError) parts.push(`洁净校验异常：${cleanError}`);
        else if (clean && !clean.clean) {
            parts.push(
                `残留路径：${clean.dirtyPaths.join(', ') || clean.message || '工作区不干净'}`,
            );
        }
        const detail = `${contextLabel}后业务工作区未完全还原：${parts.join('；')}`;
        await host.recoveryStore
            .markRecoveryRequired(runtime.root, {
                kind: 'commit',
                reason: 'RESTORE_INCOMPLETE',
                detail,
                candidateId,
            })
            .catch(() => undefined);
        return {
            status: 'RECOVERY_REQUIRED',
            reason: 'RESTORE_INCOMPLETE',
            detail,
            message: '业务工作区未能还原干净，已进入恢复态',
        };
    }
    return null;
}

/** 校验并提交 Mode B 提案修订产物（用于 /ai-fix、/rebase 与 /candidate/finalize）。 */
async function verifyAndCommitModeBProposal(params: {
    host: ApiHost;
    runtime: Runtime;
    id: string;
    guard: ConcurrencyGuard;
    selection: IssueSelection;
    actor: string;
    beforePatchCount: number;
    targetBase: string;
    revertBusinessBeforeVerify: boolean;
    log: (line: string) => void;
}): Promise<AiFixOutcome> {
    const {
        host,
        runtime,
        id,
        guard,
        selection,
        actor,
        beforePatchCount,
        targetBase,
        revertBusinessBeforeVerify,
        log,
    } = params;

    if (revertBusinessBeforeVerify) {
        const recoveryOutcome = await revertAndVerifyModeBWorkspace({
            host,
            runtime,
            candidateId: id,
            contextLabel: 'Mode B 收尾',
        });
        if (recoveryOutcome) return recoveryOutcome;
    } else {
        // 手动/外部 /candidate/finalize 不得删除用户的业务改动，遇到脏工作区立即中止并保留用户内容
        const clean = await runtime.vcs.ensureCleanWorkspace();
        if (!clean.clean) {
            return {
                status: 'ABORTED',
                reason: 'DIRTY_WORKSPACE',
                detail: clean.dirtyPaths.join(', '),
                message: `业务工作区存在未提交改动，已中止收尾并完整保留工作区内容：${clean.dirtyPaths.join(', ')}`,
            };
        }
    }

    const sharedSource = await sharedSourceFor(runtime);
    const sharedBefore = await runtime.store.get(id, null, sharedSource);
    if (sharedBefore.candidate.parseError) {
        return {
            status: 'ABORTED',
            reason: 'INVALID_CANDIDATE',
            message: `共享问题记录损坏：${sharedBefore.candidate.parseError}`,
        };
    }
    try {
        runtime.store.checkGuard(sharedBefore.candidate.meta, guard);
    } catch (error) {
        return {
            status: 'ABORTED',
            reason: 'CONCURRENCY_MISMATCH',
            message: error instanceof Error ? error.message : String(error),
        };
    }
    if (sharedBefore.candidate.meta.owner !== actor) {
        return { status: 'ABORTED', reason: 'CONCURRENCY_MISMATCH', message: '问题负责人已变更' };
    }
    if (!COMMENTABLE_STATUSES.has(sharedBefore.candidate.meta.status)) {
        return {
            status: 'ABORTED',
            reason: 'STATE_CONFLICT',
            message: `当前状态 ${sharedBefore.candidate.meta.status} 不允许 Mode B 提案修订收尾`,
        };
    }

    const localDetail = await runtime.store.get(id, targetBase);
    const localCandidate = localDetail.candidate;
    if (localCandidate.parseError) {
        return {
            status: 'VALIDATION_FAILED',
            errors: [localCandidate.parseError],
            message: '修订后的 review.md 格式校验失败',
        };
    }
    const meta = localCandidate.meta;
    const oldMeta = sharedBefore.candidate.meta;
    const addedPatch =
        meta.patches.length === oldMeta.patches.length + 1
            ? meta.patches[meta.patches.length - 1]
            : undefined;
    // 仅包含 .ai-review/ 元数据提交时业务树未变化，新补丁沿用原业务基线视为合法（SPEC §5.7）。
    let baseCompatible = false;
    if (addedPatch) {
        if (addedPatch.baseRevision === targetBase) {
            baseCompatible = true;
        } else {
            const changes = await runtime.vcs
                .businessChangesBetween(addedPatch.baseRevision, targetBase)
                .catch(() => null);
            baseCompatible = Array.isArray(changes) && changes.length === 0;
        }
    }
    const errors: string[] = [
        ...assertAppendOnlyHistory(oldMeta, meta, {
            mode: 'mode_b',
            targetOptionId: selection.optionId,
            ...(baseCompatible ? {} : { targetBase }),
        }),
    ];

    if (meta.status !== 'pending')
        errors.push(`修订收尾后 status 必须为 pending，当前为 ${meta.status}`);
    if (meta.approval !== null) errors.push('修订收尾后 approval 必须为 null');
    if (meta.patches.length !== beforePatchCount + 1) {
        errors.push(
            `Mode B 必须恰好追加 1 份新补丁（期望 ${String(beforePatchCount + 1)} 份，实际 ${String(meta.patches.length)} 份）`,
        );
    }

    const newPatch = meta.patches[meta.patches.length - 1];
    const updatedOpt = meta.options.find((o) => o.id === selection.optionId);
    if (
        !updatedOpt ||
        !newPatch ||
        newPatch.optionId !== selection.optionId ||
        updatedOpt.currentPatch !== newPatch.id
    ) {
        errors.push(`所选方案 ${selection.optionId} 的 current_patch 未指向新追加补丁`);
    }

    errors.push(...(await runtime.store.validateFullCandidate(localCandidate)));

    let newPatchAbs = '';
    let newPatchRel = '';
    let newPatchPaths: string[] = [];
    if (newPatch) {
        newPatchAbs = path.join(localCandidate.dirPath, newPatch.patch);
        newPatchRel = `.ai-review/${id}/${newPatch.patch}`;
        const check = await runtime.vcs.checkPatch(newPatchAbs);
        if (!check.ok) {
            errors.push(`新补丁 ${newPatch.patch} 只读应用预检失败：${check.message}`);
        }
        const patchRead = await auditFiles(runtime.root, {
            op: 'read',
            paths: [newPatchRel],
        }).catch(() => null);
        const patchBytes = patchRead?.bytes ?? null;
        if (!patchBytes || sha256Hex(patchBytes) !== newPatch.sha256) {
            errors.push(`新补丁 ${newPatch.patch} SHA-256 校验不匹配`);
        } else {
            const parsedNewPatch = parsePatch(patchBytes.toString('utf8'));
            newPatchPaths = parsedNewPatch.paths;
            if (parsedNewPatch.paths.some(isAiReviewPath)) {
                errors.push('新补丁包含禁止路径或 .ai-review/');
            }
            if (parsedNewPatch.unsafeModes.length > 0) {
                errors.push(`新补丁包含禁止的文件模式（${parsedNewPatch.unsafeModes.join(', ')}）`);
            }
        }
    }

    if (errors.length > 0) {
        return {
            status: 'VALIDATION_FAILED',
            errors,
            message: `提案修订产物校验未通过（${String(errors.length)} 项问题）`,
        };
    }

    // SVN Mode B 补齐 patches[].svn_approval_source，确保后续基于 Base 合并与跨机重建可校验来源。
    if (runtime.vcs.type === 'svn' && newPatch && newPatchPaths.length > 0) {
        const stamped = await stampSvnApprovalSource(runtime.vcs, newPatch, newPatchPaths).catch(
            () => false,
        );
        if (stamped) {
            await runtime.store.write(localCandidate, { touchUpdatedAt: false });
        }
    }

    const relReview = `.ai-review/${id}/review.md`;
    const relPatch = newPatchRel;
    const reviewRead = await auditFiles(runtime.root, { op: 'read', paths: [relReview] }).catch(
        () => null,
    );
    const patchReadFinal = await auditFiles(runtime.root, { op: 'read', paths: [relPatch] }).catch(
        () => null,
    );
    if (!reviewRead?.bytes || !patchReadFinal?.bytes) {
        return {
            status: 'ABORTED',
            reason: 'INVALID_CANDIDATE',
            message: '无法安全读取修订产物文件',
        };
    }
    const reviewBlob = gitBlobHash(reviewRead.bytes);
    const patchBlob = gitBlobHash(patchReadFinal.bytes);
    const sharedReviewBackup = revertBusinessBeforeVerify
        ? ((await sharedSource?.readReviewText(
              sharedBefore.candidate.month,
              sharedBefore.candidate.slug,
          )) ?? (await runtime.vcs.readFileAt(targetBase, relReview).catch(() => null)))
        : null;
    log(`Mode B 校验通过，提交 ${relReview} 与 ${relPatch}`);

    const probePaths = [relReview, relPatch];
    await host.recoveryStore.beginWriteWindow(runtime.root, {
        kind: 'commit',
        reason: 'MODE_B_PROPOSAL_COMMIT',
        detail: `修订方案 ${selection.optionId}，追加补丁 ${newPatch!.patch}`,
        candidateId: id,
    });
    let commitOutcome;
    try {
        commitOutcome = await commitWithThreeBranchRecovery({
            vcs: runtime.vcs,
            probePaths,
            commitInput: {
                message: `review(${id}): 修订方案 ${selection.optionId}，追加补丁 ${newPatch!.patch} [skip ci]`,
                paths: probePaths,
                verifyEntries: [
                    { path: relReview, blobHash: reviewBlob },
                    { path: relPatch, blobHash: patchBlob },
                ],
            },
            // AC-RECOVERY-01：探针推进时同步核验 review.md 与新补丁文件两者的精确 blob 哈希。
            verifyOnProbeChange: async (probeAfter) => {
                const committedReview = await runtime.vcs
                    .readFileAt(probeAfter, relReview)
                    .catch(() => null);
                const committedPatch = await runtime.vcs
                    .readFileAt(probeAfter, relPatch)
                    .catch(() => null);
                return (
                    committedReview !== null &&
                    committedPatch !== null &&
                    gitBlobHash(committedReview) === reviewBlob &&
                    gitBlobHash(committedPatch) === patchBlob
                );
            },
            // I18：自动化 Mode B（/ai-fix、/rebase）证明未提交时还原 review.md 并清理未提交补丁；仅 /candidate/finalize 保留本地草稿。
            restoreOnProvenNotCommitted: async () => {
                if (!revertBusinessBeforeVerify) return;
                if (sharedReviewBackup === null) {
                    throw new Error(`无法读取提交前的共享 ${relReview} 备份以还原`);
                }
                await auditFiles(runtime.root, {
                    op: 'write',
                    paths: [relReview],
                    text: sharedReviewBackup,
                });
                await rm(newPatchAbs, { force: true });
            },
            ...(revertBusinessBeforeVerify
                ? {
                      verifyRestored: async () => {
                          if (sharedReviewBackup === null) {
                              return `缺少共享 ${relReview} 备份`;
                          }
                          const afterReview = await auditFiles(runtime.root, {
                              op: 'read',
                              paths: [relReview],
                          }).catch(() => null);
                          if (
                              !afterReview?.bytes ||
                              gitBlobHash(afterReview.bytes) !== gitBlobHash(sharedReviewBackup)
                          ) {
                              return `提交失败后 ${relReview} 未能还原至提交前共享内容`;
                          }
                          const afterPatch = await auditFiles(runtime.root, {
                              op: 'read',
                              paths: [relPatch],
                          }).catch(() => null);
                          if (afterPatch?.bytes) {
                              return `提交失败后未提交补丁 ${relPatch} 仍残留`;
                          }
                          return null;
                      },
                  }
                : {}),
            probeExpectation: {
                expectedReviewPath: relReview,
                expectedReviewBlob: reviewBlob,
                expectedExtraEntries: [{ path: relPatch, blobHash: patchBlob }],
            },
            recoveryStore: host.recoveryStore,
            recoveryContext: { repoRoot: runtime.root, kind: 'commit', candidateId: id },
        });
    } finally {
        await host.recoveryStore.finishWriteWindow(runtime.root).catch(() => undefined);
    }

    if (commitOutcome.status === 'committed') {
        return {
            status: 'COMMITTED',
            newRevision: meta.recordRevision,
            newPatchId: newPatch!.id,
            optionId: selection.optionId,
            commitRevision: commitOutcome.commitRevision,
            message: commitOutcome.recoveredFromProbe
                ? `提交命令异常但核实提案已更新至记录版本 ${String(meta.recordRevision)}（${commitOutcome.commitRevision.slice(0, 12)}）`
                : `提案已更新至记录版本 ${String(meta.recordRevision)}（补丁 ${newPatch!.patch}）`,
        };
    }

    if (commitOutcome.status === 'recovery_required') {
        return {
            status: 'RECOVERY_REQUIRED',
            reason: commitOutcome.reason,
            detail: commitOutcome.detail,
            message: '提交结果不明，现场保留待人工核查',
        };
    }

    return {
        status: 'ABORTED',
        reason: 'COMMIT_FAILED',
        detail: commitOutcome.errorOutput,
        message: `提交新提案失败：${commitOutcome.errorOutput}`,
    };
}

export async function runModeBJob(params: {
    host: ApiHost;
    runtime: Runtime;
    id: string;
    guard: ConcurrencyGuard;
    selection: IssueSelection;
    intent: 'revise' | 'rebase';
    actor: string;
}): Promise<JobRecord> {
    const { host, runtime, id, guard, selection, intent, actor } = params;
    return host.jobManager.start('ai_fix', async (ctx): Promise<AiFixOutcome> => {
        return host.withWriteLock(runtime.root, async (): Promise<AiFixOutcome> => {
            try {
                host.recoveryStore.assertNotBlocked(runtime.root);
                host.ensureNoAuditRunning(runtime.root);
            } catch (error) {
                return {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message: error instanceof Error ? error.message : String(error),
                };
            }
            const settings = host.currentSettings();
            const source = await sharedSourceFor(runtime);
            const currentBase = await runtime.vcs.getCurrentBase();
            if (!currentBase) {
                return {
                    status: 'ABORTED',
                    reason: 'SYNC_FAILED',
                    message: '无法读取当前 VCS 基线',
                };
            }

            let detail;
            try {
                detail = await runtime.store.get(id, currentBase, source, undefined, selection);
            } catch (error) {
                return {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message: error instanceof Error ? error.message : String(error),
                };
            }
            if (detail.local) {
                return {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message:
                        '问题存在未提交的本地改动（local），请先清理或提交后再发起 Mode B 修订',
                };
            }
            const candidate = detail.candidate;
            if (candidate.parseError) {
                return {
                    status: 'ABORTED',
                    reason: 'INVALID_CANDIDATE',
                    message: `问题记录损坏：${candidate.parseError}`,
                };
            }
            try {
                runtime.store.checkGuard(candidate.meta, guard);
            } catch (error) {
                return {
                    status: 'ABORTED',
                    reason: 'CONCURRENCY_MISMATCH',
                    message: error instanceof Error ? error.message : String(error),
                };
            }
            if (candidate.meta.owner !== actor) {
                return {
                    status: 'ABORTED',
                    reason: 'CONCURRENCY_MISMATCH',
                    message: '仅当前共享负责人可发起修订',
                };
            }
            if (!COMMENTABLE_STATUSES.has(candidate.meta.status)) {
                return {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message: `当前状态 ${candidate.meta.status} 不允许 Mode B 修订`,
                };
            }

            let selected: ReturnType<typeof requireExplicitSelection>;
            try {
                selected = requireExplicitSelection(candidate.meta, selection);
            } catch (error) {
                return {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message: error instanceof Error ? error.message : String(error),
                };
            }
            const { option, patch } = selected;
            if (intent === 'revise') {
                const unresolved = unresolvedCommentsForOption(candidate.meta.comments, option.id);
                if (unresolved.length === 0) {
                    return {
                        status: 'ABORTED',
                        reason: 'STATE_CONFLICT',
                        message: `方案 ${option.id} 及总体意见中没有未解决评论`,
                    };
                }
            } else {
                // SPEC §5.7：Rebase 校验有效业务基线是否变化
                if (patch.baseRevision === currentBase) {
                    return {
                        status: 'ABORTED',
                        reason: 'BASE_UNCHANGED',
                        message: '业务基线未发生变化，无需 Rebase',
                    };
                }
                const businessChanges = await runtime.vcs.businessChangesBetween(
                    patch.baseRevision,
                    currentBase,
                );
                if (businessChanges === null) {
                    return {
                        status: 'ABORTED',
                        reason: 'SYNC_FAILED',
                        message: '无法证明业务基线变化（浅克隆或历史不可读），已中止 Rebase',
                    };
                }
                if (businessChanges.length === 0) {
                    return {
                        status: 'ABORTED',
                        reason: 'BASE_UNCHANGED',
                        message: '仅 .ai-review/ 元数据变化，有效业务基线未变，无需 Rebase',
                    };
                }
            }

            const clean = await runtime.vcs.ensureCleanWorkspace();
            if (!clean.clean) {
                return {
                    status: 'ABORTED',
                    reason: 'DIRTY_WORKSPACE',
                    message: `工作区不干净：${clean.message}`,
                };
            }

            const systemPrompt = await loadProposalSystemPrompt();
            const userPrompt = buildModeBPrompt({
                candidate,
                option,
                patchEntry: patch,
                patchText: detail.patchText,
                targetBase: currentBase,
                vcsType: runtime.vcsType,
                intent,
                mode: 'headless',
            });
            const fullPrompt = wrapAgentPrompt(systemPrompt, userPrompt);

            if (settings.runner === 'manual') {
                return {
                    status: 'MANUAL_REQUIRED',
                    prompt: fullPrompt,
                    message:
                        '当前为手动模式，请复制提示词在外部执行完成后调用 /candidate/finalize 收尾',
                };
            }

            const runResult = await runAgent({
                kind: settings.runner === 'dsh' ? 'dsh' : 'external',
                settings,
                cwd: runtime.root,
                prompt: fullPrompt,
                log: ctx.log,
                timeoutMs: 30 * 60_000,
                label: intent === 'rebase' ? 'Mode B Rebase' : 'Mode B 提案修订',
                signal: ctx.signal,
                ...(host.deps.resolveCredential
                    ? { resolveCredential: host.deps.resolveCredential }
                    : {}),
            });

            if (runResult.processTreeStopped === false) {
                const detail =
                    'Mode B 执行器退出后未能确认后代进程树已完全停止，已保留现场待人工核验';
                await host.recoveryStore
                    .markRecoveryRequired(runtime.root, {
                        kind: 'commit',
                        reason: 'RESTORE_INCOMPLETE',
                        detail,
                        candidateId: id,
                    })
                    .catch(() => undefined);
                return {
                    status: 'RECOVERY_REQUIRED',
                    reason: 'RESTORE_INCOMPLETE',
                    detail,
                    message: detail,
                };
            }
            if (ctx.signal.aborted || runResult.aborted) {
                const recoveryOutcome = await revertAndVerifyModeBWorkspace({
                    host,
                    runtime,
                    candidateId: id,
                    contextLabel: 'Mode B 任务取消',
                });
                if (recoveryOutcome) return recoveryOutcome;
                return {
                    status: 'ABORTED',
                    reason: 'CANCELLED',
                    message: '任务已取消并已还原业务工作区',
                };
            }
            if (!runResult.ok) {
                const recoveryOutcome = await revertAndVerifyModeBWorkspace({
                    host,
                    runtime,
                    candidateId: id,
                    contextLabel: 'Mode B 执行失败',
                });
                if (recoveryOutcome) return recoveryOutcome;
                return {
                    status: 'ABORTED',
                    reason: intent === 'rebase' ? 'REBASE_CONFLICT' : 'RUNNER_FAILED',
                    detail: runResult.errorMessage ?? runResult.outputTail,
                    message: `Mode B 执行失败：${runResult.errorMessage ?? '执行器异常'}`,
                };
            }

            return verifyAndCommitModeBProposal({
                host,
                runtime,
                id,
                guard,
                selection,
                actor,
                beforePatchCount: candidate.meta.patches.length,
                targetBase: currentBase,
                revertBusinessBeforeVerify: true,
                log: ctx.log,
            });
        });
    });
}

export async function handleAiFix(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    const selection = requireSelectionFrom(body);

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await runtime.store.get(id, null, source, undefined, selection);
    if (detail.local)
        throw new ApiError(
            409,
            'conflict',
            '问题存在未提交的本地改动（local），请先清理或提交后再发起提案修订',
        );
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, '启动提案修订');
    if (!COMMENTABLE_STATUSES.has(detail.candidate.meta.status)) {
        throw new ApiError(
            409,
            'conflict',
            `当前状态 ${detail.candidate.meta.status} 不允许发起提案修订`,
        );
    }
    const { option } = requireExplicitSelection(detail.candidate.meta, selection);
    if (unresolvedCommentsForOption(detail.candidate.meta.comments, option.id).length === 0) {
        throw new ApiError(409, 'conflict', `方案 ${option.id} 及总体意见中没有未解决评论`);
    }

    const job = await host.startAiFixJob(runtime, id, guard, selection, 'revise');
    sendJson(res, 202, { jobId: job.id, job });
}

export async function handleRebase(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    const selection = requireSelectionFrom(body);

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await runtime.store.get(id, null, source, undefined, selection);
    if (detail.local)
        throw new ApiError(
            409,
            'conflict',
            '问题存在未提交的本地改动（local），请先清理或提交后再发起 Rebase',
        );
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, '启动 Rebase');
    if (!COMMENTABLE_STATUSES.has(detail.candidate.meta.status)) {
        throw new ApiError(
            409,
            'conflict',
            `当前状态 ${detail.candidate.meta.status} 不允许执行 Rebase`,
        );
    }
    requireExplicitSelection(detail.candidate.meta, selection);

    const job = await host.startAiFixJob(runtime, id, guard, selection, 'rebase');
    sendJson(res, 202, { jobId: job.id, job });
}

/** SPEC §5.6 / §6.3：POST /candidate/finalize — 仅用于已有问题的 Mode B 外部/会话提案修订收尾。 */
export async function handleCandidateFinalize(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    const selection = requireSelectionFrom(body);

    const runtime = await host.runtimeFor(url);
    // 允许在提案会话占用期间收尾当前修订，但存在活动审查租约或其他问题的提案占用时必须互斥阻塞
    const blockingAudit = host.auditLifecycle.blockingLeaseFor(runtime.root);
    if (blockingAudit) {
        throw new ApiError(
            409,
            'conflict',
            `仓库审查进行中（${blockingAudit.auditId}），禁止并发执行提案收尾`,
        );
    }
    const activeFix = host.fixSessionGuard.activeFor(runtime.root);
    if (activeFix && activeFix.candidateId !== id) {
        throw new ApiError(
            409,
            'conflict',
            `当前工作副本被问题 ${activeFix.candidateId} 的提案会话占用，禁止收尾其他问题 ${id}`,
        );
    }
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await runtime.store.get(id, null, source, undefined, selection);
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, '收尾提案修订');
    if (!COMMENTABLE_STATUSES.has(detail.candidate.meta.status)) {
        throw new ApiError(
            409,
            'conflict',
            `当前状态 ${detail.candidate.meta.status} 不允许收尾提案修订`,
        );
    }
    requireExplicitSelection(detail.candidate.meta, selection);

    const job = host.jobManager.start('ai_fix', async (ctx): Promise<AiFixOutcome> => {
        return host.withWriteLock(runtime.root, async (): Promise<AiFixOutcome> => {
            try {
                host.recoveryStore.assertNotBlocked(runtime.root);
            } catch (error) {
                return {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message: error instanceof Error ? error.message : String(error),
                };
            }
            const blockingAuditNow = host.auditLifecycle.blockingLeaseFor(runtime.root);
            if (blockingAuditNow) {
                return {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message: `仓库审查进行中（${blockingAuditNow.auditId}），禁止并发执行提案收尾`,
                };
            }
            const currentFix = host.fixSessionGuard.activeFor(runtime.root);
            if (currentFix && currentFix.candidateId !== id) {
                return {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message: `当前工作副本被问题 ${currentFix.candidateId} 的提案会话占用，禁止收尾 ${id}`,
                };
            }
            if (currentFix?.sessionId && host.deps.stopAuditSession) {
                const stopped = await host.deps
                    .stopAuditSession(currentFix.sessionId, ctx.signal, Promise.resolve(true))
                    .catch(() => false);
                if (!stopped) {
                    const detail = `无法确认提案会话 ${currentFix.sessionId} 已完全停止`;
                    // AC-RECOVERY-01：会话停止不明进入 RECOVERY_REQUIRED 前必须持久化恢复阻塞标记。
                    await host.recoveryStore
                        .markRecoveryRequired(runtime.root, {
                            kind: 'commit',
                            reason: 'SYNC_STATE_UNKNOWN',
                            detail,
                            candidateId: id,
                        })
                        .catch(() => undefined);
                    return {
                        status: 'RECOVERY_REQUIRED',
                        reason: 'SYNC_STATE_UNKNOWN',
                        detail,
                        message: '提案会话未能确认停止，暂不收尾提交',
                    };
                }
            }
            const currentBase = (await runtime.vcs.getCurrentBase()) ?? '';
            const outcome = await verifyAndCommitModeBProposal({
                host,
                runtime,
                id,
                guard,
                selection,
                actor,
                beforePatchCount: detail.candidate.meta.patches.length,
                targetBase: currentBase,
                revertBusinessBeforeVerify: false,
                log: ctx.log,
            });
            if (outcome.status === 'COMMITTED') {
                await host.fixSessionGuard.releaseVerified(runtime.root, runtime);
            }
            return outcome;
        });
    });

    sendJson(res, 202, { jobId: job.id, job });
}
