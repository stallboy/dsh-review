/**
 * 仓库级持久化恢复守卫（AC-RECOVERY-01）：
 * - 在业务写入与提交窗口落盘登记；崩溃重启后自动升级为持久 `recovery_required`；
 * - 抽出单一 `verifyRecoveryClean()` 统一核验工作区、`.ai-review/`、Git 活跃事务与 SVN 影子 Git 合并态；
 * - 损坏 `recovery.json` 实施 fail-closed（保留坏副本并阻塞写入，不崩溃进程也不静默清除）。
 */

import { existsSync, realpathSync } from 'node:fs';
import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ApiError } from '../domain/types.js';
import { atomicWriteJson } from '../runtime/settings.js';
import { resolveShadowGitDir } from '../vcs/shadow-git-rules.js';
import type { VcsAdapter } from '../vcs/types.js';

export type RecoveryKind = 'approve' | 'commit' | 'sync' | 'audit';

export interface RecoveryAttemptSnapshot {
    optionId: string;
    patchId: number;
    patchSha256: string;
    baseRevision: string;
    preHead: string;
    preBranch?: string | null;
    preSvnUrl?: string | null;
    preSvnMaxWcRev?: string | null;
    preSvnRemoteProbe?: { head: string | null; file: string | null } | null;
    preAiReviewDigest: string;
    approvedPatchPaths: string[];
}

export interface RecoveryCommitProbe {
    probePaths: string[];
    probeBefore: string | null;
    remoteBefore?: { head: string | null; file: string | null } | null;
    expectedReviewPath?: string;
    expectedReviewBlob?: string;
    expectedBusinessEntries?: Array<{ path: string; blobHash: string; mode?: string }>;
    expectedExtraEntries?: Array<{ path: string; blobHash: string; mode?: string }>;
    expectedDeletions?: string[];
    recordedAt: string;
}

export interface RepoRecoveryRecord {
    repoRoot: string;
    state: 'active_write' | 'recovery_required';
    kind: RecoveryKind;
    reason: string;
    detail: string;
    jobId?: string;
    candidateId?: string;
    attemptSnapshot?: RecoveryAttemptSnapshot;
    commitProbe?: RecoveryCommitProbe;
    updatedAt: string;
}

interface PersistedRecoveryFile {
    version: 1;
    records: RepoRecoveryRecord[];
}

export interface VerifyRecoveryCleanOptions {
    /** 若仓库仍持有阻断性审查租约，由调用方传入说明以禁止解除恢复态。 */
    blockingLeaseDetail?: string | null;
    /** SVN 外部影子 Git 根目录（存在遗留 MERGE_HEAD 时禁止解除恢复态）。 */
    shadowGitRoot?: string;
}

export function canonicalRepoKey(repoRoot: string): string {
    const resolved = path.resolve(repoRoot);
    let current = resolved;
    const missing: string[] = [];
    while (true) {
        try {
            const real =
                typeof realpathSync.native === 'function'
                    ? realpathSync.native(current)
                    : realpathSync(current);
            const full = missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
            return process.platform === 'win32' ? full.toLowerCase() : full;
        } catch {
            const parent = path.dirname(current);
            if (parent === current) {
                return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
            }
            missing.push(path.basename(current));
            current = parent;
        }
    }
}

export function sameRepoRoot(left: string, right: string): boolean {
    return canonicalRepoKey(left) === canonicalRepoKey(right);
}

/**
 * 统一还原业务工作区并强制核验洁净（I18 / AC-RECOVERY-01）：
 * 供 audit/auditor.ts（审查取消还原）与 api/writers.ts（Mode B 取消/失败/收尾还原）共用，
 * 任一步骤异常或工作区仍残留脏文件时自动登记持久化 RECOVERY_REQUIRED / RESTORE_INCOMPLETE。
 */
export async function revertAndVerifyBusinessWorkspace(params: {
    vcs: VcsAdapter;
    recoveryStore?: RepoRecoveryStore;
    root: string;
    kind: RecoveryKind;
    contextLabel: string;
    candidateId?: string;
}): Promise<{ ok: true } | { ok: false; detail: string }> {
    const { vcs, recoveryStore, root, kind, contextLabel, candidateId } = params;
    let revertError: string | null = null;
    try {
        await vcs.revertBusinessWorkspace();
    } catch (error) {
        revertError = error instanceof Error ? error.message : String(error);
    }
    let cleanError: string | null = null;
    let clean: Awaited<ReturnType<VcsAdapter['ensureCleanWorkspace']>> | null = null;
    try {
        clean = await vcs.ensureCleanWorkspace();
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
        const detail = `${contextLabel}后业务工作区未能还原干净（${parts.join('；')}）`;
        await recoveryStore
            ?.markRecoveryRequired(root, {
                kind,
                reason: 'RESTORE_INCOMPLETE',
                detail,
                ...(candidateId ? { candidateId } : {}),
            })
            .catch(() => undefined);
        return { ok: false, detail };
    }
    return { ok: true };
}

