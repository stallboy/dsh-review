/**
 * SVN 影子 Git 合成树与按需 Base 重建引擎：
 * - `hashBufferToGitBlob` 经 `git hash-object -w --stdin` 直接流式写对象（零临时文件）；
 * - `buildTreeFromEntries` 经单次 `git update-index -z --index-info` 批量灌入全部条目（O(1) 子进程）；
 * - 属性查询合并为单次 `svn proplist --xml --verbose`（同时覆盖 `svn:special` 与 `svn:executable`）。
 */

import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isProcessTreeNotStoppedError, ProcessTreeNotStoppedError } from '../runtime/errors.js';
import { hasSymlinkEscape } from '../runtime/paths.js';
import { runProcess, runProcessBuffer } from '../runtime/shell.js';
import { EMPTY_TREE_OID, SHADOW_MAX_OUTPUT, shadowGitEnv } from './shadow-git-rules.js';
import { isSvnNotFoundStderr, joinSvnUrl, parseSvnProplistXml } from './svn-xml.js';
import { describeProcess, svn, svnLocaleEnv, toRepoRelative, VCS_TIMEOUT_MS } from './types.js';

export interface SyntheticTreeEntry {
    path: string;
    mode: '100644' | '100755';
    blob: string;
}

export async function hashBufferToGitBlob(
    repoGitDir: string,
    content: Buffer,
    signal?: AbortSignal,
): Promise<string> {
    const res = await runProcess(
        'git',
        [`--git-dir=${repoGitDir}`, 'hash-object', '-w', '--stdin'],
        {
            cwd: repoGitDir,
            timeoutMs: VCS_TIMEOUT_MS,
            env: {
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: path.join(repoGitDir, 'dsh-no-global-config'),
                LC_ALL: 'C',
            },
            input: content,
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        },
    );
    if (res.processTreeStopped === false) {
        throw new ProcessTreeNotStoppedError(
            `写入影子 Git blob 退出后无法确认进程树完全停止，已保留现场：${describeProcess(res)}`,
        );
    }
    const oid = res.stdout.trim();
    if (res.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(oid)) {
        throw new Error(`写入影子 Git blob 失败：${describeProcess(res)}`);
    }
    return oid;
}

export async function buildTreeFromEntries(
    repoGitDir: string,
    entries: readonly SyntheticTreeEntry[],
    signal?: AbortSignal,
): Promise<string> {
    if (entries.length === 0) return EMPTY_TREE_OID;
    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-shadow-tree-'));
    try {
        const tempIndex = path.join(scratch, 'index');
        const env = {
            GIT_DIR: repoGitDir,
            GIT_INDEX_FILE: tempIndex,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: path.join(repoGitDir, 'dsh-no-global-config'),
            LC_ALL: 'C',
        };
        const indexInfoInput = `${entries.map((entry) => `${entry.mode} blob ${entry.blob}\t${entry.path}`).join('\0')}\0`;
        const upd = await runProcess('git', ['update-index', '-z', '--index-info'], {
            cwd: scratch,
            timeoutMs: VCS_TIMEOUT_MS,
            env,
            input: indexInfoInput,
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        });
        if (upd.processTreeStopped === false) {
            throw new ProcessTreeNotStoppedError(
                `批量构建合成树索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(upd)}`,
            );
        }
        if (upd.code !== 0) {
            throw new Error(`批量构建合成树索引失败：${describeProcess(upd)}`);
        }
        const treeRes = await runProcess('git', ['write-tree'], {
            cwd: scratch,
            timeoutMs: VCS_TIMEOUT_MS,
            env,
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        });
        if (treeRes.processTreeStopped === false) {
            throw new ProcessTreeNotStoppedError(
                `写出合成树退出后无法确认进程树完全停止，已保留现场：${describeProcess(treeRes)}`,
            );
        }
        const oid = treeRes.stdout.trim();
        if (treeRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(oid)) {
            throw new Error(`写出合成树失败：${describeProcess(treeRes)}`);
        }
        return oid;
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
            () => undefined,
        );
    }
}

/** 单次 `svn proplist --xml --verbose` 同时读取 `svn:special` 与 `svn:executable`。 */
export async function readSvnFileProperties(
    svnRoot: string,
    revArg: string,
    svnTarget: string,
    relLabel: string,
    signal?: AbortSignal,
): Promise<
    | { ok: true; special: boolean; executable: boolean }
    | { ok: false; kind: 'process_tree_not_stopped' | 'sync_failed'; detail: string }
