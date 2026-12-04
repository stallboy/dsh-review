/**
 * 统一三分支提交恢复原语（SPEC §8.3）：
 * 所有共享提交路径统一经过本模块：提交异常或核验失败先经本地与远端探针确认，绝不盲目回滚已落地提交；
 * 结果不明或还原不完整时落盘持久化 RECOVERY_REQUIRED 阻塞后续写入。
 */

import type {
    RecoveryCommitProbe,
    RecoveryKind,
    RepoRecoveryStore,
} from '../store/recovery-store.js';
import type { CommitInput, CommitResult, VcsAdapter } from '../vcs/types.js';

export type ThreeBranchCommitOutcome =
    | { status: 'committed'; commitRevision: string; recoveredFromProbe?: boolean }
    | { status: 'failed_restored'; outOfDate: boolean; targetChanged: boolean; errorOutput: string }
    | {
          status: 'recovery_required';
          reason: 'COMMIT_OUTCOME_UNKNOWN' | 'RESTORE_INCOMPLETE';
          detail: string;
      };

export interface CommitProbeExpectation {
    expectedReviewPath?: string;
    expectedReviewBlob?: string;
    expectedBusinessEntries?: Array<{ path: string; blobHash: string; mode?: string }>;
    expectedExtraEntries?: Array<{ path: string; blobHash: string; mode?: string }>;
    expectedDeletions?: string[];
}

export interface ThreeBranchCommitParams {
    vcs: VcsAdapter;
    probePaths: string[];
    /** 默认执行 vcs.atomicCommit(commitInput)；自定义场景可传入提交执行器。 */
    commitInput?: CommitInput;
    executeCommit?: () => Promise<CommitResult>;
    /** 探针变化时核验目标提交是否与本次预期写入完全一致。 */
    verifyOnProbeChange: (probeRevision: string) => Promise<boolean>;
    /** 仅在探针证明提交确实未落地时调用，用于恢复备份与业务改动。 */
    restoreOnProvenNotCommitted: () => Promise<void>;
    /** 可选：还原完成后校验工作区/文件恢复是否完整，返回非空错误说明时升级为 RESTORE_INCOMPLETE。 */
    verifyRestored?: () => Promise<string | null>;
    /** 可选：预期提交的 review.md 与业务内容摘要（不含源码全文），在提交前随探针初值落盘。 */
    probeExpectation?: CommitProbeExpectation;
    recoveryStore?: RepoRecoveryStore;
    recoveryContext?: {
        repoRoot: string;
        kind: RecoveryKind;
        jobId?: string;
        candidateId?: string;
    };
}

async function readRemoteProbe(
    vcs: VcsAdapter,
    probePaths: readonly string[],
): Promise<{ head: string | null; file: string | null } | null> {
    if (!vcs.getRemoteCommitProbe) return null;
    const primary = probePaths[0] ?? '.';
    const [head, file] = await Promise.all([
        vcs.getRemoteCommitProbe('.').catch(() => null),
        primary === '.'
            ? Promise.resolve<string | null>(null)
            : vcs.getRemoteCommitProbe(primary).catch(() => null),
    ]);
    return { head, file };
}

