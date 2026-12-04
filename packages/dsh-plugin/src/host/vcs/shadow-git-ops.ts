/**
 * SVN 外部影子 Git 核心操作模块：
 * - `mergeSvnPatchWithShadowGit`：复用 `buildTempPatchCommitFromBase` 构造临时补丁提交 P_k 并执行三方合并，
 *   提供按归属精确还原句柄（`ShadowGitHandle`）；
 * - `checkSvnPatchViaShadowGit`：只读二进制/重命名补丁预检，返回结构化 `initFailed` 标志；
 * - `exportSvnWorkingTreeDiffViaShadowGit`：零工作副本污染的完整 Unified Diff 导出。
 */

import { existsSync } from 'node:fs';
import { readFile, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import {
    defaultShadowGitConfig,
    isAiReviewPath,
    type ShadowGitConfig,
    type SvnApprovalSource,
} from '@dsh-review/protocol';
import { isProcessTreeNotStoppedError, ProcessTreeNotStoppedError } from '../runtime/errors.js';
import { runProcess, tailLines } from '../runtime/shell.js';
import { buildTempPatchCommitFromBase, hasConflictMarkers } from './git-temp-patch.js';
import {
    checkShadowVolumeGuardrails,
    clearShadowMergeFiles,
    ensureMainBranchSynced,
    openOrCreateShadowRepo,
    type ShadowGitMeta,
} from './shadow-git-repo.js';
import {
    checkPatchInsideShadowScope,
    runShadowGit,
    SHADOW_MAX_OUTPUT,
    validateExternalShadowGitPath,
} from './shadow-git-rules.js';
import { buildSyntheticBaseAndCurrent } from './shadow-git-synthetic.js';
import {
    parseSvnStatusXml,
    readSvnApprovalBinding,
    svnApprovalBinding,
    svnPeg,
} from './svn-xml.js';
import {
    describeProcess,
    normalizeCommitPath,
    svn,
    toRepoRelative,
    VCS_TIMEOUT_MS,
} from './types.js';

export {
    checkSvnPatchViaShadowGit,
    exportSvnWorkingTreeDiffViaShadowGit,
} from './shadow-git-diff.js';

export interface ShadowGitHandle {
    readonly shadowDir: string;
    readonly repoGitDir: string;
    readonly ownedPaths: readonly string[];
    getHead(): Promise<string | null>;
    clearMergeState(): Promise<void>;
    /** 中止合并并仅还原/删除本次尝试归属的业务路径（绝不误删范围外并发草稿）。 */
    restoreOwned(): Promise<void>;
    /** 原生 svn commit 成功后推进影子 Git 主分支并记录新 svnRev 映射。 */
    advanceAfterCommit(newSvnRev: string): Promise<void>;
}

export type SvnShadowMergeResult =
    | { status: 'merged'; changedPaths: string[]; handle: ShadowGitHandle }
    | { status: 'conflict'; conflictPaths: string[]; detail: string; handle: ShadowGitHandle }
    | { status: 'invalid_candidate'; detail: string }
    | { status: 'source_mismatch'; detail: string }
    | { status: 'sync_failed'; detail: string }
    | { status: 'process_tree_not_stopped'; detail: string }
    | { status: 'restore_failed'; detail: string }
    | { status: 'unavailable'; detail: string };

function createShadowHandle(params: {
    shadowDir: string;
    repoGitDir: string;
    metaPath: string;
    svnRoot: string;
    meta: ShadowGitMeta;
    config: ShadowGitConfig;
    ownedPaths: string[];
    existedBefore: ReadonlySet<string>;
    dirsExistedBefore: ReadonlySet<string>;
}): ShadowGitHandle {
    const {
        shadowDir,
        repoGitDir,
        metaPath,
        svnRoot,
        meta,
        config,
        ownedPaths,
        existedBefore,
        dirsExistedBefore,
    } = params;

    const getHead = async (): Promise<string | null> => {
        const res = await runShadowGit(repoGitDir, svnRoot, ['rev-parse', 'HEAD']);
        if (res.processTreeStopped === false) return null;
        return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : null;
    };

    const clearMergeState = async (): Promise<void> => {
        await clearShadowMergeFiles(repoGitDir);
        const sym = await runShadowGit(repoGitDir, svnRoot, [
            'symbolic-ref',
            'HEAD',
            'refs/heads/main',
        ]);
        if (sym.processTreeStopped === false) {
            throw new ProcessTreeNotStoppedError(
                `恢复影子 Git HEAD 符号引用退出后无法确认进程树完全停止，已保留现场：${describeProcess(sym)}`,
            );
        }
        if (sym.code !== 0) {
            throw new Error(`恢复影子 Git HEAD 符号引用失败：${describeProcess(sym)}`);
        }
        if (meta.lastGitHead) {
            const upd = await runShadowGit(repoGitDir, svnRoot, [
                'update-ref',
                'refs/heads/main',
                meta.lastGitHead,
            ]);
            if (upd.processTreeStopped === false) {
                throw new ProcessTreeNotStoppedError(
                    `恢复影子 Git 主分支引用退出后无法确认进程树完全停止，已保留现场：${describeProcess(upd)}`,
                );
            }
            if (upd.code !== 0) {
                throw new Error(`恢复影子 Git 主分支引用失败：${describeProcess(upd)}`);
            }
            const rt = await runShadowGit(repoGitDir, svnRoot, ['read-tree', meta.lastGitHead]);
            if (rt.processTreeStopped === false) {
                throw new ProcessTreeNotStoppedError(
                    `恢复影子 Git 索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(rt)}`,
                );
            }
            if (rt.code !== 0) throw new Error(`恢复影子 Git 索引失败：${describeProcess(rt)}`);
        } else {
            await rm(path.join(repoGitDir, 'index'), { force: true });
        }
    };

    const restoreOwned = async (): Promise<void> => {
        if (existsSync(path.join(repoGitDir, 'MERGE_HEAD'))) {
            const aborted = await runShadowGit(repoGitDir, svnRoot, ['merge', '--abort']);
            if (aborted.processTreeStopped === false) {
                throw new ProcessTreeNotStoppedError(
                    `中止外部影子 Git 合并退出后无法确认进程树完全停止，已保留现场：${describeProcess(aborted)}`,
                );
            }
            if (aborted.code !== 0) {
                throw new Error(`中止外部影子 Git 合并失败：${describeProcess(aborted)}`);
            }
        }
        await clearMergeState();

        const uniqueOwned = [...new Set(ownedPaths.map(toRepoRelative).filter(Boolean))];
        const createdFiles: string[] = [];
        const createdDirs = new Set<string>();
        const existingAncestors = new Set<string>();
        for (const rel of uniqueOwned) {
            if (!existedBefore.has(rel) && existsSync(path.join(svnRoot, rel))) {
                createdFiles.push(rel);
            }
            const parts = rel.split('/');
            for (let i = 1; i < parts.length; i += 1) {
                const dirRel = parts.slice(0, i).join('/');
                if (dirsExistedBefore.has(dirRel)) {
                    existingAncestors.add(dirRel);
                } else if (existsSync(path.join(svnRoot, dirRel))) {
                    createdDirs.add(dirRel);
                }
            }
        }

        const revertTargets = [...new Set([...existingAncestors, ...uniqueOwned])].sort(
            (a, b) => a.split('/').length - b.split('/').length,
        );
        for (const rel of revertTargets) {
            const reverted = await svn(svnRoot, ['revert', '--depth', 'empty', '--', svnPeg(rel)]);
            if (reverted.processTreeStopped === false) {
                throw new ProcessTreeNotStoppedError(
                    `SVN 按归属还原 ${rel} 退出后无法确认进程树完全停止，已保留现场：${describeProcess(reverted)}`,
                );
            }
            if (
                reverted.code !== 0 &&
                !/W155007|W155010|E155007|E155010|is not a working copy|was not found|Skipped/i.test(
                    reverted.stderr,
                )
            ) {
                throw new Error(`SVN 按归属还原 ${rel} 失败：${describeProcess(reverted)}`);
            }
        }

        for (const rel of createdFiles.sort((a, b) => b.split('/').length - a.split('/').length)) {
            await rm(path.join(svnRoot, rel), { force: true });
        }
        for (const relDir of [...createdDirs].sort(
            (a, b) => b.split('/').length - a.split('/').length,
        )) {
            await rmdir(path.join(svnRoot, relDir)).catch(() => undefined);
        }
    };

    const advanceAfterCommit = async (newSvnRev: string): Promise<void> => {
        const synced = await ensureMainBranchSynced({
            repoGitDir,
            metaPath,
            svnRoot,
            meta,
            config,
            currentSvnRev: newSvnRev,
        });
        if (!synced.ok) {
            if (synced.kind === 'process_tree_not_stopped') {
                throw new ProcessTreeNotStoppedError(synced.detail);
            }
            throw new Error(synced.detail);
        }
    };

    return {
        shadowDir,
        repoGitDir,
        ownedPaths,
        getHead,
        clearMergeState,
        restoreOwned,
        advanceAfterCommit,
    };
}

async function resolveShadowMergeCommits(params: {
    repo: Awaited<ReturnType<typeof openOrCreateShadowRepo>>;
    svnRoot: string;
    config: ShadowGitConfig;
    baseRev: string;
    curRev: string;
    approvedPatchPaths: readonly string[];
    sourceBinding: ReturnType<typeof svnApprovalBinding>;
    signal?: AbortSignal;
}): Promise<
    | { ok: true; baseCommit: string; targetHeadCommit: string; usingSynthetic: boolean }
    | { ok: false; result: SvnShadowMergeResult }
> {
    const { repo, svnRoot, config, baseRev, curRev, approvedPatchPaths, sourceBinding, signal } =
        params;
    const mappedBase = repo.meta.revMap[baseRev];
    if (mappedBase) {
        const exists = await runShadowGit(
            repo.repoGitDir,
            svnRoot,
            ['cat-file', '-e', `${mappedBase}^{commit}`],
            { ...(signal ? { signal } : {}) },
        );
        if (exists.processTreeStopped === false) {
            return {
                ok: false,
                result: {
                    status: 'process_tree_not_stopped',
                    detail: `核验影子 Git 基线提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(exists)}`,
                },
            };
        }
        if (exists.code === 0) {
            const synced = await ensureMainBranchSynced({
                repoGitDir: repo.repoGitDir,
                metaPath: repo.metaPath,
                svnRoot,
                meta: repo.meta,
                config,
                currentSvnRev: curRev,
                ...(signal ? { signal } : {}),
            });
            if (!synced.ok) {
                return {
                    ok: false,
                    result:
                        synced.kind === 'process_tree_not_stopped'
                            ? { status: 'process_tree_not_stopped', detail: synced.detail }
                            : synced.kind === 'invalid_candidate'
                              ? { status: 'invalid_candidate', detail: synced.detail }
                              : { status: 'unavailable', detail: synced.detail },
                };
            }
            const isAnc = await runShadowGit(
                repo.repoGitDir,
                svnRoot,
                ['merge-base', '--is-ancestor', mappedBase, synced.head],
                { ...(signal ? { signal } : {}) },
            );
            if (isAnc.processTreeStopped === false) {
                return {
                    ok: false,
                    result: {
                        status: 'process_tree_not_stopped',
                        detail: `核验影子 Git 祖先链退出后无法确认进程树完全停止，已保留现场：${describeProcess(isAnc)}`,
                    },
                };
            }
            if (isAnc.code === 0) {
                return {
                    ok: true,
                    baseCommit: mappedBase,
                    targetHeadCommit: synced.head,
                    usingSynthetic: false,
                };
            }
        }
    }

    if (!sourceBinding) {
        return {
            ok: false,
            result: {
                status: 'source_mismatch',
                detail: '影子 Git 缺少该基准映射且补丁未记录可核验的 svn_approval_source',
            },
        };
    }
    const synthetic = await buildSyntheticBaseAndCurrent({
        repoGitDir: repo.repoGitDir,
        svnRoot,
        baseRevision: baseRev,
        currentSvnRev: curRev,
        approvedPatchPaths,
        ...(signal ? { signal } : {}),
    });
    if (!synthetic.ok) {
        return {
            ok: false,
            result:
                synthetic.kind === 'process_tree_not_stopped'
                    ? { status: 'process_tree_not_stopped', detail: synthetic.detail }
                    : synthetic.kind === 'invalid_candidate'
                      ? { status: 'invalid_candidate', detail: synthetic.detail }
                      : synthetic.kind === 'sync_failed'
                        ? { status: 'sync_failed', detail: synthetic.detail }
                        : { status: 'unavailable', detail: synthetic.detail },
        };
    }
    return {
        ok: true,
        baseCommit: synthetic.baseCommit,
        targetHeadCommit: synthetic.currentCommit,
        usingSynthetic: true,
    };
}

async function verifyAndFinalizeShadowMerge(params: {
    repoGitDir: string;
    svnRoot: string;
    allowedSet: ReadonlySet<string>;
    mergeRes: Awaited<ReturnType<typeof runShadowGit>>;
    handle: ReturnType<typeof createShadowHandle>;
    signal?: AbortSignal;
}): Promise<SvnShadowMergeResult> {
    const { repoGitDir, svnRoot, allowedSet, mergeRes, handle, signal } = params;

    // I19：严禁吞掉按归属还原异常，还原失败或进程树未停均须明确上抛以转入 RECOVERY_REQUIRED。
    const tryRestoreOwned = async (): Promise<
        | { ok: true }
        | { ok: false; kind: 'process_tree_not_stopped' | 'restore_failed'; detail: string }
    > => {
        try {
            await handle.restoreOwned();
            return { ok: true };
        } catch (error) {
            if (isProcessTreeNotStoppedError(error)) {
                return { ok: false, kind: 'process_tree_not_stopped', detail: error.message };
            }
            return {
                ok: false,
                kind: 'restore_failed',
                detail: `SVN 影子 Git 按归属还原失败，已保留现场：${error instanceof Error ? error.message : String(error)}`,
            };
        }
    };

    if (mergeRes.aborted || mergeRes.timedOut) {
        const restored = await tryRestoreOwned();
        if (!restored.ok) return { status: restored.kind, detail: restored.detail };
        return {
            status: 'unavailable',
            detail: `SVN 影子 Git 三方合并中断或超时：${describeProcess(mergeRes)}`,
        };
    }

    if (mergeRes.code === 0) {
        const diffRes = await runShadowGit(
            repoGitDir,
            svnRoot,
            ['diff', '--cached', '--name-only', '-z'],
            { ...(signal ? { signal } : {}) },
        );
        if (diffRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `读取影子 Git 合并结果差异退出后无法确认进程树完全停止，已保留现场：${describeProcess(diffRes)}`,
            };
        }
        if (diffRes.code !== 0 || diffRes.truncated) {
            const restored = await tryRestoreOwned();
            if (!restored.ok) return { status: restored.kind, detail: restored.detail };
            return {
                status: 'unavailable',
                detail: `无法读取影子 Git 合并结果差异：${describeProcess(diffRes)}`,
            };
        }
        const changedPaths = diffRes.stdout
            .split('\0')
            .map((s) => toRepoRelative(s))
            .filter(Boolean);
        if (changedPaths.length === 0) {
            const restored = await tryRestoreOwned();
            if (!restored.ok) return { status: restored.kind, detail: restored.detail };
            return {
                status: 'conflict',
                conflictPaths: [],
                detail: '三方合并结果为空（补丁改动可能已在当前 SVN 基线生效）',
                handle,
            };
        }
        const outOfScope = changedPaths.filter((p) => !allowedSet.has(p) || isAiReviewPath(p));
        if (outOfScope.length > 0) {
            const restored = await tryRestoreOwned();
            if (!restored.ok) return { status: restored.kind, detail: restored.detail };
            if (outOfScope.some((p) => isAiReviewPath(p))) {
                return {
                    status: 'restore_failed',
                    detail: `SVN 影子 Git 合并触及禁止路径（${outOfScope.join(', ')}），无法按归属确认完整还原，已保留现场`,
                };
            }
            const statusCheck = await svn(
                svnRoot,
                ['status', '--xml', '--ignore-externals', '--', '.'],
                { ...(signal ? { signal } : {}) },
            );
            if (statusCheck.processTreeStopped === false) {
                return {
                    status: 'process_tree_not_stopped',
                    detail: `核验 SVN 范围外路径还原状态退出后无法确认进程树完全停止，已保留现场：${describeProcess(statusCheck)}`,
                };
            }
            const outOfScopeSet = new Set(outOfScope);
            const hasRemainingOutOfScope =
                statusCheck.code !== 0 ||
                statusCheck.truncated ||
                !/<\/status>\s*$/.test(statusCheck.stdout) ||
                parseSvnStatusXml(statusCheck.stdout).some((entry) =>
                    outOfScopeSet.has(normalizeCommitPath(svnRoot, entry.path)),
                );
            if (hasRemainingOutOfScope) {
                return {
                    status: 'restore_failed',
                    detail: `SVN 影子 Git 合并产生范围外脏路径且未能确认完整还原：${outOfScope.join(', ')}`,
                };
            }
            return {
                status: 'unavailable',
                detail: `SVN 影子 Git 合并产生范围外改动：${outOfScope.join(', ')}`,
            };
        }
        for (const rel of changedPaths) {
            const abs = path.join(svnRoot, rel);
            if (!existsSync(abs)) continue;
            const buf = await readFile(abs).catch(() => null);
            if (buf && hasConflictMarkers(buf)) {
                return {
                    status: 'conflict',
                    conflictPaths: [rel],
                    detail: `合并结果残留冲突标记：${rel}`,
                    handle,
                };
            }
        }
        try {
            await handle.clearMergeState();
        } catch (error) {
            if (isProcessTreeNotStoppedError(error)) {
                return { status: 'process_tree_not_stopped', detail: error.message };
            }
            return {
                status: 'restore_failed',
                detail: `清理 SVN 影子 Git 合并态失败，已保留现场：${error instanceof Error ? error.message : String(error)}`,
            };
        }
        return { status: 'merged', changedPaths, handle };
    }

    const unmergedRes = await runShadowGit(repoGitDir, svnRoot, ['ls-files', '-u', '-z'], {
        ...(signal ? { signal } : {}),
    });
    if (unmergedRes.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: `读取影子 Git 冲突列表退出后无法确认进程树完全停止，已保留现场：${describeProcess(unmergedRes)}`,
        };
    }
    const conflictPaths = [
        ...new Set(
            unmergedRes.stdout
                .split('\0')
                .map((record) => {
                    const tab = record.indexOf('\t');
                    return tab >= 0 ? toRepoRelative(record.slice(tab + 1)) : '';
                })
                .filter(Boolean),
        ),
    ];
    if (conflictPaths.length > 0) {
        return {
            status: 'conflict',
            conflictPaths,
            detail: tailLines(describeProcess(mergeRes), 80),
            handle,
        };
    }
    const restored = await tryRestoreOwned();
    if (!restored.ok) return { status: restored.kind, detail: restored.detail };
    return {
        status: 'unavailable',
        detail: `SVN 影子 Git 三方合并失败：${tailLines(describeProcess(mergeRes), 80)}`,
    };
}

