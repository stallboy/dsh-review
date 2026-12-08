/**
 * 共享写接口入口与 Mode B 提案修订编排（AC-RECOVERY-01 / AC-ISSUE-OPTIONS / I18 / I19）：
 * - 合并 4 处重复的 Mode B 前置校验为单一 `validateModeBPreconditions()`；
 * - Mode B 账本、record_revision、target_files 与原字节 sha256 统一由 Host 合成与写入，Agent 仅产出新补丁与可选结构化 JSON；
 * - 复用 `store/recovery-store.ts` 的 `revertAndVerifyBusinessWorkspace()`。
 */

import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { stampSvnApprovalSource } from '../vcs/svn-approval-source.js';
import { commitWithThreeBranchRecovery } from '../domain/commit-recovery.js';
import {
    COMMENTABLE_STATUSES,
    requireExplicitSelection,
    sha256Hex,
} from '../domain/issue-review.js';
import {
    MODE_B_META_FILENAME,
    parseModeBAssistantOutput,
    parseModeBMetaFile,
    synthesizeModeBReview,
    type ModeBStructuredMetadata,
} from '../domain/mode-b-ledger.js';
import { isRepoRelativePath } from '../domain/invariants.js';
import { isAiReviewPath, parsePatch } from '../domain/patch.js';
import {
    ApiError,
    type AiFixOutcome,
    type ConcurrencyGuard,
    type IssueSelection,
    type JobRecord,
    type PatchEntry,
    type RepairOption,
} from '../domain/types.js';
import {
    buildModeBPrompt,
    loadProposalSystemPrompt,
    runAgent,
    unresolvedCommentsForOption,
    wrapAgentPrompt,
} from '../runtime/runner.js';
import { auditFiles } from '../store/audit-files.js';
import { parseReviewMarkdown, serializeReviewMarkdown } from '../store/frontmatter.js';
import type { CandidateDetail } from '../store/index.js';
import { revertAndVerifyBusinessWorkspace } from '../store/recovery-store.js';
import type { SharedCandidateSource } from '../store/shared-facts.js';
import { gitBlobHash } from '../vcs/index.js';
import { handleApprove } from './approve.js';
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
} from './context.js';
import {
    assertOwner,
    handleComment,
    handleCommentsBatch,
    handleCommentStatus,
    handleFindingDecision,
    handleSync,
    handleTakeover,
} from './sync-writers.js';

export {
    handleApprove,
    handleComment,
    handleCommentsBatch,
    handleCommentStatus,
    handleFindingDecision,
    handleSync,
    handleTakeover,
};

interface ModeBValidatedTarget {
    detail: CandidateDetail;
    option: RepairOption;
    patch: PatchEntry;
}

async function validateModeBPreconditions(params: {
    runtime: Runtime;
    id: string;
    guard: ConcurrencyGuard;
    selection: IssueSelection;
    actor: string;
    currentBase: string | null;
    source?: SharedCandidateSource;
    allowLocal: boolean;
    actionLabel: string;
    requireUnresolvedComments?: boolean;
}): Promise<ModeBValidatedTarget> {
    const {
        runtime,
        id,
        guard,
        selection,
        actor,
        currentBase,
        source,
        allowLocal,
        actionLabel,
        requireUnresolvedComments = false,
    } = params;
    const detail = await runtime.store.get(id, currentBase, source, undefined, selection);
    if (!allowLocal && detail.local) {
        throw new ApiError(
            409,
            'conflict',
            `问题存在未提交的本地改动（local），请先清理或提交后再${actionLabel}`,
        );
    }
    if (detail.candidate.parseError) {
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    }
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, actionLabel);
    if (!COMMENTABLE_STATUSES.has(detail.candidate.meta.status)) {
        throw new ApiError(
            409,
            'conflict',
            `当前状态 ${detail.candidate.meta.status} 不允许${actionLabel}`,
        );
    }
    const { option, patch } = requireExplicitSelection(detail.candidate.meta, selection);
    if (
        requireUnresolvedComments &&
        unresolvedCommentsForOption(detail.candidate.meta.comments, option.id).length === 0
    ) {
        throw new ApiError(409, 'conflict', `方案 ${option.id} 及总体意见中没有未解决评论`);
    }
    return { detail, option, patch };
}

