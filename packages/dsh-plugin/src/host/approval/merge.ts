/**
 * 批准阶段基于 Base 的原生 Git 三方合并引擎（AC-APPROVE-MERGE-01）：
 * - 复用 vcs/git-temp-patch.ts 公共临时索引构造器与冲突标记检测；
 * - 干净合并后强制断言 MERGE_HEAD 已移除，防止残留双父合并状态进入后续提交。
 */

import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { isAiReviewPath } from '../domain/patch.js';
import { runProcess, tailLines } from '../runtime/shell.js';
import {
    buildTempPatchCommitFromBase,
    detectPatchStrip,
    hasConflictMarkers,
} from '../vcs/git-temp-patch.js';
import {
    describeProcess,
    parseGitPorcelainZ,
    toRepoRelative,
    VCS_TIMEOUT_MS,
} from '../vcs/types.js';

export { detectPatchStrip, hasConflictMarkers };

const MAX_OUTPUT = 8 * 1024 * 1024;

export type GitBaseMergeResult =
    | { status: 'merged'; changedPaths: string[] }
    | { status: 'conflict'; conflictPaths: string[]; detail: string }
    | { status: 'non_ancestor'; detail: string }
    | { status: 'invalid_base_patch'; detail: string }
    | { status: 'process_tree_not_stopped'; detail: string }
    | { status: 'unavailable'; detail: string };

