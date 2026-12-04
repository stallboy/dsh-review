/**
 * 批准落地与失败记账提交（AC-APPROVE-01 / I16）：
 * - 全部提交统一经 commitWithThreeBranchRecovery 执行三分支恢复与持久化恢复守卫登记；
 * - 修复锁定 Git 目标分支失败时吞掉回滚异常并跳过 verifyWorkspaceCleanState 的安全漏洞。
 */

import { readFile } from 'node:fs/promises';
import { summarizeGateFailureOutput } from '@dsh-review/protocol';
import { commitWithThreeBranchRecovery } from '../domain/commit-recovery.js';
import { nextUpdatedAt } from '../domain/issue-review.js';
import type {
    ApprovalInfo,
    ApprovalOutcome,
    GateCheckResult,
    RepairApplyMode,
    RepairAttempt,
} from '../domain/types.js';
import { auditFiles } from '../store/audit-files.js';
import { gitBlobHash, type ExpectedCommitEntry } from '../vcs/index.js';
import { makeRecoveryOutcome, type ApprovalAttemptContext } from './context.js';
import {
    assembleFinalCommitMessage,
    verifyWorkspaceCleanState,
    type ValidatedSnapshot,
} from './preconditions.js';

async function readSharedReviewBackup(snapshot: ValidatedSnapshot): Promise<string> {
    const fromShared = await snapshot.source?.readReviewText(
        snapshot.candidate.month,
        snapshot.candidate.slug,
    );
    if (fromShared !== null && fromShared !== undefined) return fromShared;
    return readFile(snapshot.candidate.reviewPath, 'utf8');
}