async function revertOrRecoverModeB(
    host: ApiHost,
    runtime: Runtime,
    candidateId: string,
    contextLabel: string,
): Promise<Extract<AiFixOutcome, { status: 'RECOVERY_REQUIRED' }> | null> {
    const res = await revertAndVerifyBusinessWorkspace({
        vcs: runtime.vcs,
        recoveryStore: host.recoveryStore,
        root: runtime.root,
        kind: 'commit',
        contextLabel,
        candidateId,
    });
    if (res.ok) return null;
    return {
        status: 'RECOVERY_REQUIRED',
        reason: 'RESTORE_INCOMPLETE',
        detail: res.detail,
        message: '业务工作区未能还原干净，已进入恢复态',
    };
}

interface AutomatedModeBSnapshot {
    candidateDir: string;
    relDir: string;
    preBase: string;
    preBranch: string | null;
    preSvnUrl: string | null;
    preEntries: Set<string>;
    preReviewText: string | null;
    prePatchBytes: Map<string, Buffer>;
}

/** 核验自动化 Mode B 执行期间 VCS 基线、分支、SVN URL 与 Git 活动态未被偷跑改写（I18）。 */
async function checkAutomatedModeBVcsIntact(
    host: ApiHost,
    runtime: Runtime,
    id: string,
    snapshot: AutomatedModeBSnapshot,
): Promise<Extract<AiFixOutcome, { status: 'RECOVERY_REQUIRED' }> | null> {
    const postBase = await runtime.vcs.getCurrentBase().catch(() => null);
    const postBranch =
        runtime.vcs.type === 'git'
            ? ((await runtime.vcs.getCurrentBranch?.().catch(() => null)) ?? null)
            : null;
    const postSvnUrl =
        runtime.vcs.type === 'svn'
            ? ((await runtime.vcs.getSvnUrl?.().catch(() => null)) ?? null)
            : null;
    const activeGitOp =
        runtime.vcs.type === 'git'
            ? Boolean(await runtime.vcs.hasActiveGitOperation?.().catch(() => true))
            : false;

    const reasons: string[] = [];
    if (postBase !== snapshot.preBase) {
        reasons.push(`VCS 基线从 ${snapshot.preBase} 变更为 ${postBase ?? '(不可读)'}`);
    }
    if (runtime.vcs.type === 'git' && postBranch !== snapshot.preBranch) {
        reasons.push(
            `Git 分支从 ${snapshot.preBranch ?? '(detached)'} 切换为 ${postBranch ?? '(detached)'}`,
        );
    }
    if (activeGitOp) {
        reasons.push('检测到未完成的 Git merge/rebase/cherry-pick/revert 操作');
    }
    if (
        runtime.vcs.type === 'svn' &&
        snapshot.preSvnUrl !== null &&
        postSvnUrl !== snapshot.preSvnUrl
    ) {
        reasons.push(`SVN URL 从 ${snapshot.preSvnUrl} 变更为 ${postSvnUrl ?? '(不可读)'}`);
    }
    if (reasons.length === 0) return null;

    const detail = `Mode B 执行期间发生违规 VCS 状态变更：${reasons.join('；')}`;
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
        message: '检测到 Mode B 执行期间 VCS 基线或分支被改写，已保留现场待人工核验',
    };
}

