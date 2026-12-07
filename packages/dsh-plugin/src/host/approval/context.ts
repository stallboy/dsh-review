/**
 * 审批单次尝试不可变上下文与公共核验原语（AC-APPROVE-01 / AC-REPAIR-ASSIST / I19）：
 * - 统一承载 preHead/preBranch/preSvnUrl/preAiReviewDigest 等快照字段，消除 15+ 平铺参数透传；
 * - 统一 SVN 偷跑提交检测（detectSvnSneakyCommit），消除 transaction.ts 与 mode-c.ts 的口径分叉。
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CommitMessageDetail } from '../domain/commit-message.js';
import type {
    ApprovalOutcome,
    ApprovalRecoveryReason,
    ApprovalStage,
    ApprovalStageEntry,
    AppSettings,
    ConcurrencyGuard,
    PatchEntry,
    RepairOption,
    ReviewCandidate,
    WaivedDecision,
} from '../domain/types.js';
import type { runGateChecks } from '../domain/validator.js';
import type { RunAgentResult } from '../runtime/runner.js';
import type { ReviewStore } from '../store/index.js';
import type { RepoRecoveryStore } from '../store/recovery-store.js';
import type { SharedCandidateSource } from '../store/shared-facts.js';
import type { VcsAdapter } from '../vcs/index.js';

export interface AutoFixApprovalContext {
    auditId: string;
    confidence: number;
    minConfidence: number;
    reason: string;
    vcsCommitMessage: string;
}

export interface ApproveInput {
    id: string;
    guard: ConcurrencyGuard;
    optionId: string;
    patchId: number;
    confirmedDecisions: string[];
    waivedDecisions: WaivedDecision[];
    acknowledgeUnresolvedComments?: boolean;
    commitMessage?: string;
    commitDetail?: CommitMessageDetail;
    actor: string;
    /** 仅阶段二后置自动修复传入：禁 syncBeforeApprove、禁 Mode C、写 resolution=auto_fixed 与 approval.mode=auto。 */
    autoFixContext?: AutoFixApprovalContext;
}

export interface ApprovalDeps {
    store: ReviewStore;
    vcs: VcsAdapter;
    settings: AppSettings;
    jobId: string;
    log: (line: string) => void;
    debugLog?: (line: string) => void;
    onStage?: (stage: ApprovalStage, status: ApprovalStageEntry['status'], detail?: string) => void;
    sharedSource: () => Promise<SharedCandidateSource | undefined>;
    signal?: AbortSignal;
    resolveCredential?: (reference: string) => Promise<string | undefined>;
    runGates?: typeof runGateChecks;
    /** 测试可注入受控 Mode C 执行器，验证冲突解决与硬护栏分支。 */
    runModeC?: (input: {
        prompt: string;
        cwd: string;
        signal?: AbortSignal;
    }) => Promise<RunAgentResult>;
    isManaged?: boolean;
    recoveryStore?: RepoRecoveryStore;
}

export interface ValidatedSnapshot {
    source: SharedCandidateSource | undefined;
    candidate: ReviewCandidate;
    option: RepairOption;
    patchEntry: PatchEntry;
    rawBytes: Buffer;
    patchText: string;
    approvedPatchPaths: string[];
    commitMessage: string;
}

export type EmitStageFn = (
    stage: ApprovalStage,
    status: ApprovalStageEntry['status'],
    detail?: string,
) => void;

export interface ApprovalAttemptContext {
    readonly deps: ApprovalDeps;
    readonly input: ApproveInput;
    readonly snapshot: ValidatedSnapshot;
    readonly currentBase: string;
    readonly preHead: string;
    readonly preBranch: string | null;
    readonly preSvnUrl: string | null;
    readonly preSvnRemoteProbe: string | null;
    readonly preSvnReviewRemoteProbe: string | null;
    readonly preSvnMaxWcRev: number | null;
    readonly preAiReviewDigest: string;
}