export async function landRepairFailureCommit(params: {
    ctx: ApprovalAttemptContext;
    applyMode: RepairApplyMode;
    applySummary: string;
    gateResults: GateCheckResult[];
}): Promise<ApprovalOutcome> {
    const { ctx, applyMode, applySummary, gateResults } = params;
    const { deps, input, snapshot, currentBase, preHead } = ctx;
    const { store, vcs, jobId } = deps;
    const { candidate, option, patchEntry } = snapshot;

    const failedSummary = gateResults
        .map((r) => {
            const base = `${r.command} -> exit ${String(r.exitCode)} (${String(r.durationMs)}ms)${r.passed ? ' PASS' : ' FAIL'}`;
            if (r.passed) return base;
            const brief = summarizeGateFailureOutput(r.outputTail);
            return brief ? `${base}（${brief}）` : base;
        })
        .join('；');
    const autoFix = input.autoFixContext;
    const failedAttempt: RepairAttempt = {
        id: candidate.meta.repairAttempts.length + 1,
        trigger: autoFix ? 'auto_fix' : 'approval',
        optionId: option.id,
        patchId: patchEntry.id,
        baseRevision: currentBase,
        actor: input.actor,
        at: nextUpdatedAt(candidate.meta.updatedAt),
        applyMode,
        result: 'verification_failed',
        restored: true,
        evidence: `${applySummary}；门禁失败：${failedSummary}；已完整还原业务工作区至 ${preHead}`,
    };

    const reviewBackup = await readSharedReviewBackup(snapshot);
    const updatedCandidate = await store.recordRepairFailure(
        candidate,
        failedAttempt,
        new Date(failedAttempt.at),
        autoFix
            ? [
                  `自动修复门禁失败（审查 \`${autoFix.auditId}\`，方案 \`${option.id}\` / 补丁 \`#${String(patchEntry.id)}\`）：已完整还原业务改动并永久封禁该补丁，转回人工审核。`,
                  `门禁摘要：${failedSummary}`,
              ]
            : undefined,
    );
    const relReviewPath = `.ai-review/${candidate.id}/review.md`;
    const expectedReviewBlob = gitBlobHash(await readFile(updatedCandidate.reviewPath));

    const committed = await commitWithThreeBranchRecovery({
        vcs,
        probePaths: [relReviewPath],
        commitInput: {
            message: autoFix
                ? `review(${candidate.id}): 自动修复门禁验证失败已还原，封禁补丁 #${String(patchEntry.id)} [skip ci]`
                : `review(${candidate.id}): 门禁验证失败已还原，封禁补丁 #${String(patchEntry.id)} [skip ci]`,
            paths: [relReviewPath],
            verifyEntries: [{ path: relReviewPath, blobHash: expectedReviewBlob }],
        },
        verifyOnProbeChange: async (rev) => {
            const text = await vcs.readFileAt(rev, relReviewPath).catch(() => null);
            return text !== null && gitBlobHash(text) === expectedReviewBlob;
        },
        restoreOnProvenNotCommitted: async () => {
            await auditFiles(vcs.root, { op: 'write', paths: [relReviewPath], text: reviewBackup });
        },
        probeExpectation: {
            expectedReviewPath: relReviewPath,
            expectedReviewBlob,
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
            status: 'REPAIR_FAILED',
            jobId,
            reason: 'GATE_CHECK_FAILED',
            commitRevision: committed.commitRevision,
            gateResults,
            message: `门禁验证失败，已还原业务改动并永久封禁补丁 #${String(patchEntry.id)}（问题保持 open）`,
        };
    }
    if (committed.status === 'recovery_required') {
        return makeRecoveryOutcome(
            jobId,
            committed.reason,
            `已还原业务但提交门禁失败记录进入恢复态：${committed.detail}`,
            `已还原业务但提交门禁失败记录失败，请人工确认：${committed.detail}`,
        );
    }
    return makeRecoveryOutcome(
        jobId,
        'COMMIT_OUTCOME_UNKNOWN',
        `已还原业务但提交门禁失败记录失败（已恢复 review.md）：${committed.errorOutput}`,
        `已还原业务但未能写入门禁失败记录：${committed.errorOutput}`,
    );
}

export async function landApprovalCommit(params: {
    ctx: ApprovalAttemptContext;
    applyMode: RepairApplyMode;
    applySummary: string;
    gateResults: GateCheckResult[];
    businessPathsToVerify: string[];
    preGateBusiness: { entries: ExpectedCommitEntry[]; missing: string[] };
    patchRestore?: () => Promise<void>;
    attemptNumber: number;
    maxRetries: number;
}): Promise<{ retry: true } | { retry: false; outcome: ApprovalOutcome }> {
    const {
        ctx,
        applyMode,
        applySummary,
        gateResults,
        businessPathsToVerify,
        preGateBusiness,
        patchRestore,
        attemptNumber,
        maxRetries,
    } = params;
    const { deps, input, snapshot, currentBase, preHead, preBranch, preSvnUrl, preAiReviewDigest } =
        ctx;
    const { store, vcs, jobId, log } = deps;
    const { candidate, option, patchEntry, patchText } = snapshot;

    const autoFix = input.autoFixContext;
    const approvedAt = nextUpdatedAt(candidate.meta.updatedAt);
    const successAttempt: RepairAttempt = {
        id: candidate.meta.repairAttempts.length + 1,
        trigger: autoFix ? 'auto_fix' : 'approval',
        optionId: option.id,
        patchId: patchEntry.id,
        baseRevision: currentBase,
        actor: input.actor,
        at: approvedAt,
        applyMode,
        result: 'applied',
        restored: false,
        evidence: `${applySummary}；全部 ${String(gateResults.length)} 项门禁通过`,
    };
    const approvalInfo: ApprovalInfo = {
        mode: autoFix ? 'auto' : 'human',
        approvedBy: input.actor,
        approvedAt,
        recordRevision: candidate.meta.recordRevision,
        optionId: option.id,
        patchId: patchEntry.id,
        patchSha256: patchEntry.sha256,
        repairAttemptId: successAttempt.id,
        baseRevision: currentBase,
        gateChecks: [...option.gateChecks],
        gateResults: gateResults.map((r) => ({
            command: r.command,
            exitCode: r.exitCode ?? 0,
            durationMs: r.durationMs,
        })),
        confirmedDecisions: autoFix ? [] : [...input.confirmedDecisions],
        waivedDecisions: autoFix
            ? []
            : input.waivedDecisions.map((w) => ({ id: w.id, reason: w.reason.trim() })),
        ...(autoFix
            ? {
                  auditId: autoFix.auditId,
                  confidence: autoFix.confidence,
                  minConfidence: autoFix.minConfidence,
                  autoFixReason: autoFix.reason,
              }
            : {}),
    };

    const relReviewPath = `.ai-review/${candidate.id}/review.md`;
    const reviewBackup = await readSharedReviewBackup(snapshot);
    const updatedCandidate = await store.applyApproval(candidate, {
        approval: approvalInfo,
        attempt: successAttempt,
        commitMessage: snapshot.commitMessage,
        resolution: autoFix ? 'auto_fixed' : 'approved',
        ...(autoFix
            ? {
                  historyLines: [
                      `AI 自动修复落地（审查 \`${autoFix.auditId}\`，授权操作者 \`${input.actor}\`，方案 \`${option.id}\` / 补丁 \`#${String(patchEntry.id)}\`，置信度 ${String(autoFix.confidence)} >= ${String(autoFix.minConfidence)}）：${autoFix.reason}`,
                      `实际门禁：${gateResults.map((r) => `\`${r.command}\`（exit 0，${String(r.durationMs)}ms）`).join('；')}`,
                  ],
              }
            : {}),
        now: new Date(approvedAt),
    });

    const vcsCommitMessage = autoFix
        ? autoFix.vcsCommitMessage
        : await assembleFinalCommitMessage({
              candidate,
              optionId: option.id,
              patchId: patchEntry.id,
              patchText,
              commitMessage: snapshot.commitMessage,
              commitDetail: input.commitDetail,
              vcs,
          });

    const updatedReviewBytes = await readFile(updatedCandidate.reviewPath);
    const expectedReviewBlob = gitBlobHash(updatedReviewBytes);

    if (vcs.type === 'git' && preBranch !== null) {
        const branchBeforeCommit = (await vcs.getCurrentBranch?.()) ?? null;
        if (branchBeforeCommit !== preBranch) {
            await auditFiles(vcs.root, {
                op: 'write',
                paths: [relReviewPath],
                text: reviewBackup,
            }).catch(() => undefined);
            const detail = `提交前当前分支发生切换（${preBranch} -> ${branchBeforeCommit ?? 'detached'}），已停止提交并保留现场`;
            return {
                retry: false,
                outcome: makeRecoveryOutcome(jobId, 'SYNC_STATE_UNKNOWN', detail),
            };
        }
        await vcs.clearMergeState?.();
    }

    let gitTarget: { ref: string; base: string } | undefined;
    if (vcs.type === 'git' && vcs.getApprovalTarget) {
        const resolvedTarget = await vcs.getApprovalTarget();
        if (!resolvedTarget) {
            try {
                await auditFiles(vcs.root, {
                    op: 'write',
                    paths: [relReviewPath],
                    text: reviewBackup,
                });
                if (patchRestore) {
                    await patchRestore();
                } else {
                    await vcs.revertBusinessWorkspace();
                }
            } catch (error) {
                return {
                    retry: false,
                    outcome: makeRecoveryOutcome(
                        jobId,
                        'RESTORE_INCOMPLETE',
                        `锁定 Git 目标分支失败且还原工作区异常：${error instanceof Error ? error.message : String(error)}`,
                    ),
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
                return {
                    retry: false,
                    outcome: makeRecoveryOutcome(
                        jobId,
                        'RESTORE_INCOMPLETE',
                        `锁定 Git 目标分支失败且未能确认工作区完整还原：${cleanCheck.detail}`,
                    ),
                };
            }
            return {
                retry: false,
                outcome: {
                    status: 'ABORTED',
                    jobId,
                    reason: 'SYNC_FAILED',
                    message:
                        '落地提交前无法锁定 Git 目标分支引用（可能处于 detached HEAD 或存在进行中操作），已还原工作区并拒绝提交',
                },
            };
        }
        gitTarget = resolvedTarget;
    }

    const probePaths = [relReviewPath, ...businessPathsToVerify];
    const committed = await commitWithThreeBranchRecovery({
        vcs,
        probePaths,
        executeCommit: async () => {
            const verifyEntries: ExpectedCommitEntry[] = [
                ...preGateBusiness.entries,
                { path: relReviewPath, blobHash: expectedReviewBlob },
            ];
            return vcs.atomicCommit({
                message: vcsCommitMessage,
                paths: [...businessPathsToVerify, relReviewPath],
                ...(preGateBusiness.missing.length > 0
                    ? { deletePaths: preGateBusiness.missing }
                    : {}),
                verifyEntries,
                verifyDeletions: preGateBusiness.missing,
                ...(gitTarget ? { gitTarget } : {}),
            });
        },
        verifyOnProbeChange: async (rev) => {
            const blobAt = async (rel: string): Promise<string | null> => {
                if (vcs.getBlobHashAt) return vcs.getBlobHashAt(rev, rel).catch(() => null);
                const text = await vcs.readFileAt(rev, rel).catch(() => null);
                return text !== null ? gitBlobHash(text) : null;
            };
            if ((await blobAt(relReviewPath)) !== expectedReviewBlob) return false;
            for (const entry of preGateBusiness.entries) {
                if ((await blobAt(entry.path)) !== entry.blobHash) return false;
            }
            for (const deleted of preGateBusiness.missing) {
                if ((await blobAt(deleted)) !== null) return false;
            }
            return true;
        },
        restoreOnProvenNotCommitted: async () => {
            await auditFiles(vcs.root, { op: 'write', paths: [relReviewPath], text: reviewBackup });
            if (patchRestore) {
                await patchRestore();
            } else {
                await vcs.revertBusinessWorkspace();
            }
        },
        verifyRestored: async () => {
            const check = await verifyWorkspaceCleanState({
                vcs,
                preHead,
                preBranch,
                preSvnUrl,
                preAiReviewDigest,
            });
            return check.ok ? null : check.detail;
        },
        probeExpectation: {
            expectedReviewPath: relReviewPath,
            expectedReviewBlob,
            expectedBusinessEntries: preGateBusiness.entries.map((entry) => ({
                path: entry.path,
                blobHash: entry.blobHash,
                ...(entry.mode ? { mode: entry.mode } : {}),
            })),
            expectedDeletions: [...preGateBusiness.missing],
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
        log(`步骤 11：批准原子提交成功（${committed.commitRevision.slice(0, 12)}）`);
        return {
            retry: false,
            outcome: {
                status: 'COMMITTED',
                jobId,
                commitRevision: committed.commitRevision,
                gateResults,
                message: committed.recoveredFromProbe
                    ? `提交命令异常但已核实落地（${committed.commitRevision.slice(0, 12)}）`
                    : `批准并提交成功：${committed.commitRevision.slice(0, 12)}`,
            },
        };
    }

    if (committed.status === 'recovery_required') {
        return {
            retry: false,
            outcome: makeRecoveryOutcome(jobId, committed.reason, committed.detail),
        };
    }

    if (committed.outOfDate) {
        if (attemptNumber < maxRetries) {
            log(`提交撞车（${committed.errorOutput}），已还原，准备重试`);
            return { retry: true };
        }
        return {
            retry: false,
            outcome: {
                status: 'ABORTED',
                jobId,
                reason: 'MAX_RETRIES_EXCEEDED',
                message: `提交连续撞车耗尽重试上限：${committed.errorOutput}`,
            },
        };
    }

    return {
        retry: false,
        outcome: {
            status: 'ABORTED',
            jobId,
            reason: 'COMMIT_FAILED',
            message: `原子提交失败并已完整还原：${committed.errorOutput}`,
        },
    };
}
