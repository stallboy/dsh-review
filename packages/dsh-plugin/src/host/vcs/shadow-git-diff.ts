/**
 * SVN 外部影子 Git 只读预检与完整工作区 Diff 导出模块（I12 / I19 / AC-REPAIR-ASSIST）：
 * - `checkSvnPatchViaShadowGit`：只读二进制/重命名补丁预检，返回结构化 `initFailed` 标志；
 * - `exportSvnWorkingTreeDiffViaShadowGit`：零工作副本污染的完整 Unified Diff 导出。
 */

import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isAiReviewPath, isRepoRelativePath } from '@dsh-review/protocol';
import { hasSymlinkEscape } from '../runtime/paths.js';
import { runProcess, runProcessBuffer, tailLines } from '../runtime/shell.js';
import { detectPatchStrip } from './git-temp-patch.js';
import { SHADOW_MAX_OUTPUT } from './shadow-git-rules.js';
import {
    buildTreeFromEntries,
    hashBufferToGitBlob,
    readSvnFileProperties,
    type SyntheticTreeEntry,
} from './shadow-git-synthetic.js';
import { isSvnNotFoundStderr, joinSvnUrl, parseSvnStatusXml, svnPeg } from './svn-xml.js';
import {
    describeProcess,
    normalizeCommitPath,
    svn,
    svnLocaleEnv,
    VCS_TIMEOUT_MS,
} from './types.js';

/**
 * 供 SVN 只读预检（支持二进制与重命名补丁）：在隔离临时 bare repo 上携带 `--git-dir` + `--work-tree`
 * 执行只读 `git apply --check --binary`，物理无视工作副本内或上层目录可能并存的 `.git/`。
 */
export async function checkSvnPatchViaShadowGit(params: {
    svnRoot: string;
    patchPath: string;
    patchText: string;
    signal?: AbortSignal;
}): Promise<{ ok: boolean; conflict: boolean; initFailed?: boolean; message: string }> {
    const { svnRoot, patchPath, patchText, signal } = params;
    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-svn-check-'));
    try {
        const tmpGitDir = path.join(scratch, 'repo.git');
        const noConfig = path.join(scratch, 'no-config');
        const init = await runProcess('git', ['init', '--bare', '-q', tmpGitDir], {
            cwd: scratch,
            timeoutMs: VCS_TIMEOUT_MS,
            env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noConfig, LC_ALL: 'C' },
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        });
        if (init.processTreeStopped === false) {
            return {
                ok: false,
                conflict: false,
                message: `初始化隔离补丁预检环境退出后无法确认进程树完全停止：${describeProcess(init)}`,
            };
        }
        if (init.code !== 0) {
            return {
                ok: false,
                conflict: false,
                initFailed: true,
                message: `无法初始化隔离补丁预检环境：${describeProcess(init)}`,
            };
        }
        const strip = detectPatchStrip(patchText);
        const res = await runProcess(
            'git',
            [
                '--no-optional-locks',
                `--git-dir=${tmpGitDir}`,
                `--work-tree=${svnRoot}`,
                '-c',
                'core.bare=false',
                '-c',
                'core.autocrlf=false',
                '-c',
                'core.excludesFile=',
                '-c',
                'apply.whitespace=nowarn',
                'apply',
                '--check',
                strip,
                '--binary',
                '--',
                patchPath,
            ],
            {
                cwd: svnRoot,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: SHADOW_MAX_OUTPUT,
                env: {
                    GIT_DIR: tmpGitDir,
                    GIT_WORK_TREE: svnRoot,
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_CONFIG_GLOBAL: noConfig,
                    GIT_ATTR_NOSYSTEM: '1',
                    LC_ALL: 'C',
                },
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (res.processTreeStopped === false) {
            return {
                ok: false,
                conflict: false,
                message: `隔离补丁只读预检退出后无法确认进程树完全停止：${describeProcess(res)}`,
            };
        }
        if (res.code === 0) {
            return {
                ok: true,
                conflict: false,
                message: '补丁已通过隔离只读二进制/重命名应用预检',
            };
        }
        return {
            ok: false,
            conflict: res.code !== null && !res.timedOut && !res.aborted,
            message: tailLines(describeProcess(res), 80),
        };
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
            () => undefined,
        );
    }
}

const SVN_DIFF_IGNORED_SEGMENTS = new Set(['.svn', '.git', '.ai-review', '.tmp', 'node_modules']);