> {
    const res = await svn(
        svnRoot,
        ['proplist', '--xml', '--verbose', '-r', revArg, '--', svnTarget],
        { ...(signal ? { signal } : {}) },
    );
    if (res.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `读取 SVN 历史文件 ${relLabel} 属性退出后无法确认进程树完全停止，已保留现场：${describeProcess(res)}`,
        };
    }
    if (res.code !== 0) {
        if (isSvnNotFoundStderr(res.stderr)) {
            return { ok: true, special: false, executable: false };
        }
        return {
            ok: false,
            kind: 'sync_failed',
            detail: `读取 SVN 历史文件 ${relLabel} 属性失败：${describeProcess(res)}`,
        };
    }
    const parsed = parseSvnProplistXml(res.stdout);
    let special = false;
    let executable = false;
    for (const target of parsed) {
        if (target.properties.has('svn:special')) special = true;
        if (target.properties.has('svn:executable')) executable = true;
    }
    return { ok: true, special, executable };
}

/**
 * 影子 Git 被删或跨机迁移时，按需通过 `svn cat -r <Base>` 拉取补丁触及文件构造合成 Base 与子提交 Current，
 * 确保 `merge-base(Current, P_k) == Base`。严格拦截祖先符号链接逃逸与 `svn:special`。
 */
export async function buildSyntheticBaseAndCurrent(params: {
    repoGitDir: string;
    svnRoot: string;
    baseRevision: string;
    currentSvnRev: string;
    approvedPatchPaths: readonly string[];
    signal?: AbortSignal;
}): Promise<
    | { ok: true; baseCommit: string; currentCommit: string }
    | {
          ok: false;
          kind: 'invalid_candidate' | 'sync_failed' | 'unavailable' | 'process_tree_not_stopped';
          detail: string;
      }
