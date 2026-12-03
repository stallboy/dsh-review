/**
 * 批准前置校验、工作区还原核验与提交信息装配（SPEC §5.5 步骤 1–4）。
 */

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { blockingUnresolvedCommentsForOption } from '@dsh-review/protocol';
import {
    buildCommitDetails,
    buildCommitSubject,
    composeCommitMessage,
    type CommitMessageDetail,
} from './domain/commit-message.js';
import { isRepoRelativePath, validateHumanDecisionsCoverage } from './domain/invariants.js';
export { validateHumanDecisionsCoverage };
import {
    isPatchBanned,
    isPaused,
    requireExplicitSelection,
    sha256Hex,
} from './domain/issue-review.js';
import { isAiReviewPath, parsePatch } from './domain/patch.js';
import type { RepoRecoveryStore } from './store/recovery-store.js';
import type { RunAgentResult } from './runtime/runner.js';
import type { SharedCandidateSource } from './store/shared-facts.js';
import type { ReviewStore } from './store/index.js';
import type { runGateChecks } from './domain/validator.js';
import { collectCommitEntries, type VcsAdapter } from './vcs/index.js';
import type {
    ApprovalOutcome,
    ApprovalStage,
    ApprovalStageEntry,
    AppSettings,
    ConcurrencyGuard,
    PatchEntry,
    RepairOption,
    ReviewCandidate,
    WaivedDecision,
} from './domain/types.js';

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
}