async function expandSvnDiffTargets(
    svnRoot: string,
    relPaths: readonly string[],
    signal?: AbortSignal,
): Promise<string[]> {
    const collected = new Set<string>();
    const statusCandidates: string[] = [];

    const walkDisk = async (rel: string): Promise<void> => {
        if (signal?.aborted) throw new Error('导出 SVN 工作区 diff 已取消');
        if (!isRepoRelativePath(rel) || isAiReviewPath(rel)) {
            throw new Error(`导出 SVN 工作区 diff 包含非法或禁止路径：${rel}`);
        }
        const abs = path.join(svnRoot, rel);
        const st = await lstat(abs).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
            throw error;
        });
        if (!st) {
            collected.add(rel);
            statusCandidates.push(rel);
            return;
        }
        if (st.isSymbolicLink()) {
            throw new Error(`导出 SVN 工作区 diff 禁止包含符号链接：${rel}`);
        }
        if (st.isFile()) {
            collected.add(rel);
            return;
        }
        if (!st.isDirectory()) return;
        statusCandidates.push(rel);
        const entries = (await readdir(abs)).sort();
        for (const name of entries) {
            if (SVN_DIFF_IGNORED_SEGMENTS.has(name.toLowerCase())) continue;
            await walkDisk(`${rel}/${name}`);
        }
    };

    for (const rel of relPaths) {
        await walkDisk(rel);
    }

    for (const candidate of [...new Set(statusCandidates)]) {
        const status = await svn(
            svnRoot,
            ['status', '--xml', '--verbose', '--ignore-externals', '--', svnPeg(candidate)],
            { ...(signal ? { signal } : {}) },
        );
        if (status.processTreeStopped === false) {
            throw new Error(
                `核对 SVN 工作区状态退出后无法确认进程树完全停止：${describeProcess(status)}`,
            );
        }
        if (status.code !== 0 || status.truncated || !/<\/status>\s*$/.test(status.stdout)) {
            continue;
        }
        for (const entry of parseSvnStatusXml(status.stdout)) {
            const rel = normalizeCommitPath(svnRoot, entry.path);
            if (!rel || !isRepoRelativePath(rel) || isAiReviewPath(rel)) continue;
            if (rel !== candidate && !rel.startsWith(`${candidate}/`)) continue;
            const st = await lstat(path.join(svnRoot, rel)).catch(() => null);
            if (st?.isDirectory()) continue;
            collected.add(rel);
        }
    }

    return [...collected].sort();
}

/**
 * 经隔离外部影子 Git 导出 SVN 工作区完整 Unified Diff（I12 / I19 / AC-REPAIR-ASSIST）：
 * 原生覆盖文本修改、新增未追踪文件、已调度/未调度（`!`）删除、重命名头部（`-M`）与二进制差异（`--binary`）。
 */