/** 统一核验仓库现场是否已彻底洁净，可供 `RepoRecoveryStore.clearIfVerified` 与托管节点恢复命令复用。 */
export async function verifyRecoveryClean(
    repoRoot: string,
    vcs: VcsAdapter,
    options?: VerifyRecoveryCleanOptions,
): Promise<void> {
    if (options?.blockingLeaseDetail) {
        throw new ApiError(409, 'conflict', `无法解除恢复阻塞：${options.blockingLeaseDetail}`);
    }
    const clean = await vcs.ensureCleanWorkspace();
    if (!clean.clean) {
        throw new ApiError(
            409,
            'conflict',
            `无法解除恢复阻塞：业务工作区仍不干净（${clean.dirtyPaths.join(', ') || clean.message}）`,
            { dirtyPaths: clean.dirtyPaths },
        );
    }
    const aiReviewDirty = await vcs.hasUncommittedAiReviewChanges?.().catch(() => null);
    if (aiReviewDirty === true || aiReviewDirty === null) {
        throw new ApiError(
            409,
            'conflict',
            aiReviewDirty === null
                ? '无法解除恢复阻塞：无法读取 .ai-review/ 的 VCS 状态'
                : '无法解除恢复阻塞：.ai-review/ 仍存在未提交或未追踪改动',
        );
    }
    if (vcs.type === 'git') {
        const activeOp = vcs.getActiveGitOperation
            ? await vcs.getActiveGitOperation()
            : (await vcs.hasActiveGitOperation?.())
              ? 'unknown'
              : 'none';
        if (activeOp !== 'none') {
            throw new ApiError(
                409,
                'conflict',
                `无法解除恢复阻塞：Git 仍处于未完成的事务状态（${activeOp}）`,
            );
        }
    } else if (vcs.type === 'svn') {
        const resolvedShadow = await resolveShadowGitDir(repoRoot, options?.shadowGitRoot).catch(
            () => null,
        );
        if (resolvedShadow && existsSync(path.join(resolvedShadow.repoGitDir, 'MERGE_HEAD'))) {
            throw new ApiError(
                409,
                'conflict',
                '无法解除恢复阻塞：SVN 外部影子 Git 仍存在未清理的 MERGE_HEAD 状态',
            );
        }
    }
}

export class RepoRecoveryStore {
    private readonly records = new Map<string, RepoRecoveryRecord>();
    private saveQueue: Promise<void> = Promise.resolve();
    private corruptFileDetail: string | null = null;

    constructor(private readonly filePath: string) {}

    async load(): Promise<void> {
        this.corruptFileDetail = null;
        let text: string;
        try {
            text = await readFile(this.filePath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
            throw error;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            await this.enterCorruptFailClosed(
                `recovery.json JSON 损坏：${error instanceof Error ? error.message : String(error)}`,
            );
            return;
        }
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            Array.isArray(parsed) ||
            !Array.isArray((parsed as PersistedRecoveryFile).records)
        ) {
            await this.enterCorruptFailClosed('recovery.json 顶层结构非法（缺少 records 数组）');
            return;
        }
        const list = (parsed as PersistedRecoveryFile).records;
        let promoted = false;
        this.records.clear();
        for (const raw of list) {
            if (!raw || typeof raw !== 'object' || typeof raw.repoRoot !== 'string') continue;
            const key = canonicalRepoKey(raw.repoRoot);
            if (raw.state === 'active_write') {
                // 进程在写入/提交窗口内异常退出，重启后必须升级为持久 RECOVERY_REQUIRED 阻塞后续写入
                promoted = true;
                this.records.set(key, {
                    ...raw,
                    state: 'recovery_required',
                    reason: 'COMMIT_OUTCOME_UNKNOWN',
                    detail: `上次进程在 ${raw.kind} 写入窗口内异常中断（${raw.detail || raw.reason}），请核对仓库提交与工作区后再解除恢复阻塞`,
                    updatedAt: new Date().toISOString(),
                });
            } else if (raw.state === 'recovery_required') {
                this.records.set(key, raw);
            }
        }
        if (promoted) {
            await this.save();
        }
    }

    private async enterCorruptFailClosed(reason: string): Promise<void> {
        const backupPath = `${this.filePath}.corrupt-${String(Date.now())}`;
        await copyFile(this.filePath, backupPath).catch(() => undefined);
        this.records.clear();
        this.corruptFileDetail = `${reason}（已备份损坏文件至 ${path.basename(backupPath)}，fail-closed 阻塞全部仓库写操作直至人工清理修复）`;
    }

    private save(): Promise<void> {
        if (this.corruptFileDetail) {
            return Promise.reject(new Error(this.corruptFileDetail));
        }
        const next = this.saveQueue.then(async () => {
            const payload: PersistedRecoveryFile = {
                version: 1,
                records: [...this.records.values()],
            };
            await atomicWriteJson(this.filePath, payload);
        });
        this.saveQueue = next.catch(() => undefined);
        return next;
    }