export interface ApprovalDeps {
    store: ReviewStore;
    vcs: VcsAdapter;
    settings: AppSettings;
    jobId: string;
    log: (line: string) => void;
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

export async function digestAiReviewDir(root: string): Promise<string> {
    const { entries } = await collectCommitEntries(root, ['.ai-review']);
    const hash = createHash('sha256');
    for (const entry of entries.sort((a, b) => a.path.localeCompare(b.path))) {
        hash.update(entry.path).update('\0').update(entry.blobHash).update('\n');
    }
    return hash.digest('hex');
}

/** 逐段核验路径及全部现存父祖先链（即使目标新文件 ENOENT），拦截符号链接目录逃逸。 */
export async function hasSymlinkEscape(
    root: string,
    relPaths: readonly string[],
): Promise<boolean> {
    const resolvedRoot = await realpath(root).catch(() => null);
    if (!resolvedRoot) return true;
    const normalizeCmp = (p: string): string =>
        process.platform === 'win32' ? p.toLowerCase() : p;
    for (const rel of relPaths) {
        if (!isRepoRelativePath(rel) || isAiReviewPath(rel)) return true;
        const segments = rel.split('/');
        for (let i = 1; i <= segments.length; i += 1) {
            const prefix = segments.slice(0, i).join('/');
            const abs = path.join(root, prefix);
            const info = await lstat(abs).catch((error: NodeJS.ErrnoException) =>
                error.code === 'ENOENT' ? null : 'error',
            );
            if (info === 'error') return true;
            if (info === null) break;
            if (info.isSymbolicLink()) return true;
            if (i < segments.length && !info.isDirectory()) return true;
            const real = await realpath(abs).catch(() => null);
            if (!real) return true;
            const checkRel = path.relative(resolvedRoot, real).replaceAll('\\', '/');
            if (normalizeCmp(checkRel) !== normalizeCmp(prefix)) return true;
        }
    }
    return false;
}

/** 纯只读核验还原后置条件（业务工作区干净、基线与分支/URL 回到快照、无残留合并态、.ai-review 摘要一致），不执行第二次还原。 */
export async function verifyWorkspaceCleanState(params: {
    vcs: VcsAdapter;
    preHead: string;
    preBranch: string | null;
    preSvnUrl?: string | null;
    preAiReviewDigest: string;
}): Promise<{ ok: true } | { ok: false; detail: string }> {
    const { vcs, preHead, preBranch, preSvnUrl = null, preAiReviewDigest } = params;
    const clean = await vcs.ensureCleanWorkspace().catch(() => null);
    if (!clean?.clean) {
        return {
            ok: false,
            detail: `还原后业务工作区仍不干净：${clean?.dirtyPaths.join(', ') || clean?.message || '状态不可读'}`,
        };
    }
    if (vcs.type === 'git') {
        if (await vcs.hasActiveGitOperation?.().catch(() => true)) {
            return { ok: false, detail: '还原后 Git 仓库仍残留未完成合并/变基状态' };
        }
        if (preBranch !== null) {
            const currentBranch = (await vcs.getCurrentBranch?.().catch(() => null)) ?? null;
            if (currentBranch !== preBranch) {
                return {
                    ok: false,
                    detail: `还原后当前分支未回到 ${preBranch}（当前 ${currentBranch ?? 'detached'}）`,
                };
            }
        }
    }
    const currentBase = await vcs.getCurrentBase().catch(() => null);
    if (currentBase !== preHead) {
        return {
            ok: false,
            detail: `还原后基线未回到 ${preHead}（当前 ${currentBase ?? 'null'}）`,
        };
    }
    if (vcs.type === 'svn' && preSvnUrl !== null) {
        const currentUrl = (await vcs.getSvnUrl?.().catch(() => null)) ?? null;
        if (currentUrl !== preSvnUrl) {
            return {
                ok: false,
                detail: `还原后 SVN URL 不一致（期望 ${preSvnUrl}，实际 ${currentUrl ?? 'null'}）`,
            };
        }
    }
    const digestNow = await digestAiReviewDir(vcs.root).catch(() => null);
    if (digestNow !== preAiReviewDigest) {
        return { ok: false, detail: '还原后 .ai-review/ 内容与批准前快照不一致' };
    }
    return { ok: true };
}

/**
 * 中止合并（若有）、还原工作区并强制核验全部后置条件。
 * 任一步骤失败或核验不通过，调用方必须转入 RECOVERY_REQUIRED / RESTORE_INCOMPLETE。
 */
export async function revertAndVerifyClean(params: {
    vcs: VcsAdapter;
    preHead: string;
    preBranch: string | null;
    preSvnUrl?: string | null;
    preAiReviewDigest: string;
    includeAiReview?: boolean;
    patchRestore?: () => Promise<void>;
    useResetHard?: boolean;
}): Promise<{ ok: true } | { ok: false; detail: string }> {
    const {
        vcs,
        preHead,
        preBranch,
        preSvnUrl = null,
        preAiReviewDigest,
        includeAiReview = false,
        patchRestore,
        useResetHard = false,
    } = params;
    try {
        if (vcs.type === 'git') {
            await vcs.abortMerge?.();
            if (preBranch) {
                const currentBranch = (await vcs.getCurrentBranch?.()) ?? null;
                if (currentBranch !== preBranch) {
                    await vcs.checkoutBranch?.(preBranch);
                }
            }
        }
        if (includeAiReview && vcs.revertAllToPreHead) {
            await vcs.revertAllToPreHead(preHead, true);
        } else if (useResetHard && vcs.resetHard) {
            await vcs.resetHard(preHead, { includeAiReview });
        } else if (patchRestore) {
            await patchRestore();
        } else if (
            vcs.type === 'git' &&
            vcs.resetHard &&
            (await vcs.getCurrentBase()) !== preHead
        ) {
            await vcs.resetHard(preHead, { includeAiReview });
        } else {
            await vcs.revertBusinessWorkspace();
        }
    } catch (error) {
        return {
            ok: false,
            detail: `还原工作区异常：${error instanceof Error ? error.message : String(error)}`,
        };
    }

    return verifyWorkspaceCleanState({ vcs, preHead, preBranch, preSvnUrl, preAiReviewDigest });
}

export async function validateApprovalPreconditions(
    deps: ApprovalDeps,
    input: ApproveInput,
): Promise<ValidatedSnapshot | ApprovalOutcome> {
    const { store, vcs, jobId } = deps;
    const abort = (
        reason: Extract<ApprovalOutcome, { status: 'ABORTED' }>['reason'],
        message: string,
        extra?: { detail?: string; duplicateOf?: string },
    ): ApprovalOutcome => ({
        status: 'ABORTED',
        jobId,
        reason,
        ...(extra?.duplicateOf ? { duplicateOf: extra.duplicateOf } : {}),
        ...(extra?.detail ? { detail: extra.detail } : {}),
        message,
    });

    const source = await deps.sharedSource();
    const base = await vcs.getCurrentBase();
    let detail: Awaited<ReturnType<typeof store.get>>;
    try {
        detail = await store.get(input.id, base, source, undefined, {
            optionId: input.optionId,
            patchId: input.patchId,
        });
    } catch (error) {
        return abort('STATE_CONFLICT', error instanceof Error ? error.message : String(error));
    }
    const candidate = detail.candidate;
    if (candidate.parseError) {
        return abort('INVALID_CANDIDATE', `问题记录损坏：${candidate.parseError}`);
    }
    if (detail.local) {
        return abort(
            'STATE_CONFLICT',
            `问题目录 ${candidate.id} 存在未提交本地改动（local 视图），禁止基于本地脏数据批准`,
        );
    }
    const meta = candidate.meta;

    // Step 1: guard / status / defer / selection / sha256 / ban / duplicate
    try {
        store.checkGuard(meta, input.guard);
    } catch (error) {
        return abort(
            'CONCURRENCY_MISMATCH',
            error instanceof Error ? error.message : String(error),
        );
    }
    if (meta.status !== 'open') {
        return abort('STATE_CONFLICT', `仅 open 状态允许批准（当前为 ${meta.status}）`);
    }
    if (isPaused(meta)) {
        return abort(
            'STATE_CONFLICT',
            '该问题当前处于延期（defer）暂停态，请先执行 resume_review 解除暂停后再批准',
        );
    }
    if (meta.owner !== input.actor) {
        return abort(
            'CONCURRENCY_MISMATCH',
            `仅当前共享负责人 ${meta.owner} 可批准（当前操作者：${input.actor}）`,
        );
    }

    let option: RepairOption;
    let patchEntry: PatchEntry;
    try {
        const resolved = requireExplicitSelection(meta, {
            optionId: input.optionId,
            patchId: input.patchId,
        });
        option = resolved.option;
        patchEntry = resolved.patch;
    } catch (error) {
        return abort('STATE_CONFLICT', error instanceof Error ? error.message : String(error));
    }

    if (isPatchBanned(meta, option.id, patchEntry.id)) {
        return abort(
            'STATE_CONFLICT',
            `方案 ${option.id} 的补丁 #${String(patchEntry.id)} 曾因门禁验证失败被永久封禁，禁止再次直接批准`,
        );
    }

    const blockingComments = blockingUnresolvedCommentsForOption(meta, option.id);
    if (blockingComments.length > 0 && input.acknowledgeUnresolvedComments !== true) {
        return abort(
            'UNRESOLVED_COMMENTS',
            `存在 ${String(blockingComments.length)} 条未解决评论，请先处理或显式确认跳过`,
            { detail: blockingComments.map((c) => c.id).join(', ') },
        );
    }

    const rawBytes = await store.readPatchBytes(
        candidate.month,
        candidate.slug,
        patchEntry.patch,
        source,
    );
    if (rawBytes === null || sha256Hex(rawBytes) !== patchEntry.sha256) {
        return abort('INVALID_CANDIDATE', `补丁 ${patchEntry.patch} 缺失或 SHA-256 与账本不一致`);
    }
    const patchText = rawBytes.toString('utf8');
    const parsedPatch = parsePatch(patchText);
    const approvedPatchPaths = parsedPatch.paths;
    if (approvedPatchPaths.length === 0) {
        return abort('INVALID_CANDIDATE', `补丁 ${patchEntry.patch} 未包含任何业务文件路径`);
    }
    if (parsedPatch.unsafeModes.length > 0) {
        return abort(
            'INVALID_CANDIDATE',
            `补丁 ${patchEntry.patch} 包含禁止的文件模式（${parsedPatch.unsafeModes.join(', ')}）`,
        );
    }

    const duplicate = await store.findDuplicateForCandidate(candidate, source, source);
    if (duplicate) {
        return abort(
            'DUPLICATE_CANDIDATE',
            `命中负向记忆重复指纹，窗口期内已由 ${duplicate.candidateId} 拒绝（${duplicate.reason}）`,
            { detail: duplicate.candidateId, duplicateOf: duplicate.candidateId },
        );
    }

    // Step 2: 人工判断项精确覆盖
    const decisionError = validateHumanDecisionsCoverage(
        meta,
        input.confirmedDecisions,
        input.waivedDecisions,
    );
    if (decisionError) {
        return abort('DECISIONS_UNCONFIRMED', decisionError);
    }

    // Step 3: 提交信息校验
    const commitMessage = (
        input.commitMessage !== undefined ? input.commitMessage : (meta.commitMessage ?? '')
    ).trim();
    if (!commitMessage) {
        return abort('COMMIT_MESSAGE_MISMATCH', 'commit_message 不能为空');
    }
    const firstLine = commitMessage.replace(/\r\n/g, '\n').split('\n')[0]?.trim() ?? '';
    if (firstLine !== meta.title.trim()) {
        return abort(
            'COMMIT_MESSAGE_MISMATCH',
            `commit_message 首行必须与 title 一致（期望 "${meta.title.trim()}"）`,
        );
    }

    // Step 4: 完整不变量校验
    const validation = await store.validateFullCandidate(candidate, source);
    if (validation.length > 0) {
        return abort('INVALID_CANDIDATE', `问题记录校验失败：${validation.join('；')}`);
    }

    return {
        source,
        candidate,
        option,
        patchEntry,
        rawBytes,
        patchText,
        approvedPatchPaths,
        commitMessage,
    };
}

export async function assembleFinalCommitMessage(params: {
    candidate: ReviewCandidate;
    optionId: string;
    patchId: number;
    patchText: string;
    commitMessage: string;
    commitDetail?: CommitMessageDetail;
    vcs: VcsAdapter;
}): Promise<string> {
    const { candidate, optionId, patchId, patchText, commitMessage, commitDetail, vcs } = params;
    if (!commitDetail) return commitMessage;
    if (commitDetail === 'simple') {
        return buildCommitSubject(candidate, optionId);
    }
    const authorStats = await vcs.authorStats(parsePatch(patchText).paths).catch(() => undefined);
    const details = await buildCommitDetails(candidate, {
        repoRoot: vcs.root,
        optionId,
        patchId,
        patchText,
        vcsType: vcs.type,
        ...(authorStats ? { authorStats } : {}),
    });
    return composeCommitMessage(candidate, 'detailed', details, optionId);
}