export async function exportSvnWorkingTreeDiffViaShadowGit(params: {
    svnRoot: string;
    baseRevision?: string;
    paths: readonly string[];
    signal?: AbortSignal;
}): Promise<string> {
    const { svnRoot, baseRevision, paths, signal } = params;
    const relInputs = [
        ...new Set(
            paths
                .map((item) => normalizeCommitPath(svnRoot, item))
                .filter((item) => item.length > 0),
        ),
    ];
    if (relInputs.length === 0) return '';

    const expandedFiles = await expandSvnDiffTargets(svnRoot, relInputs, signal);
    if (expandedFiles.length === 0) return '';
    if (await hasSymlinkEscape(svnRoot, expandedFiles)) {
        throw new Error('导出 SVN 工作区 diff 检测到符号链接或目录逃逸');
    }

    const trimmedBase = baseRevision?.trim() ?? '';
    const useExplicitRev = /^\d+$/.test(trimmedBase);
    let remoteBaseUrl: string | null = null;
    if (useExplicitRev) {
        const curRevRes = await svn(svnRoot, ['info', '--show-item', 'revision', '--', '.'], {
            ...(signal ? { signal } : {}),
        });
        if (curRevRes.processTreeStopped === false) {
            throw new Error(
                `读取 SVN 当前基线版本退出后无法确认进程树完全停止：${describeProcess(curRevRes)}`,
            );
        }
        const curRev = curRevRes.code === 0 ? curRevRes.stdout.trim() : '';
        if (curRev !== trimmedBase) {
            const urlRes = await svn(svnRoot, ['info', '--show-item', 'url', '--', '.'], {
                ...(signal ? { signal } : {}),
            });
            if (urlRes.processTreeStopped === false) {
                throw new Error(
                    `读取 SVN 仓库 URL 退出后无法确认进程树完全停止：${describeProcess(urlRes)}`,
                );
            }
            if (urlRes.code !== 0 || !urlRes.stdout.trim()) {
                throw new Error(`无法读取 SVN 仓库 URL 以导出 r${trimmedBase} 基线差异`);
            }
            remoteBaseUrl = urlRes.stdout.trim().replace(/\/$/, '');
        }
    }

    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-svn-export-diff-'));
    try {
        const tmpGitDir = path.join(scratch, 'repo.git');
        const noConfig = path.join(scratch, 'no-config');
        const gitEnv = {
            GIT_DIR: tmpGitDir,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: noConfig,
            GIT_ATTR_NOSYSTEM: '1',
            LC_ALL: 'C',
        };
        const init = await runProcess('git', ['init', '--bare', '-q', tmpGitDir], {
            cwd: scratch,
            timeoutMs: VCS_TIMEOUT_MS,
            env: gitEnv,
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        });
        if (init.processTreeStopped === false || init.code !== 0) {
            throw new Error(`初始化隔离 SVN diff 导出仓库失败：${describeProcess(init)}`);
        }

        const baseEntries: SyntheticTreeEntry[] = [];
        const workingEntries: SyntheticTreeEntry[] = [];

        for (const rel of expandedFiles) {
            const revArg = remoteBaseUrl ? trimmedBase : 'BASE';
            const svnTarget = remoteBaseUrl
                ? joinSvnUrl(remoteBaseUrl, rel, trimmedBase)
                : svnPeg(rel);
            const cat = await runProcessBuffer(
                'svn',
                ['--non-interactive', 'cat', '--ignore-keywords', '-r', revArg, '--', svnTarget],
                {
                    cwd: svnRoot,
                    timeoutMs: VCS_TIMEOUT_MS,
                    maxBytes: SHADOW_MAX_OUTPUT,
                    env: svnLocaleEnv(),
                    killTreeOnExit: true,
                    ...(signal ? { signal } : {}),
                },
            );
            if (cat.processTreeStopped === false) {
                throw new Error(`读取 SVN 基线文件 ${rel} 退出后无法确认进程树完全停止`);
            }
            if (cat.timedOut || cat.aborted || cat.overflowed) {
                throw new Error(`读取 SVN 基线文件 ${rel} 超时、中断或超过大小上限`);
            }
            if (cat.code === 0) {
                const props = await readSvnFileProperties(svnRoot, revArg, svnTarget, rel, signal);
                if (!props.ok) throw new Error(props.detail);
                if (props.special) {
                    throw new Error(`SVN 基线文件 ${rel} 包含禁止的 svn:special 属性`);
                }
                const mode: '100644' | '100755' =
                    process.platform !== 'win32' && props.executable ? '100755' : '100644';
                const blob = await hashBufferToGitBlob(tmpGitDir, cat.stdout, signal);
                baseEntries.push({ path: rel, mode, blob });
            } else if (
                !isSvnNotFoundStderr(cat.stderr) &&
                !/W195007|refers to a directory|W200005|not under version control|has no pristine version/i.test(
                    cat.stderr,
                )
            ) {
                throw new Error(`读取 SVN 基线文件 ${rel} 失败：${cat.stderr.trim()}`);
            }

            const abs = path.join(svnRoot, rel);
            const st = await lstat(abs).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
                throw error;
            });
            if (st !== null) {
                if (st.isSymbolicLink()) {
                    throw new Error(`导出 SVN 工作区 diff 禁止包含符号链接：${rel}`);
                }
                if (st.isFile()) {
                    const bytes = await readFile(abs);
                    const blob = await hashBufferToGitBlob(tmpGitDir, bytes, signal);
                    const mode: '100644' | '100755' =
                        process.platform !== 'win32' && (st.mode & 0o111) !== 0
                            ? '100755'
                            : '100644';
                    workingEntries.push({ path: rel, mode, blob });
                }
            }
        }

        const baseTree = await buildTreeFromEntries(tmpGitDir, baseEntries, signal);
        const workingTree = await buildTreeFromEntries(tmpGitDir, workingEntries, signal);
        if (baseTree === workingTree) return '';

        const diffRes = await runProcess(
            'git',
            [
                '--no-optional-locks',
                `--git-dir=${tmpGitDir}`,
                '-c',
                'core.quotepath=false',
                '-c',
                'color.ui=false',
                '-c',
                'diff.noprefix=false',
                'diff-tree',
                '-r',
                '-p',
                '--binary',
                '-M',
                '--no-ext-diff',
                baseTree,
                workingTree,
            ],
            {
                cwd: scratch,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: SHADOW_MAX_OUTPUT,
                env: gitEnv,
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (diffRes.processTreeStopped === false) {
            throw new Error('导出 SVN 工作区 diff 退出后无法确认进程树完全停止');
        }
        if (diffRes.code !== 0 || diffRes.truncated || diffRes.timedOut || diffRes.aborted) {
            throw new Error(`导出 SVN 工作区 diff 失败：${describeProcess(diffRes)}`);
        }
        return diffRes.stdout;
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
            () => undefined,
        );
    }
}