/** 自动化 Mode B 失败/取消/校验未通过时，将目标问题目录精确还原至运行前共享快照，防止残留文件把问题软锁为 local。 */
async function restoreAutomatedModeBCandidateDir(
    host: ApiHost,
    runtime: Runtime,
    id: string,
    snapshot: AutomatedModeBSnapshot,
): Promise<Extract<AiFixOutcome, { status: 'RECOVERY_REQUIRED' }> | null> {
    const failures: string[] = [];
    const relReview = `${snapshot.relDir}/review.md`;
    try {
        if (snapshot.preReviewText !== null) {
            await auditFiles(runtime.root, {
                op: 'write',
                paths: [relReview],
                text: snapshot.preReviewText,
            });
            const afterReview = await auditFiles(runtime.root, {
                op: 'read',
                paths: [relReview],
            });
            if (
                !afterReview.bytes ||
                gitBlobHash(afterReview.bytes) !== gitBlobHash(snapshot.preReviewText)
            ) {
                failures.push(`${relReview} 还原后校验不一致`);
            }
        }
        for (const [patchName, origBytes] of snapshot.prePatchBytes.entries()) {
            const relPatch = `${snapshot.relDir}/${patchName}`;
            await auditFiles(runtime.root, {
                op: 'write',
                paths: [relPatch],
                text: origBytes.toString('utf8'),
            });
            const afterPatch = await auditFiles(runtime.root, {
                op: 'read',
                paths: [relPatch],
            });
            if (!afterPatch.bytes || sha256Hex(afterPatch.bytes) !== sha256Hex(origBytes)) {
                failures.push(`历史补丁 ${relPatch} 还原后校验不一致`);
            }
        }
        const currentEntries = await readdir(snapshot.candidateDir).catch(() => []);
        for (const name of currentEntries) {
            if (snapshot.preEntries.has(name)) continue;
            await rm(path.join(snapshot.candidateDir, name), { recursive: true, force: true });
        }
        const remainingNew = (await readdir(snapshot.candidateDir).catch(() => [])).filter(
            (name) => !snapshot.preEntries.has(name),
        );
        if (remainingNew.length > 0) {
            failures.push(`未能清理 Mode B 新增残留项：${remainingNew.join(', ')}`);
        }
    } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
    }

    if (failures.length === 0) return null;
    const detail = `自动化 Mode B 清理问题目录 ${snapshot.relDir} 失败：${failures.join('；')}`;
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
        message: '自动化 Mode B 清理残留产物失败，已进入恢复态',
    };
}