> {
    const { repoGitDir, svnRoot, baseRevision, currentSvnRev, approvedPatchPaths, signal } = params;
    const normalizedPaths = [...new Set(approvedPatchPaths.map(toRepoRelative).filter(Boolean))];
    if (await hasSymlinkEscape(svnRoot, normalizedPaths)) {
        return {
            ok: false,
            kind: 'invalid_candidate',
            detail: 'SVN 补丁路径包含符号链接或目录逃逸，已拒绝按需重建 Base',
        };
    }

    const urlRes = await svn(svnRoot, ['info', '--show-item', 'url', '--', '.'], {
        ...(signal ? { signal } : {}),
    });
    if (urlRes.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `读取 SVN 工作副本 URL 退出后无法确认进程树完全停止，已保留现场：${describeProcess(urlRes)}`,
        };
    }
    if (urlRes.code !== 0 || !urlRes.stdout.trim()) {
        return {
            ok: false,
            kind: 'sync_failed',
            detail: `无法读取 SVN 工作副本 URL：${describeProcess(urlRes)}`,
        };
    }
    const baseUrl = urlRes.stdout.trim().replace(/\/$/, '');

    const revCheck = await svn(
        svnRoot,
        ['info', '-r', baseRevision, '--', `${baseUrl}@${baseRevision}`],
        { ...(signal ? { signal } : {}) },
    );
    if (revCheck.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `访问 SVN 远端历史版本 r${baseRevision} 退出后无法确认进程树完全停止，已保留现场：${describeProcess(revCheck)}`,
        };
    }
    if (revCheck.code !== 0) {
        return {
            ok: false,
            kind: 'sync_failed',
            detail: `无法访问 SVN 远端历史版本 r${baseRevision}：${describeProcess(revCheck)}`,
        };
    }

    const baseEntries: SyntheticTreeEntry[] = [];
    const currentEntries: SyntheticTreeEntry[] = [];

    try {
        for (const rel of normalizedPaths) {
            const fileUrl = joinSvnUrl(baseUrl, rel, baseRevision);
            const cat = await runProcessBuffer(
                'svn',
                [
                    '--non-interactive',
                    'cat',
                    '--ignore-keywords',
                    '-r',
                    baseRevision,
                    '--',
                    fileUrl,
                ],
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
                return {
                    ok: false,
                    kind: 'process_tree_not_stopped',
                    detail: `拉取 SVN r${baseRevision} 历史文件 ${rel} 退出后无法确认进程树完全停止，已保留现场`,
                };
            }
            if (cat.timedOut || cat.aborted || cat.overflowed) {
                return {
                    ok: false,
                    kind: 'sync_failed',
                    detail: `拉取 SVN r${baseRevision} 历史文件 ${rel} 超时或超限`,
                };
            }
            if (cat.code === 0) {
                const props = await readSvnFileProperties(
                    svnRoot,
                    baseRevision,
                    fileUrl,
                    rel,
                    signal,
                );
                if (!props.ok) return props;
                if (props.special) {
                    return {
                        ok: false,
                        kind: 'invalid_candidate',
                        detail: `SVN 历史文件 ${rel} 含 svn:special 特殊链接属性，禁止合并`,
                    };
                }
                const mode: '100644' | '100755' =
                    process.platform !== 'win32' && props.executable ? '100755' : '100644';
                const blob = await hashBufferToGitBlob(repoGitDir, cat.stdout, signal);
                baseEntries.push({ path: rel, mode, blob });
            } else if (!isSvnNotFoundStderr(cat.stderr)) {
                return {
                    ok: false,
                    kind: 'sync_failed',
                    detail: `拉取 SVN r${baseRevision} 历史文件 ${rel} 失败：${cat.stderr.trim()}`,
                };
            }

            const abs = path.join(svnRoot, rel);
            const st = await lstat(abs).catch((error: NodeJS.ErrnoException) =>
                error.code === 'ENOENT' ? null : 'error',
            );
            if (st === 'error') {
                return {
                    ok: false,
                    kind: 'unavailable',
                    detail: `无法读取当前工作副本路径状态：${rel}`,
                };
            }
            if (st !== null) {
                if (st.isSymbolicLink() || !st.isFile()) {
                    return {
                        ok: false,
                        kind: 'invalid_candidate',
                        detail: `当前工作副本路径不是普通文件（拒绝符号链接/目录）：${rel}`,
                    };
                }
                const curBytes = await readFile(abs);
                const blob = await hashBufferToGitBlob(repoGitDir, curBytes, signal);
                const mode: '100644' | '100755' =
                    process.platform !== 'win32' && (st.mode & 0o111) !== 0 ? '100755' : '100644';
                currentEntries.push({ path: rel, mode, blob });
            }
        }

        const baseTree = await buildTreeFromEntries(repoGitDir, baseEntries, signal);
        const currentTree = await buildTreeFromEntries(repoGitDir, currentEntries, signal);
        const env = shadowGitEnv(repoGitDir, svnRoot);

        const baseCommitRes = await runProcess(
            'git',
            [
                `--git-dir=${repoGitDir}`,
                'commit-tree',
                baseTree,
                '-m',
                `synthetic svn base r${baseRevision}`,
            ],
            {
                cwd: svnRoot,
                timeoutMs: VCS_TIMEOUT_MS,
                env,
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (baseCommitRes.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `构造合成 Base 提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(baseCommitRes)}`,
            };
        }
        const baseCommit = baseCommitRes.stdout.trim();
        if (baseCommitRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `构造合成 Base 提交失败：${describeProcess(baseCommitRes)}`,
            };
        }

        const curCommitRes = await runProcess(
            'git',
            [
                `--git-dir=${repoGitDir}`,
                'commit-tree',
                currentTree,
                '-p',
                baseCommit,
                '-m',
                `synthetic svn current r${currentSvnRev}`,
            ],
            {
                cwd: svnRoot,
                timeoutMs: VCS_TIMEOUT_MS,
                env,
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (curCommitRes.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `构造合成 Current 提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(curCommitRes)}`,
            };
        }
        const currentCommit = curCommitRes.stdout.trim();
        if (curCommitRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(currentCommit)) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `构造合成 Current 提交失败：${describeProcess(curCommitRes)}`,
            };
        }

        return { ok: true, baseCommit, currentCommit };
    } catch (error) {
        if (isProcessTreeNotStoppedError(error)) {
            return { ok: false, kind: 'process_tree_not_stopped', detail: error.message };
        }
        return {
            ok: false,
            kind: 'unavailable',
            detail: error instanceof Error ? error.message : String(error),
        };
    }
}
