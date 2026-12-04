/**
 * Git 临时索引补丁提交构造与冲突标记检测公共引擎：
 * 由原生 Git 三方合并（approval/merge.ts）与 SVN 外部影子 Git（vcs/shadow-git-ops.ts）共用，
 * 消除约 180 行重复实现并彻底斩断 VCS 层对审批层的反向依赖。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ProcessResult } from '../runtime/shell.js';

/** 检测补丁是否使用 -p1 剥离层（兼容缺少 `diff --git` 头的标准 Unified Diff）。 */
export function detectPatchStrip(patchText: string): '-p1' | '-p0' {
    if (/^diff --git /m.test(patchText)) return '-p1';
    if (/^Index: /m.test(patchText)) return '-p0';
    const rawLines = patchText.replace(/\r\n/g, '\n').split('\n');
    let sawHeader = false;
    let sawAB = false;
    for (const line of rawLines) {
        if (line.startsWith('--- ') || line.startsWith('+++ ')) {
            const raw = line.slice(4).split('\t')[0]?.trim() ?? '';
            if (!raw || raw === '/dev/null') continue;
            sawHeader = true;
            const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
            if (line.startsWith('--- ')) {
                if (!unquoted.startsWith('a/')) return '-p0';
                sawAB = true;
            } else {
                if (!unquoted.startsWith('b/')) return '-p0';
                sawAB = true;
            }
        }
    }
    return sawHeader && sawAB ? '-p1' : '-p0';
}

/** 检出工作区文本中残留的标准 Git 合并冲突标记（含 diff3 及 CRLF 无标签形态）。 */
export function hasConflictMarkers(content: Buffer): boolean {
    if (content.includes(0)) return false;
    const text = content.toString('utf8');
    return /^<{7}(?: [^\r\n]+)?\r?\n[\s\S]*?^={7}\r?\n[\s\S]*?^>{7}(?: [^\r\n]+)?\r?$/m.test(text);
}

export type TempPatchCommitResult =
    | { ok: true; commit: string; treeOid: string }
    | {
          ok: false;
          kind: 'invalid_base_patch' | 'process_tree_not_stopped' | 'unavailable';
          detail: string;
      };

/**
 * 借助临时 `GIT_INDEX_FILE` + `read-tree <base>` + `apply --cached --binary` + `write-tree` + `commit-tree`
 * 基于指定 Base 提交构造临时补丁提交 P_k（零工作区改动、不污染主索引）。
 */
export async function buildTempPatchCommitFromBase(params: {
    gitDir: string;
    baseCommit: string;
    patchBytes: Buffer;
    patchText: string;
    runGit: (
        args: string[],
        opts?: { cwd?: string; env?: Record<string, string> },
    ) => Promise<ProcessResult>;
    describe: (res: ProcessResult) => string;
    tempPrefix?: string;
    commitMessage?: string;
}): Promise<TempPatchCommitResult> {
    const {
        gitDir,
        baseCommit,
        patchBytes,
        patchText,
        runGit,
        describe,
        tempPrefix = 'dcr-temp-patch-',
        commitMessage = 'dsh-review temp patch commit',
    } = params;

    const scratch = await mkdtemp(path.join(tmpdir(), tempPrefix));
    try {
        const tempIndex = path.join(scratch, 'index');
        const tempPatchFile = path.join(scratch, 'reviewed.patch');
        await writeFile(tempPatchFile, patchBytes);

        const tempEnv: Record<string, string> = {
            GIT_DIR: gitDir,
            GIT_INDEX_FILE: tempIndex,
            GIT_AUTHOR_NAME: 'dsh-review',
            GIT_AUTHOR_EMAIL: 'dsh-review@local',
            GIT_COMMITTER_NAME: 'dsh-review',
            GIT_COMMITTER_EMAIL: 'dsh-review@local',
        };

        const readTree = await runGit(['read-tree', baseCommit], { cwd: scratch, env: tempEnv });
        if (readTree.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: '装载临时 Base 索引退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (readTree.code !== 0) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `装载临时 Base 索引失败：${describe(readTree)}`,
            };
        }

        const strip = detectPatchStrip(patchText);
        const applied = await runGit(
            ['apply', '--cached', '--binary', '--whitespace=nowarn', strip, tempPatchFile],
            { cwd: scratch, env: tempEnv },
        );
        if (applied.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: '在临时索引应用补丁退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (applied.aborted || applied.timedOut) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `在临时索引应用补丁超时或中断：${describe(applied)}`,
            };
        }
        if (applied.code !== 0) {
            return {
                ok: false,
                kind: 'invalid_base_patch',
                detail: `补丁在自身声明的基准 ${baseCommit.slice(0, 12)} 上即无法应用：${describe(applied)}`,
            };
        }

        const writeTree = await runGit(['write-tree'], { cwd: scratch, env: tempEnv });
        if (writeTree.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: '写入临时补丁树退出后无法确认进程树完全停止，已保留现场',
            };
        }
        const patchTree = writeTree.stdout.trim();
        if (writeTree.code !== 0 || !patchTree) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `写入临时补丁树失败：${describe(writeTree)}`,
            };
        }

        const commitTree = await runGit(
            ['commit-tree', patchTree, '-p', baseCommit, '-m', commitMessage],
            { cwd: scratch, env: tempEnv },
        );
        if (commitTree.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: '构造临时补丁提交退出后无法确认进程树完全停止，已保留现场',
            };
        }
        const patchCommit = commitTree.stdout.trim();
        if (commitTree.code !== 0 || !patchCommit) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `构造临时补丁提交失败：${describe(commitTree)}`,
            };
        }

        return { ok: true, commit: patchCommit, treeOid: patchTree };
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
            () => undefined,
        );
    }
}