export async function commitWithThreeBranchRecovery(
    params: ThreeBranchCommitParams,
): Promise<ThreeBranchCommitOutcome> {
    const {
        vcs,
        probePaths,
        commitInput,
        executeCommit,
        verifyOnProbeChange,
        restoreOnProvenNotCommitted,
        verifyRestored,
        probeExpectation,
        recoveryStore,
        recoveryContext,
    } = params;

    let recordedProbe: RecoveryCommitProbe | undefined;

    const markRecovery = async (
        reason: 'COMMIT_OUTCOME_UNKNOWN' | 'RESTORE_INCOMPLETE',
        detail: string,
    ): Promise<ThreeBranchCommitOutcome> => {
        if (recoveryStore && recoveryContext) {
            await recoveryStore.markRecoveryRequired(recoveryContext.repoRoot, {
                kind: recoveryContext.kind,
                reason,
                detail,
                ...(recoveryContext.jobId ? { jobId: recoveryContext.jobId } : {}),
                ...(recoveryContext.candidateId
                    ? { candidateId: recoveryContext.candidateId }
                    : {}),
                ...(recordedProbe ? { commitProbe: recordedProbe } : {}),
            });
        }
        return { status: 'recovery_required', reason, detail };
    };

    const [probeBefore, remoteBefore] = await Promise.all([
        vcs.getCommitProbe(probePaths).catch(() => null),
        readRemoteProbe(vcs, probePaths),
    ]);
    recordedProbe = {
        probePaths: [...probePaths],
        probeBefore,
        ...(remoteBefore !== null ? { remoteBefore } : {}),
        ...(probeExpectation?.expectedReviewPath
            ? { expectedReviewPath: probeExpectation.expectedReviewPath }
            : {}),
        ...(probeExpectation?.expectedReviewBlob
            ? { expectedReviewBlob: probeExpectation.expectedReviewBlob }
            : {}),
        ...(probeExpectation?.expectedBusinessEntries
            ? { expectedBusinessEntries: probeExpectation.expectedBusinessEntries }
            : {}),
        ...(probeExpectation?.expectedExtraEntries
            ? { expectedExtraEntries: probeExpectation.expectedExtraEntries }
            : {}),
        ...(probeExpectation?.expectedDeletions
            ? { expectedDeletions: probeExpectation.expectedDeletions }
            : {}),
        recordedAt: new Date().toISOString(),
    };
    if (recoveryStore && recoveryContext) {
        await recoveryStore.updateWriteWindowProbe(recoveryContext.repoRoot, recordedProbe);
    }
    let commit: CommitResult;
    let commitThrew = false;
    try {
        if (executeCommit) {
            commit = await executeCommit();
        } else if (commitInput) {
            commit = await vcs.atomicCommit(commitInput);
        } else {
            throw new Error('commitWithThreeBranchRecovery 缺少 commitInput 或 executeCommit');
        }
    } catch (error) {
        commitThrew = true;
        commit = {
            success: false,
            commitRevision: null,
            outOfDate: false,
            errorOutput: error instanceof Error ? error.message : String(error),
        };
    }

    if (commit.success && commit.commitRevision) {
        return { status: 'committed', commitRevision: commit.commitRevision };
    }

    if (commit.verificationFailed) {
        return markRecovery(
            'COMMIT_OUTCOME_UNKNOWN',
            `提交后核验失败，现场保留待人工核对：${commit.errorOutput}`,
        );
    }

    if (commit.targetChanged) {
        // 目标分支或基线引用在提交临界区发生变化：不得切回原分支或静默重试，立即保留现场进入恢复态。
        return markRecovery(
            'COMMIT_OUTCOME_UNKNOWN',
            `提交目标引用或分支发生变化，已停止提交并保留现场：${commit.errorOutput}`,
        );
    }

    const [probeAfter, remoteAfter] = await Promise.all([
        vcs.getCommitProbe(probePaths).catch(() => null),
        readRemoteProbe(vcs, probePaths),
    ]);

    if (probeBefore !== null && probeAfter !== null && probeAfter !== probeBefore) {
        const verified = await verifyOnProbeChange(probeAfter).catch(() => false);
        if (verified) {
            return { status: 'committed', commitRevision: probeAfter, recoveredFromProbe: true };
        }
        return markRecovery(
            'COMMIT_OUTCOME_UNKNOWN',
            `提交探针已由 ${probeBefore} 变为 ${probeAfter}，但内容无法核对一致，现场保留：${commit.errorOutput}`,
        );
    }

    // SVN 远端提交探针（AC-RECOVERY-01）：提交超时/断连后本地 WC 可能未推进但远端已落盘，必须核验远端探针。
    if (vcs.getRemoteCommitProbe) {
        const fileRevChanged =
            remoteAfter?.file !== null &&
            remoteAfter?.file !== undefined &&
            remoteAfter.file !== remoteBefore?.file;
        const headRevChanged =
            remoteBefore?.head !== null &&
            remoteBefore?.head !== undefined &&
            remoteAfter?.head !== null &&
            remoteAfter?.head !== undefined &&
            remoteAfter.head !== remoteBefore.head;

        const targetFileExistedAndUnchanged =
            remoteBefore?.file !== null &&
            remoteBefore?.file !== undefined &&
            remoteAfter?.file === remoteBefore.file &&
            commit.outOfDate;

        if (fileRevChanged || (headRevChanged && !targetFileExistedAndUnchanged)) {
            const candidateRev = (fileRevChanged ? remoteAfter?.file : remoteAfter?.head) ?? '';
            const verified = candidateRev
                ? await verifyOnProbeChange(candidateRev).catch(() => false)
                : false;
            if (verified) {
                return {
                    status: 'committed',
                    commitRevision: candidateRev,
                    recoveredFromProbe: true,
                };
            }
            return markRecovery(
                'COMMIT_OUTCOME_UNKNOWN',
                `SVN 远端探针已推进至 r${candidateRev}，但内容无法核对一致，现场保留：${commit.errorOutput}`,
            );
        }

        const remoteUnreadable = remoteBefore?.head === null || remoteAfter?.head === null;
        if (remoteUnreadable) {
            return markRecovery(
                'COMMIT_OUTCOME_UNKNOWN',
                `无法读取 SVN 远端提交探针，无法证明提交未落地，现场保留：${commit.errorOutput}`,
            );
        }
    }

    if (commitThrew || probeBefore === null || probeAfter === null) {
        return markRecovery(
            'COMMIT_OUTCOME_UNKNOWN',
            `提交命令异常中断或探针不可读，无法确认提交是否落地，现场保留：${commit.errorOutput}`,
        );
    }

    // 分支 3：本地与远端探针均证明未提交 -> 先撤暂存再恢复备份并核验
    try {
        await commit.restorePreparation?.();
        await restoreOnProvenNotCommitted();
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return markRecovery('RESTORE_INCOMPLETE', `提交失败后还原工作区或备份异常：${detail}`);
    }

    if (verifyRestored) {
        const restoreError = await verifyRestored().catch((error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
        if (restoreError) {
            return markRecovery('RESTORE_INCOMPLETE', restoreError);
        }
    }

    return {
        status: 'failed_restored',
        outOfDate: commit.outOfDate,
        targetChanged: Boolean(commit.targetChanged),
        errorOutput: commit.errorOutput,
    };
}