/** 校验 Mode B 产出的新补丁与可选结构化元数据，由 Host 统一合成 `review.md` 并原子提交（用于 /ai-fix、/rebase 与 /candidate/finalize）。 */
async function verifyAndCommitModeBProposal(params: {
    host: ApiHost;
    runtime: Runtime;
    id: string;
    guard: ConcurrencyGuard;
    selection: IssueSelection;
    actor: string;
    beforePatchCount: number;
    targetBase: string;
    intent: 'revise' | 'rebase' | 'finalize';
    assistantText?: string;
    automatedSnapshot?: AutomatedModeBSnapshot;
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
        intent,
        assistantText,
        automatedSnapshot,
        revertBusinessBeforeVerify,
        log,
    } = params;

    if (automatedSnapshot) {
        const vcsTampered = await checkAutomatedModeBVcsIntact(
            host,
            runtime,
            id,
            automatedSnapshot,
        );
        if (vcsTampered) return vcsTampered;
    }

    const finalizeNonCommittedAutomated = async (outcome: AiFixOutcome): Promise<AiFixOutcome> => {
        if (!automatedSnapshot || outcome.status === 'RECOVERY_REQUIRED') return outcome;
        const restoreFailure = await restoreAutomatedModeBCandidateDir(
            host,
            runtime,
            id,
            automatedSnapshot,
        );
        return restoreFailure ?? outcome;
    };

    if (revertBusinessBeforeVerify) {
        const recoveryOutcome = await revertOrRecoverModeB(host, runtime, id, 'Mode B 收尾');
        if (recoveryOutcome) return recoveryOutcome;
    } else {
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
    try {
        requireExplicitSelection(sharedBefore.candidate.meta, selection);
    } catch (error) {
        return {
            status: 'ABORTED',
            reason: 'CONCURRENCY_MISMATCH',
            message: error instanceof Error ? error.message : String(error),
        };
    }

    const oldMeta = sharedBefore.candidate.meta;
    if (oldMeta.patches.length !== beforePatchCount) {
        return {
            status: 'ABORTED',
            reason: 'CONCURRENCY_MISMATCH',
            message: `共享补丁数量已变化（期望 ${String(beforePatchCount)} 份，实际 ${String(oldMeta.patches.length)} 份）`,
        };
    }

    const relReview = `.ai-review/${id}/review.md`;
    const relMetaSidecar = `.ai-review/${id}/${MODE_B_META_FILENAME}`;
    const metaSidecarAbs = path.join(sharedBefore.candidate.dirPath, MODE_B_META_FILENAME);
    const errors: string[] = [];

    const sharedReviewText =
        (await sharedSource?.readReviewText(
            sharedBefore.candidate.month,
            sharedBefore.candidate.slug,
        )) ?? (await runtime.vcs.readFileAt(targetBase, relReview).catch(() => null));
    if (sharedReviewText === null) {
        return {
            status: 'ABORTED',
            reason: 'INVALID_CANDIDATE',
            message: `无法读取共享快照中的 ${relReview}`,
        };
    }

    const diskReviewRead = await auditFiles(runtime.root, {
        op: 'read',
        paths: [relReview],
    }).catch(() => null);
    if (!diskReviewRead?.bytes) {
        errors.push(`问题记录 ${relReview} 缺失或被删除`);
    } else if (
        diskReviewRead.bytes.toString('utf8').replace(/\r\n/g, '\n') !==
        sharedReviewText.replace(/\r\n/g, '\n')
    ) {
        errors.push(
            'Mode B 禁止手工改写 review.md（账本、record_revision 与 SHA-256 由 Host 统一生成）',
        );
    }

    for (const oldPatch of oldMeta.patches) {
        const relOldPatch = `.ai-review/${id}/${oldPatch.patch}`;
        const oldPatchRead = await auditFiles(runtime.root, {
            op: 'read',
            paths: [relOldPatch],
        }).catch(() => null);
        if (!oldPatchRead?.bytes || sha256Hex(oldPatchRead.bytes) !== oldPatch.sha256) {
            errors.push(`历史补丁 ${oldPatch.patch} 被删除或内容被篡改`);
        }
    }

    const nextPatchInfo = runtime.store.nextPatchNumber(oldMeta);
    const relPatch = `.ai-review/${id}/${nextPatchInfo.patch}`;
    const newPatchAbs = path.join(sharedBefore.candidate.dirPath, nextPatchInfo.patch);
    const existingPatchNames = new Set(oldMeta.patches.map((p) => p.patch));
    const dirEntries = await readdir(sharedBefore.candidate.dirPath, {
        withFileTypes: true,
    }).catch(() => []);
    const extraPatches = dirEntries
        .filter((entry) => /\.patch$/i.test(entry.name))
        .map((entry) => entry.name)
        .filter((name) => !existingPatchNames.has(name) && name !== nextPatchInfo.patch)
        .sort();
    if (extraPatches.length > 0) {
        errors.push(
            `Mode B 必须恰好新增单个连续补丁 ${nextPatchInfo.patch}，检测到多余补丁：${extraPatches.join(', ')}`,
        );
    }

    let newPatchBytes: Buffer | null = null;
    let newPatchPaths: string[] = [];
    const newPatchRead = await auditFiles(runtime.root, {
        op: 'read',
        paths: [relPatch],
    }).catch(() => null);
    if (!newPatchRead?.bytes || newPatchRead.bytes.length === 0) {
        errors.push(`Mode B 缺失有效的新补丁文件 ${nextPatchInfo.patch}`);
    } else {
        newPatchBytes = newPatchRead.bytes;
        const parsedNewPatch = parsePatch(newPatchBytes.toString('utf8'));
        newPatchPaths = parsedNewPatch.paths;
        if (parsedNewPatch.paths.length === 0) {
            errors.push(`新补丁 ${nextPatchInfo.patch} 未包含任何合法文件改动`);
        }
        if (parsedNewPatch.paths.some((p) => !isRepoRelativePath(p) || isAiReviewPath(p))) {
            errors.push('新补丁包含禁止路径或 .ai-review/');
        }
        if (parsedNewPatch.unsafeModes.length > 0) {
            errors.push(`新补丁包含禁止的文件模式（${parsedNewPatch.unsafeModes.join(', ')}）`);
        }
        if (errors.length === 0) {
            const check = await runtime.vcs.checkPatch(newPatchAbs);
            if (!check.ok) {
                errors.push(`新补丁 ${nextPatchInfo.patch} 只读应用预检失败：${check.message}`);
            }
        }
    }

    let metadata: ModeBStructuredMetadata | undefined;
    if (assistantText !== undefined) {
        const parsedAssistant = parseModeBAssistantOutput(assistantText);
        if (parsedAssistant.found) {
            if (!parsedAssistant.ok) {
                errors.push(...parsedAssistant.errors);
            } else {
                metadata = parsedAssistant.value;
            }
        }
    }

    // I19：仅外部手工收尾（/candidate/finalize）允许读取未追踪的 mode-b-meta.json；
    // 自动化模式严禁从仓库磁盘读取该文件，防止被仓库脚本或预埋提交绕过助手事件流隔离。
    let removableMetaSidecar = false;
    const hasSidecarEntry = dirEntries.some(
        (entry) => entry.name.toLowerCase() === MODE_B_META_FILENAME,
    );
    if (!revertBusinessBeforeVerify && hasSidecarEntry) {
        const sharedDirEntries = await sharedSource
            ?.listDirEntries(sharedBefore.candidate.month, sharedBefore.candidate.slug)
            .catch(() => null);
        const sidecarTrackedInShared =
            sharedDirEntries !== null && sharedDirEntries !== undefined
                ? sharedDirEntries.some((entry) => entry.toLowerCase() === MODE_B_META_FILENAME)
                : (await runtime.vcs.readFileAt(targetBase, relMetaSidecar).catch(() => null)) !==
                  null;
        if (sidecarTrackedInShared) {
            errors.push(
                `${MODE_B_META_FILENAME} 已被共享仓库跟踪，禁止将其作为 Mode B 临时元数据消费`,
            );
        } else {
            let sidecarBytes: Buffer | null = null;
            try {
                const sidecarRead = await auditFiles(runtime.root, {
                    op: 'read',
                    paths: [relMetaSidecar],
                });
                sidecarBytes = sidecarRead.bytes ?? null;
            } catch (error) {
                errors.push(
                    `${MODE_B_META_FILENAME} 安全校验失败：${error instanceof Error ? error.message : String(error)}`,
                );
            }
            if (sidecarBytes !== null) {
                removableMetaSidecar = true;
                const parsedSidecar = parseModeBMetaFile(sidecarBytes.toString('utf8'));
                if (!parsedSidecar.ok) {
                    errors.push(...parsedSidecar.errors);
                } else {
                    metadata = parsedSidecar.value;
                }
            }
        }
    }

    if (errors.length > 0 || !newPatchBytes) {
        return finalizeNonCommittedAutomated({
            status: 'VALIDATION_FAILED',
            errors:
                errors.length > 0 ? errors : [`Mode B 缺失有效的新补丁文件 ${nextPatchInfo.patch}`],
            message: `提案修订产物校验未通过（${String(Math.max(1, errors.length))} 项问题）`,
        });
    }

    const synthesized = synthesizeModeBReview({
        oldMeta,
        oldBody: sharedBefore.candidate.body,
        targetOptionId: selection.optionId,
        targetBase,
        newPatchId: nextPatchInfo.id,
        newPatchFile: nextPatchInfo.patch,
        newPatchBytes,
        newPatchPaths,
        intent,
        ...(metadata ? { metadata } : {}),
    });
    if (!synthesized.ok) {
        return finalizeNonCommittedAutomated({
            status: 'VALIDATION_FAILED',
            errors: synthesized.errors,
            message: `提案修订产物校验未通过（${String(synthesized.errors.length)} 项问题）`,
        });
    }

    const { nextMeta, nextBody, newPatchEntry: createdPatch } = synthesized;
    if (runtime.vcs.type === 'svn' && newPatchPaths.length > 0) {
        await stampSvnApprovalSource(runtime.vcs, createdPatch, newPatchPaths).catch(() => false);
    }

    // 写盘前执行 serialize -> parse 往返核验，确保新正文与全部固定章节、判断项可无损解析。
    let reparsedCandidate: ReturnType<typeof parseReviewMarkdown>;
    try {
        reparsedCandidate = parseReviewMarkdown(serializeReviewMarkdown(nextMeta, nextBody));
    } catch (error) {
        return finalizeNonCommittedAutomated({
            status: 'VALIDATION_FAILED',
            errors: [
                `合成后的 review.md 往返解析失败：${error instanceof Error ? error.message : String(error)}`,
            ],
            message: '提案修订产物校验未通过（1 项问题）',
        });
    }
    const nextCandidate = {
        ...sharedBefore.candidate,
        meta: reparsedCandidate.meta,
        body: reparsedCandidate.body,
        sections: reparsedCandidate.sections,
        humanJudgment: reparsedCandidate.humanJudgment,
        humanJudgmentDeclared: reparsedCandidate.humanJudgmentDeclared,
    };
    const fullValidationErrors = await runtime.store.validateFullCandidate(nextCandidate);
    if (fullValidationErrors.length > 0) {
        return finalizeNonCommittedAutomated({
            status: 'VALIDATION_FAILED',
            errors: fullValidationErrors,
            message: `提案修订产物校验未通过（${String(fullValidationErrors.length)} 项问题）`,
        });
    }

    const sharedReviewBackup = diskReviewRead?.bytes?.toString('utf8') ?? sharedReviewText;
    // 直接基于已核验并写入 sha256 账本的 newPatchBytes 计算 patchBlob，消除读盘与提交间的 TOCTOU 失配窗口
    const patchBlob = gitBlobHash(newPatchBytes);
    const probePaths = [relReview, relPatch];

    const restorePreCommit = async (): Promise<string | null> => {
        try {
            await auditFiles(runtime.root, {
                op: 'write',
                paths: [relReview],
                text: sharedReviewBackup,
            });
            if (revertBusinessBeforeVerify) {
                await rm(newPatchAbs, { force: true });
            }
            const afterReview = await auditFiles(runtime.root, {
                op: 'read',
                paths: [relReview],
            }).catch(() => null);
            if (
                !afterReview?.bytes ||
                gitBlobHash(afterReview.bytes) !== gitBlobHash(sharedReviewBackup)
            ) {
                return `${relReview} 未能还原至提交前共享内容`;
            }
            if (revertBusinessBeforeVerify) {
                try {
                    const afterPatch = await auditFiles(runtime.root, {
                        op: 'read',
                        paths: [relPatch],
                    });
                    if (afterPatch.bytes) return `未提交补丁 ${relPatch} 仍残留`;
                } catch (error) {
                    return `核验 ${relPatch} 删除状态失败：${error instanceof Error ? error.message : String(error)}`;
                }
            }
            return null;
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
    };

    await host.recoveryStore.beginWriteWindow(runtime.root, {
        kind: 'commit',
        reason: 'MODE_B_PROPOSAL_COMMIT',
        detail: `修订方案 ${selection.optionId}，追加补丁 ${createdPatch.patch}`,
        candidateId: id,
    });
    let commitOutcome: Awaited<ReturnType<typeof commitWithThreeBranchRecovery>>;
    try {
        let reviewBlob = '';
        try {
            await runtime.store.write(nextCandidate, { touchUpdatedAt: false });
            const reviewRead = await auditFiles(runtime.root, { op: 'read', paths: [relReview] });
            const patchReadFinal = await auditFiles(runtime.root, {
                op: 'read',
                paths: [relPatch],
            });
            if (
                !reviewRead.bytes ||
                !patchReadFinal.bytes ||
                sha256Hex(patchReadFinal.bytes) !== createdPatch.sha256
            ) {
                throw new Error('新补丁内容在写盘核验期间发生变化或无法安全读取修订产物文件');
            }
            reviewBlob = gitBlobHash(reviewRead.bytes);
        } catch (error) {
            const reasonMsg = error instanceof Error ? error.message : String(error);
            const restoreErr = await restorePreCommit();
            if (restoreErr) {
                const detail = `${reasonMsg}；还原失败：${restoreErr}`;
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
                    message: '写盘异常且未能完整还原 review.md，已进入恢复态',
                };
            }
            return {
                status: 'ABORTED',
                reason: 'INVALID_CANDIDATE',
                detail: reasonMsg,
                message: `无法安全准备修订产物文件：${reasonMsg}`,
            };
        }

        log(`Mode B 校验通过，Host 已合成账本并提交 ${relReview} 与 ${relPatch}`);
        commitOutcome = await commitWithThreeBranchRecovery({
            vcs: runtime.vcs,
            probePaths,
            commitInput: {
                message: `review(${id}): 修订方案 ${selection.optionId}，追加补丁 ${createdPatch.patch} [skip ci]`,
                paths: probePaths,
                verifyEntries: [
                    { path: relReview, blobHash: reviewBlob },
                    { path: relPatch, blobHash: patchBlob },
                ],
            },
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
            restoreOnProvenNotCommitted: async () => {
                // Host 写入了 review.md，分支 3 证明未提交时始终还原 review.md；
                // 自动化模式同时清理新补丁，手动 /candidate/finalize 保留用户产出的新补丁与可选元数据供排查重试。
                await auditFiles(runtime.root, {
                    op: 'write',
                    paths: [relReview],
                    text: sharedReviewBackup,
                });
                if (revertBusinessBeforeVerify) {
                    await rm(newPatchAbs, { force: true });
                }
            },
            verifyRestored: async () => {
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
                if (revertBusinessBeforeVerify) {
                    try {
                        const afterPatch = await auditFiles(runtime.root, {
                            op: 'read',
                            paths: [relPatch],
                        });
                        if (afterPatch.bytes) {
                            return `提交失败后未提交补丁 ${relPatch} 仍残留`;
                        }
                    } catch (error) {
                        return `提交失败后核验 ${relPatch} 失败：${error instanceof Error ? error.message : String(error)}`;
                    }
                }
                return null;
            },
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
        if (removableMetaSidecar) {
            await rm(metaSidecarAbs, { force: true }).catch(() => undefined);
        }
        // 自动化 Mode B 若被执行器误写入任何未在提交列表中的新增未追踪文件（如 mode-b-meta.json），提交成功后一并清理防软锁为 local。
        if (automatedSnapshot) {
            const committedNames = new Set([
                ...automatedSnapshot.preEntries,
                createdPatch.patch,
                'review.md',
            ]);
            const afterEntries = await readdir(automatedSnapshot.candidateDir).catch(() => []);
            for (const name of afterEntries) {
                if (committedNames.has(name)) continue;
                await rm(path.join(automatedSnapshot.candidateDir, name), {
                    recursive: true,
                    force: true,
                }).catch(() => undefined);
            }
        }
        return {
            status: 'COMMITTED',
            newRevision: nextMeta.recordRevision,
            newPatchId: createdPatch.id,
            optionId: selection.optionId,
            commitRevision: commitOutcome.commitRevision,
            message: commitOutcome.recoveredFromProbe
                ? `提交命令异常但核实提案已更新至记录版本 ${String(nextMeta.recordRevision)}（${commitOutcome.commitRevision.slice(0, 12)}）`
                : `提案已更新至记录版本 ${String(nextMeta.recordRevision)}（补丁 ${createdPatch.patch}）`,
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

            let validated: ModeBValidatedTarget;
            try {
                validated = await validateModeBPreconditions({
                    runtime,
                    id,
                    guard,
                    selection,
                    actor,
                    currentBase,
                    source,
                    allowLocal: false,
                    actionLabel: intent === 'rebase' ? '发起 Rebase' : '发起 Mode B 修订',
                    requireUnresolvedComments: intent === 'revise',
                });
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                const reason =
                    error instanceof ApiError && error.status === 403
                        ? 'CONCURRENCY_MISMATCH'
                        : msg.includes('损坏')
                          ? 'INVALID_CANDIDATE'
                          : msg.includes('并发') || msg.includes('expected')
                            ? 'CONCURRENCY_MISMATCH'
                            : 'STATE_CONFLICT';
                return { status: 'ABORTED', reason, message: msg };
            }

            const { detail, option, patch } = validated;
            const candidate = detail.candidate;
            if (intent === 'rebase') {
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
            if (runtime.vcs.type === 'git' && (await runtime.vcs.hasActiveGitOperation?.())) {
                return {
                    status: 'ABORTED',
                    reason: 'SYNC_FAILED',
                    message:
                        '检测到仓库存在未完成的 Git merge/rebase/cherry-pick/revert 操作，已中止 Mode B',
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
                mode: settings.runner === 'manual' ? 'manual' : 'headless',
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

            const preBranch =
                runtime.vcs.type === 'git'
                    ? ((await runtime.vcs.getCurrentBranch?.()) ?? null)
                    : null;
            const preSvnUrl =
                runtime.vcs.type === 'svn' ? ((await runtime.vcs.getSvnUrl?.()) ?? null) : null;
            const preEntries = new Set(await readdir(candidate.dirPath).catch(() => []));
            const preReviewText =
                (await source?.readReviewText(candidate.month, candidate.slug)) ??
                (await runtime.vcs
                    .readFileAt(currentBase, `.ai-review/${id}/review.md`)
                    .catch(() => null));
            const prePatchBytes = new Map<string, Buffer>();
            for (const oldPatch of candidate.meta.patches) {
                const bytes = await source?.readPatchBytes(
                    candidate.month,
                    candidate.slug,
                    oldPatch.patch,
                );
                if (bytes) prePatchBytes.set(oldPatch.patch, bytes);
            }
            const automatedSnapshot: AutomatedModeBSnapshot = {
                candidateDir: candidate.dirPath,
                relDir: `.ai-review/${id}`,
                preBase: currentBase,
                preBranch,
                preSvnUrl,
                preEntries,
                preReviewText,
                prePatchBytes,
            };

            const runResult = await runAgent({
                kind: settings.runner === 'dsh' ? 'dsh' : 'external',
                settings,
                cwd: runtime.root,
                prompt: fullPrompt,
                log: ctx.log,
                debugLog: ctx.debug,
                timeoutMs: 30 * 60_000,
                label: intent === 'rebase' ? 'Mode B Rebase' : 'Mode B 提案修订',
                signal: ctx.signal,
                ...(host.deps.resolveCredential
                    ? { resolveCredential: host.deps.resolveCredential }
                    : {}),
            });

            if (runResult.processTreeStopped === false) {
                const msg = 'Mode B 执行器退出后未能确认后代进程树已完全停止，已保留现场待人工核验';
                await host.recoveryStore
                    .markRecoveryRequired(runtime.root, {
                        kind: 'commit',
                        reason: 'RESTORE_INCOMPLETE',
                        detail: msg,
                        candidateId: id,
                    })
                    .catch(() => undefined);
                return {
                    status: 'RECOVERY_REQUIRED',
                    reason: 'RESTORE_INCOMPLETE',
                    detail: msg,
                    message: msg,
                };
            }
            const vcsTampered = await checkAutomatedModeBVcsIntact(
                host,
                runtime,
                id,
                automatedSnapshot,
            );
            if (vcsTampered) return vcsTampered;

            if (ctx.signal.aborted || runResult.aborted) {
                const recoveryOutcome = await revertOrRecoverModeB(
                    host,
                    runtime,
                    id,
                    'Mode B 任务取消',
                );
                if (recoveryOutcome) return recoveryOutcome;
                const dirRecovery = await restoreAutomatedModeBCandidateDir(
                    host,
                    runtime,
                    id,
                    automatedSnapshot,
                );
                if (dirRecovery) return dirRecovery;
                return {
                    status: 'ABORTED',
                    reason: 'CANCELLED',
                    message: '任务已取消并已还原业务工作区与问题目录',
                };
            }
            if (!runResult.ok) {
                const recoveryOutcome = await revertOrRecoverModeB(
                    host,
                    runtime,
                    id,
                    'Mode B 执行失败',
                );
                if (recoveryOutcome) return recoveryOutcome;
                const dirRecovery = await restoreAutomatedModeBCandidateDir(
                    host,
                    runtime,
                    id,
                    automatedSnapshot,
                );
                if (dirRecovery) return dirRecovery;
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
                intent,
                assistantText: runResult.assistantText,
                automatedSnapshot,
                revertBusinessBeforeVerify: true,
                log: ctx.log,
            });
        });
    });
}

async function handleModeBStart(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
    intent: 'revise' | 'rebase',
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    const selection = requireSelectionFrom(body);

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    await validateModeBPreconditions({
        runtime,
        id,
        guard,
        selection,
        actor,
        currentBase: null,
        source,
        allowLocal: false,
        actionLabel: intent === 'rebase' ? '启动 Rebase' : '启动提案修订',
        requireUnresolvedComments: intent === 'revise',
    });

    const job = await host.startAiFixJob(runtime, id, guard, selection, intent);
    sendJson(res, 202, { jobId: job.id, job });
}

export function handleAiFix(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    return handleModeBStart(host, req, res, url, 'revise');
}

export function handleRebase(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    return handleModeBStart(host, req, res, url, 'rebase');
}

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
    const blockingAudit = host.auditLifecycle.blockingLeaseFor(runtime.root);
    if (blockingAudit) {
        throw new ApiError(
            409,
            'conflict',
            `仓库审查进行中（${blockingAudit.auditId}），禁止并发执行提案收尾`,
        );
    }
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const { detail } = await validateModeBPreconditions({
        runtime,
        id,
        guard,
        selection,
        actor,
        currentBase: null,
        source,
        allowLocal: true,
        actionLabel: '收尾提案修订',
    });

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
            const currentBase = await runtime.vcs.getCurrentBase();
            if (!currentBase) {
                return {
                    status: 'ABORTED',
                    reason: 'SYNC_FAILED',
                    message: '无法读取当前 VCS 基线，拒绝执行提案收尾',
                };
            }
            return verifyAndCommitModeBProposal({
                host,
                runtime,
                id,
                guard,
                selection,
                actor,
                beforePatchCount: detail.candidate.meta.patches.length,
                targetBase: currentBase,
                intent: 'finalize',
                revertBusinessBeforeVerify: false,
                log: ctx.log,
            });
        });
    });

    sendJson(res, 202, { jobId: job.id, job });
}