export async function gitMergePatchFromBase(params: {
    root: string;
    baseRevision: string;
    preHead: string;
    patchBytes: Buffer;
    patchText: string;
    approvedPatchPaths: readonly string[];
    signal?: AbortSignal;
}): Promise<GitBaseMergeResult> {
    const { root, baseRevision, preHead, patchBytes, patchText, approvedPatchPaths, signal } =
        params;
    const base = baseRevision.trim();
    const head = preHead.trim();
    if (!/^[0-9a-f]{4,64}$/i.test(base) || !/^[0-9a-f]{4,64}$/i.test(head)) {
        return {
            status: 'non_ancestor',
            detail: `无效的 Git 基线标识（base=${base}，head=${head}）`,
        };
    }

    const timeout = AbortSignal.timeout(VCS_TIMEOUT_MS);
    const opSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const runGit = (args: string[], opts?: { cwd?: string; env?: Record<string, string> }) =>
        runProcess(
            'git',
            ['--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args],
            {
                cwd: opts?.cwd ?? root,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: MAX_OUTPUT,
                env: { LC_ALL: 'C', ...(opts?.env ?? {}) },
                killTreeOnExit: true,
                signal: opSignal,
            },
        );

    const ancestor = await runGit(['merge-base', '--is-ancestor', base, head]);
    if (ancestor.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: '核验 Base 祖先链退出后无法确认进程树完全停止，已保留现场',
        };
    }
    if (ancestor.aborted || ancestor.timedOut) {
        return {
            status: 'unavailable',
            detail: `核验 Base 祖先链中断或超时：${describeProcess(ancestor)}`,
        };
    }
    if (ancestor.code !== 0) {
        return {
            status: 'non_ancestor',
            detail: `补丁基准 ${base.slice(0, 12)} 不是当前基线 ${head.slice(0, 12)} 的祖先（或受浅克隆限制不可达）`,
        };
    }

    const gitDirRes = await runGit(['rev-parse', '--git-dir']);
    if (gitDirRes.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: '定位 Git 目录退出后无法确认进程树完全停止，已保留现场',
        };
    }
    if (gitDirRes.code !== 0 || !gitDirRes.stdout.trim()) {
        return {
            status: 'unavailable',
            detail: `无法定位 Git 目录：${describeProcess(gitDirRes)}`,
        };
    }
    const gitDir = path.resolve(root, gitDirRes.stdout.trim());

    const tempCommit = await buildTempPatchCommitFromBase({
        gitDir,
        baseCommit: base,
        patchBytes,
        patchText,
        runGit,
        describe: (res) => tailLines(describeProcess(res), 40),
        tempPrefix: 'dcr-git-base-merge-',
    });
    if (!tempCommit.ok) {
        return { status: tempCommit.kind, detail: tempCommit.detail };
    }

    const diffTree = await runGit([
        'diff-tree',
        '-r',
        '--name-only',
        '-z',
        base,
        tempCommit.treeOid,
    ]);
    if (diffTree.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: '核对临时补丁树差异退出后无法确认进程树完全停止，已保留现场',
        };
    }
    if (diffTree.code !== 0) {
        return {
            status: 'unavailable',
            detail: `无法核对临时补丁树差异：${describeProcess(diffTree)}`,
        };
    }
    const allowedSet = new Set(approvedPatchPaths.map(toRepoRelative));
    const pkChanged = diffTree.stdout
        .split('\0')
        .map((s) => toRepoRelative(s))
        .filter(Boolean);
    if (pkChanged.length === 0 || pkChanged.some((p) => !allowedSet.has(p) || isAiReviewPath(p))) {
        return {
            status: 'invalid_base_patch',
            detail: `补丁在 Base 上产生的变更集为空或超出获批补丁范围：${pkChanged.join(', ') || '(空)'}`,
        };
    }

    // 禁用 rerere 防止旧冲突缓存绕过冲突检测与门禁；开启进程树清理确保超时/取消后无后台残留。
    const mergeRes = await runProcess(
        'git',
        [
            '--no-optional-locks',
            '-c',
            'core.quotepath=false',
            '-c',
            'color.ui=false',
            '-c',
            'rerere.enabled=false',
            'merge',
            '--no-commit',
            '--no-ff',
            tempCommit.commit,
        ],
        {
            cwd: root,
            timeoutMs: VCS_TIMEOUT_MS,
            maxBytes: MAX_OUTPUT,
            env: { LC_ALL: 'C' },
            killTreeOnExit: true,
            signal: opSignal,
        },
    );
    if (mergeRes.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: 'Git 原生三方合并退出后无法确认进程树完全停止，已保留现场',
        };
    }
    if (mergeRes.aborted || mergeRes.timedOut) {
        return {
            status: 'unavailable',
            detail: `Git 原生三方合并中断或超时：${describeProcess(mergeRes)}`,
        };
    }

    if (mergeRes.code === 0) {
        const statusRes = await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
        if (statusRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: '合并后读取工作区状态退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (statusRes.code !== 0 || statusRes.truncated) {
            return {
                status: 'unavailable',
                detail: `合并后无法读取完整工作区状态：${describeProcess(statusRes)}`,
            };
        }
        const allChanged = parseGitPorcelainZ(statusRes.stdout);
        if (allChanged.some(isAiReviewPath)) {
            return { status: 'unavailable', detail: '三方合并意外触及 .ai-review/ 路径' };
        }
        const changedPaths = allChanged.filter((p) => !isAiReviewPath(p));
        if (changedPaths.length === 0) {
            return {
                status: 'conflict',
                conflictPaths: [],
                detail: '三方合并结果为空（补丁改动可能已在当前基线生效）',
            };
        }
        const outOfScope = changedPaths.filter((p) => !allowedSet.has(p));
        if (outOfScope.length > 0) {
            return {
                status: 'unavailable',
                detail: `三方合并产生范围外文件修改：${outOfScope.join(', ')}`,
            };
        }
        for (const rel of changedPaths) {
            const abs = path.join(root, rel);
            if (!existsSync(abs)) continue;
            const buf = await readFile(abs).catch(() => null);
            if (buf && hasConflictMarkers(buf)) {
                return {
                    status: 'conflict',
                    conflictPaths: [rel],
                    detail: `合并结果残留冲突标记：${rel}`,
                };
            }
        }

        // 清理 MERGE_HEAD / MERGE_MSG / MERGE_MODE 并断言 MERGE_HEAD 已移除，保证后续落地提交为单父线性历史。
        const markerPaths = await runGit([
            'rev-parse',
            '--git-path',
            'MERGE_HEAD',
            '--git-path',
            'MERGE_MSG',
            '--git-path',
            'MERGE_MODE',
        ]);
        if (markerPaths.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: '清理合并状态路径查询退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (markerPaths.code !== 0) {
            return {
                status: 'unavailable',
                detail: `无法定位 Git 合并标记路径：${describeProcess(markerPaths)}`,
            };
        }
        const resolvedMarkers = markerPaths.stdout
            .trimEnd()
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((rel) => path.resolve(root, rel));
        for (const markerAbs of resolvedMarkers) {
            await rm(markerAbs, { force: true }).catch(() => undefined);
        }
        const mergeHeadAbs = resolvedMarkers[0];
        if (mergeHeadAbs && existsSync(mergeHeadAbs)) {
            return {
                status: 'unavailable',
                detail: `清理 Git MERGE_HEAD 失败，仓库仍处于合并态：${mergeHeadAbs}`,
            };
        }
        return { status: 'merged', changedPaths };
    }

    const unmergedRes = await runGit(['ls-files', '-u', '-z']);
    if (unmergedRes.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: '读取冲突索引退出后无法确认进程树完全停止，已保留现场',
        };
    }
    if (unmergedRes.code !== 0 || unmergedRes.truncated) {
        return {
            status: 'unavailable',
            detail: `读取合并冲突索引失败：${unmergedRes.truncated ? '输出超过 8 MiB 上限被截断' : tailLines(describeProcess(unmergedRes), 80)}`,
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
        };
    }
    return {
        status: 'unavailable',
        detail: `Git 三方合并未完成且未检出标准冲突标记：${tailLines(describeProcess(mergeRes), 80)}`,
    };
}