export function makeAbortOutcome(
    jobId: string,
    reason: Extract<ApprovalOutcome, { status: 'ABORTED' }>['reason'],
    message: string,
    extra?: { detail?: string; duplicateOf?: string },
): ApprovalOutcome {
    return {
        status: 'ABORTED',
        jobId,
        reason,
        ...(extra?.duplicateOf ? { duplicateOf: extra.duplicateOf } : {}),
        ...(extra?.detail ? { detail: extra.detail } : {}),
        message,
    };
}

export function makeRecoveryOutcome(
    jobId: string,
    reason: ApprovalRecoveryReason,
    detail: string,
    message?: string,
): ApprovalOutcome {
    return {
        status: 'RECOVERY_REQUIRED',
        jobId,
        reason,
        detail,
        message: message ?? `批准进入恢复态：${detail}`,
    };
}

/**
 * 统一检测 SVN 在 Mode C 或门禁执行期间是否发生违例远端偷跑提交（含 WC-NG 删除提交）：
 * - 核验 SVN 工作副本最大 revision 是否发生推进；
 * - 核验远端修订探针是否前进并检测目标路径/删除路径偷跑提交。
 */
export async function detectSvnSneakyCommit(params: {
    vcs: VcsAdapter;
    phaseLabel: string;
    preSvnMaxWcRev: number | null;
    preSvnRemoteProbe: string | null;
    approvedPatchPaths: readonly string[];
    checkApprovedPaths: boolean;
    excludeLocalDirtyDeletions: boolean;
}): Promise<{ ok: true } | { ok: false; detail: string }> {
    const {
        vcs,
        phaseLabel,
        preSvnMaxWcRev,
        preSvnRemoteProbe,
        approvedPatchPaths,
        checkApprovedPaths,
        excludeLocalDirtyDeletions,
    } = params;
    if (vcs.type !== 'svn') return { ok: true };

    if (vcs.getSvnMaxWorkingRevision) {
        const postSvnMaxWcRev = (await vcs.getSvnMaxWorkingRevision().catch(() => null)) ?? null;
        if (preSvnMaxWcRev === null || postSvnMaxWcRev === null) {
            return {
                ok: false,
                detail: `${phaseLabel}结束后无法核验 SVN 工作副本完整修订状态，严禁盲目继续或还原，已保留现场`,
            };
        }
        if (postSvnMaxWcRev !== preSvnMaxWcRev) {
            return {
                ok: false,
                detail: `${phaseLabel}期间 SVN 工作副本最大 revision 发生变化（r${String(preSvnMaxWcRev)} -> r${String(postSvnMaxWcRev)}），检测到违例提交或外部更新，已保留现场`,
            };
        }
    }

    if (preSvnRemoteProbe !== null && vcs.getRemoteCommitProbe) {
        const postRemote = (await vcs.getRemoteCommitProbe('.').catch(() => null)) ?? null;
        if (postRemote === null) {
            return {
                ok: false,
                detail: `${phaseLabel}结束后无法读取 SVN 远端版本探针，无法证明未发生偷跑提交，已保留现场`,
            };
        }
        if (Number(postRemote) > Number(preSvnRemoteProbe)) {
            const remoteChanges =
                (await vcs
                    .listSvnRemoteChangesBetween?.(preSvnRemoteProbe, postRemote)
                    .catch(() => null)) ?? null;
            const localDirtySet = excludeLocalDirtyDeletions
                ? new Set((await vcs.ensureCleanWorkspace().catch(() => null))?.dirtyPaths ?? [])
                : null;
            const sneaky =
                remoteChanges === null ||
                (checkApprovedPaths &&
                    remoteChanges.some((item) => approvedPatchPaths.includes(item.path))) ||
                remoteChanges.some(
                    (item) =>
                        item.action === 'D' &&
                        !existsSync(path.join(vcs.root, item.path)) &&
                        !localDirtySet?.has(item.path),
                );
            if (sneaky) {
                return {
                    ok: false,
                    detail: `${phaseLabel}期间 SVN 远端从 r${preSvnRemoteProbe} 推进至 r${postRemote} 且检测到目标/删除路径偷跑提交，已保留现场`,
                };
            }
        }
    }

    return { ok: true };
}