    blockerFor(repoRoot: string): RepoRecoveryRecord | undefined {
        if (this.corruptFileDetail) {
            return {
                repoRoot: path.resolve(repoRoot),
                state: 'recovery_required',
                kind: 'commit',
                reason: 'COMMIT_OUTCOME_UNKNOWN',
                detail: this.corruptFileDetail,
                updatedAt: new Date().toISOString(),
            };
        }
        const record = this.records.get(canonicalRepoKey(repoRoot));
        return record?.state === 'recovery_required' ? record : undefined;
    }

    assertNotBlocked(repoRoot: string): void {
        const blocker = this.blockerFor(repoRoot);
        if (!blocker) return;
        throw new ApiError(
            409,
            'conflict',
            `仓库处于待恢复态（${blocker.reason}）：${blocker.detail}；请人工核对并清理现场后解除恢复阻塞`,
            {
                status: 'RECOVERY_REQUIRED',
                reason: blocker.reason,
                detail: blocker.detail,
                recovery: blocker,
            },
        );
    }

    async beginWriteWindow(
        repoRoot: string,
        info: {
            kind: RecoveryKind;
            reason: string;
            detail: string;
            jobId?: string;
            candidateId?: string;
            attemptSnapshot?: RecoveryAttemptSnapshot;
        },
    ): Promise<void> {
        this.assertNotBlocked(repoRoot);
        const key = canonicalRepoKey(repoRoot);
        this.records.set(key, {
            repoRoot: path.resolve(repoRoot),
            state: 'active_write',
            kind: info.kind,
            reason: info.reason,
            detail: info.detail,
            ...(info.jobId ? { jobId: info.jobId } : {}),
            ...(info.candidateId ? { candidateId: info.candidateId } : {}),
            ...(info.attemptSnapshot ? { attemptSnapshot: info.attemptSnapshot } : {}),
            updatedAt: new Date().toISOString(),
        });
        await this.save();
    }

    /** 在活跃写入窗口内追加提交前探针证据，保留既有 attemptSnapshot 与 active_write 状态。 */
    async updateWriteWindowProbe(
        repoRoot: string,
        commitProbe: RecoveryCommitProbe,
    ): Promise<void> {
        if (this.corruptFileDetail) return;
        const key = canonicalRepoKey(repoRoot);
        const existing = this.records.get(key);
        if (!existing || existing.state !== 'active_write') return;
        this.records.set(key, {
            ...existing,
            commitProbe,
            updatedAt: new Date().toISOString(),
        });
        await this.save();
    }

    async markRecoveryRequired(
        repoRoot: string,
        info: {
            kind: RecoveryKind;
            reason: string;
            detail: string;
            jobId?: string;
            candidateId?: string;
            attemptSnapshot?: RecoveryAttemptSnapshot;
            commitProbe?: RecoveryCommitProbe;
        },
    ): Promise<RepoRecoveryRecord> {
        const key = canonicalRepoKey(repoRoot);
        const existing = this.records.get(key);
        const canInherit =
            existing !== undefined &&
            (!existing.jobId || !info.jobId || existing.jobId === info.jobId);
        const attemptSnapshot =
            info.attemptSnapshot ?? (canInherit ? existing?.attemptSnapshot : undefined);
        const commitProbe = info.commitProbe ?? (canInherit ? existing?.commitProbe : undefined);
        const record: RepoRecoveryRecord = {
            repoRoot: path.resolve(repoRoot),
            state: 'recovery_required',
            kind: info.kind,
            reason: info.reason,
            detail: info.detail,
            ...(info.jobId ? { jobId: info.jobId } : {}),
            ...(info.candidateId ? { candidateId: info.candidateId } : {}),
            ...(attemptSnapshot ? { attemptSnapshot } : {}),
            ...(commitProbe ? { commitProbe } : {}),
            updatedAt: new Date().toISOString(),
        };
        if (this.corruptFileDetail) return record;
        this.records.set(key, record);
        await this.save();
        return record;
    }

    /** 仅清除未进入 recovery_required 的活跃写入窗口，避免误清持久化恢复阻塞。 */
    async finishWriteWindow(repoRoot: string): Promise<void> {
        if (this.corruptFileDetail) return;
        const key = canonicalRepoKey(repoRoot);
        const existing = this.records.get(key);
        if (!existing || existing.state !== 'active_write') return;
        this.records.delete(key);
        await this.save();
    }

    async clearIfVerified(
        repoRoot: string,
        vcs: VcsAdapter,
        options?: VerifyRecoveryCleanOptions,
    ): Promise<{ cleared: boolean; previous?: RepoRecoveryRecord }> {
        const key = canonicalRepoKey(repoRoot);
        const existing = this.corruptFileDetail ? this.blockerFor(repoRoot) : this.records.get(key);
        if (!existing) return { cleared: false };

        await verifyRecoveryClean(repoRoot, vcs, options);

        if (this.corruptFileDetail) {
            this.corruptFileDetail = null;
        }
        this.records.delete(key);
        await this.save();
        return { cleared: true, previous: existing };
    }
}