/**
 * 原生 SVN 外部纯元数据影子 Git 三方合并（AC-APPROVE-MERGE-01）：
 * 1. 校验外部隔离路径、白名单、体积护栏与 `svn_approval_source`；
 * 2. 命中 `revMap` 则走常规增量同步，缺失则按需经 `svn cat` 构建合成 Base → Current；
 * 3. 复用 `buildTempPatchCommitFromBase` 构造临时补丁提交 P_k 并核验变更范围；
 * 4. 执行三方合并并在干净合并时核验范围与冲突标记、清理 `MERGE_HEAD`。
 */
export async function mergeSvnPatchWithShadowGit(params: {
    svnRoot: string;
    shadowGitRoot?: string;
    config?: ShadowGitConfig;
    baseRevision: string;
    preSvnRev: string;
    patchBytes: Buffer;
    patchText: string;
    approvedPatchPaths: readonly string[];
    svnApprovalSource?: SvnApprovalSource;
    signal?: AbortSignal;
}): Promise<SvnShadowMergeResult> {
    const {
        svnRoot,
        shadowGitRoot,
        baseRevision,
        preSvnRev,
        patchBytes,
        patchText,
        approvedPatchPaths,
        svnApprovalSource,
        signal,
    } = params;

    const baseRev = baseRevision.trim();
    const curRev = preSvnRev.trim();
    if (!/^\d+$/.test(baseRev) || !/^\d+$/.test(curRev)) {
        return {
            status: 'source_mismatch',
            detail: `无效的 SVN 基线版本号（base=${baseRev}，current=${curRev}）`,
        };
    }
    if (Number(baseRev) > Number(curRev)) {
        return {
            status: 'source_mismatch',
            detail: `补丁基准 r${baseRev} 高于当前 SVN 工作副本基线 r${curRev}`,
        };
    }

    let binding: Awaited<ReturnType<typeof readSvnApprovalBinding>>;
    try {
        binding = await readSvnApprovalBinding(svnRoot, signal);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isProcessTreeNotStoppedError(error) || message.includes('进程树未确认停止')) {
            return { status: 'process_tree_not_stopped', detail: message };
        }
        return { status: 'sync_failed', detail: '无法读取当前 SVN 工作副本的仓库 UUID 与相对 URL' };
    }
    if (!binding) {
        return { status: 'sync_failed', detail: '无法读取当前 SVN 工作副本的仓库 UUID 与相对 URL' };
    }
    const sourceBinding = svnApprovalBinding(svnApprovalSource);
    if (
        sourceBinding &&
        (sourceBinding.uuid !== binding.uuid || sourceBinding.relativeUrl !== binding.relativeUrl)
    ) {
        return {
            status: 'source_mismatch',
            detail: `补丁 svn_approval_source（${sourceBinding.relativeUrl}）与当前 SVN 工作副本（${binding.relativeUrl}）不一致`,
        };
    }

    const config = params.config ?? defaultShadowGitConfig();
    const pathGuard = await validateExternalShadowGitPath(svnRoot, shadowGitRoot);
    if (!pathGuard.ok) {
        return { status: 'invalid_candidate', detail: pathGuard.detail };
    }

    let repo: Awaited<ReturnType<typeof openOrCreateShadowRepo>>;
    try {
        repo = await openOrCreateShadowRepo({
            svnRoot,
            ...(shadowGitRoot ? { shadowGitRoot } : {}),
            config,
            binding,
            ...(signal ? { signal } : {}),
        });
    } catch (error) {
        if (isProcessTreeNotStoppedError(error)) {
            return { status: 'process_tree_not_stopped', detail: error.message };
        }
        return {
            status: 'unavailable',
            detail: error instanceof Error ? error.message : String(error),
        };
    }

    const scopeCheck = await checkPatchInsideShadowScope(
        repo.repoGitDir,
        svnRoot,
        config,
        approvedPatchPaths,
        signal,
    );
    if (!scopeCheck.ok) {
        return scopeCheck.processTreeNotStopped
            ? { status: 'process_tree_not_stopped', detail: scopeCheck.detail }
            : { status: 'invalid_candidate', detail: scopeCheck.detail };
    }

    if (repo.meta.lastGitHead === null || repo.configChanged) {
        const guardrail = await checkShadowVolumeGuardrails(
            repo.repoGitDir,
            svnRoot,
            config,
            signal,
        );
        if (!guardrail.ok) {
            return guardrail.processTreeNotStopped
                ? { status: 'process_tree_not_stopped', detail: guardrail.detail }
                : { status: 'invalid_candidate', detail: guardrail.detail };
        }
    }

    const resolvedCommits = await resolveShadowMergeCommits({
        repo,
        svnRoot,
        config,
        baseRev,
        curRev,
        approvedPatchPaths,
        sourceBinding,
        ...(signal ? { signal } : {}),
    });
    if (!resolvedCommits.ok) return resolvedCommits.result;
    const { baseCommit, targetHeadCommit, usingSynthetic } = resolvedCommits;

    const normalizedApproved = [...new Set(approvedPatchPaths.map(toRepoRelative).filter(Boolean))];
    const existedBefore = new Set<string>();
    const dirsExistedBefore = new Set<string>();
    for (const rel of normalizedApproved) {
        if (existsSync(path.join(svnRoot, rel))) existedBefore.add(rel);
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i += 1) {
            const dirRel = parts.slice(0, i).join('/');
            if (existsSync(path.join(svnRoot, dirRel))) dirsExistedBefore.add(dirRel);
        }
    }

    const tempPatch = await buildTempPatchCommitFromBase({
        gitDir: repo.repoGitDir,
        baseCommit,
        patchBytes,
        patchText,
        tempPrefix: 'dcr-svn-shadow-pk-',
        commitMessage: 'dsh-review svn shadow temp patch',
        describe: (res) => tailLines(describeProcess(res), 40),
        runGit: (args, opts) =>
            runProcess(
                'git',
                [
                    '--no-optional-locks',
                    '-c',
                    'core.quotepath=false',
                    '-c',
                    'color.ui=false',
                    ...args,
                ],
                {
                    cwd: opts?.cwd ?? svnRoot,
                    timeoutMs: VCS_TIMEOUT_MS,
                    maxBytes: SHADOW_MAX_OUTPUT,
                    env: {
                        GIT_CONFIG_NOSYSTEM: '1',
                        GIT_CONFIG_GLOBAL: path.join(repo.repoGitDir, 'dsh-no-global-config'),
                        LC_ALL: 'C',
                        ...(opts?.env ?? {}),
                    },
                    killTreeOnExit: true,
                    ...(signal ? { signal } : {}),
                },
            ),
    });
    if (!tempPatch.ok) {
        if (tempPatch.kind === 'process_tree_not_stopped') {
            return { status: 'process_tree_not_stopped', detail: tempPatch.detail };
        }
        if (tempPatch.kind === 'invalid_base_patch') {
            return {
                status: 'invalid_candidate',
                detail: `补丁无法在其声明的 SVN Base(r${baseRev}) 上严格应用：${tempPatch.detail}`,
            };
        }
        return { status: 'unavailable', detail: tempPatch.detail };
    }

    const allowedSet = new Set(normalizedApproved);
    const diffTree = await runShadowGit(
        repo.repoGitDir,
        svnRoot,
        ['diff-tree', '-r', '--name-only', '-z', baseCommit, tempPatch.treeOid],
        { ...(signal ? { signal } : {}) },
    );
    if (diffTree.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: `核对影子补丁树差异退出后无法确认进程树完全停止，已保留现场：${describeProcess(diffTree)}`,
        };
    }
    const pkChanged = diffTree.stdout
        .split('\0')
        .map((s) => toRepoRelative(s))
        .filter(Boolean);
    if (
        diffTree.code !== 0 ||
        pkChanged.length === 0 ||
        pkChanged.some((p) => !allowedSet.has(p) || isAiReviewPath(p))
    ) {
        return {
            status: 'invalid_candidate',
            detail: `补丁在 SVN Base 上产生的变更为空或超出获批补丁范围：${pkChanged.join(', ') || '(空)'}`,
        };
    }

    await clearShadowMergeFiles(repo.repoGitDir).catch(() => undefined);
    if (usingSynthetic) {
        const updHead = await runShadowGit(
            repo.repoGitDir,
            svnRoot,
            ['update-ref', '--no-deref', 'HEAD', targetHeadCommit],
            { ...(signal ? { signal } : {}) },
        );
        if (updHead.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `切换影子 Git 合成基线 HEAD 退出后无法确认进程树完全停止，已保留现场：${describeProcess(updHead)}`,
            };
        }
        if (updHead.code !== 0) {
            return {
                status: 'unavailable',
                detail: `切换影子 Git 合成基线 HEAD 失败：${describeProcess(updHead)}`,
            };
        }
        const rtCur = await runShadowGit(
            repo.repoGitDir,
            svnRoot,
            ['read-tree', targetHeadCommit],
            {
                ...(signal ? { signal } : {}),
            },
        );
        if (rtCur.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `加载影子 Git 合成基线索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(rtCur)}`,
            };
        }
        if (rtCur.code !== 0) {
            return {
                status: 'unavailable',
                detail: `加载影子 Git 合成基线索引失败：${describeProcess(rtCur)}`,
            };
        }
    }

    const mergeRes = await runShadowGit(
        repo.repoGitDir,
        svnRoot,
        ['-c', 'rerere.enabled=false', 'merge', '--no-commit', '--no-ff', tempPatch.commit],
        { ...(signal ? { signal } : {}) },
    );
    if (mergeRes.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: 'SVN 影子 Git 三方合并退出后未能确认进程树完全停止，已保留现场',
        };
    }

    const handle = createShadowHandle({
        shadowDir: repo.shadowDir,
        repoGitDir: repo.repoGitDir,
        metaPath: repo.metaPath,
        svnRoot,
        meta: repo.meta,
        config,
        ownedPaths: normalizedApproved,
        existedBefore,
        dirsExistedBefore,
    });

    return verifyAndFinalizeShadowMerge({
        repoGitDir: repo.repoGitDir,
        svnRoot,
        allowedSet,
        mergeRes,
        handle,
        ...(signal ? { signal } : {}),
    });
}
