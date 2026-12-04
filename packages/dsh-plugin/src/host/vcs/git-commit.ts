/**
 * Git 原子提交、审批树核验与 Hook 调度模块（从原 1,551 行 vcs-git.ts 拆出）：
 * - 模块级缓存 `git --version >= 2.36` 判定，彻底清除 `git hook run -h` 非零退出探测；
 * - 统一使用 `git config --list -z`（退出码恒 0）读取提交配置，清除 `git config --get` 非零退出探测。
 */

import { constants, existsSync, readdirSync } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess, type ProcessResult } from '../runtime/shell.js';
import {
    describeProcess,
    git,
    normalizeCommitPath,
    parseGitConfigListZ,
    parseStagedIndex,
    VCS_TIMEOUT_MS,
    type CommitInput,
    type CommitResult,
    type GitApprovalTarget,
} from './types.js';

export interface GitCommitConfig {
    fileMode: boolean;
    hooksPath: string | null;
    gpgSign: boolean;
}

export interface GitCommitHost {
    readonly root: string;
    matchesApprovalTarget(target: GitApprovalTarget): Promise<boolean>;
    resolveCommonDir(): Promise<string | null>;
}

interface StagedStatusEntry {
    status: string;
    first: string;
    second: string;
    takesTwoPaths: boolean;
}

let cachedGitHookRunSupport: Promise<boolean> | undefined;

/** 模块级缓存 `git --version`（退出码 0），避免旧版 `git hook run -h`（退出码 129）触发 Windows PcaSvc。 */
function supportsGitHookRun(root: string): Promise<boolean> {
    if (!cachedGitHookRunSupport) {
        cachedGitHookRunSupport = git(root, ['--version'], 15_000)
            .then((res) => {
                if (res.code !== 0) return false;
                const match = /(\d+)\.(\d+)/.exec(res.stdout);
                if (!match) return false;
                const major = Number(match[1]);
                const minor = Number(match[2]);
                return major > 2 || (major === 2 && minor >= 36);
            })
            .catch(() => false);
    }
    return cachedGitHookRunSupport;
}

function parseStagedNameStatusZ(stdout: string): StagedStatusEntry[] {
    const entries: StagedStatusEntry[] = [];
    const tokens = stdout.split('\0');
    for (let idx = 0; idx < tokens.length; ) {
        const status = tokens[idx] ?? '';
        idx += 1;
        if (!status) continue;
        const takesTwoPaths = status.startsWith('R') || status.startsWith('C');
        const first = tokens[idx] ?? '';
        idx += 1;
        const second = takesTwoPaths ? (tokens[idx] ?? '') : '';
        if (takesTwoPaths) idx += 1;
        entries.push({ status, first, second, takesTwoPaths });
    }
    return entries;
}

function hasGitHookFile(hooksDir: string, hookName: string): boolean {
    if (existsSync(path.join(hooksDir, hookName))) return true;
    if (process.platform === 'win32') {
        try {
            const lower = hookName.toLowerCase();
            for (const entry of readdirSync(hooksDir)) {
                const entryLower = entry.toLowerCase();
                if (
                    entryLower === lower ||
                    (entryLower.startsWith(`${lower}.`) && !entryLower.endsWith('.sample'))
                ) {
                    return true;
                }
            }
        } catch {
            return false;
        }
    }
    return false;
}

export async function readGitCommitConfig(
    root: string,
): Promise<GitCommitConfig | { error: string }> {
    const res = await git(root, ['config', '--list', '-z']);
    if (res.code !== 0) {
        return { error: describeProcess(res) };
    }
    const cfg = parseGitConfigListZ(res.stdout);
    const rawFileMode = cfg.get('core.filemode');
    const fileMode =
        process.platform === 'win32' ? (rawFileMode?.trim().toLowerCase() ?? '') === 'true' : true;
    const rawHooksPath = cfg.get('core.hookspath')?.trim() ?? '';
    const rawGpgSign = cfg.get('commit.gpgsign')?.trim() ?? '';
    return {
        fileMode,
        hooksPath: rawHooksPath || null,
        gpgSign: /^(?:true|yes|on|1)$/i.test(rawGpgSign),
    };
}

async function runGitHook(
    root: string,
    hooksDir: string | null,
    name: string,
    args: string[] = [],
): Promise<ProcessResult> {
    if (await supportsGitHookRun(root)) {
        const hookArgs =
            args.length > 0
                ? ['hook', 'run', '--ignore-missing', name, '--', ...args]
                : ['hook', 'run', '--ignore-missing', name];
        return runProcess('git', hookArgs, {
            cwd: root,
            timeoutMs: VCS_TIMEOUT_MS,
            env: { GIT_EDITOR: ':' },
            killTreeOnExit: true,
        });
    }
    if (!hooksDir) {
        return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    }
    const hookFile = path.join(hooksDir, name);
    if (!existsSync(hookFile)) {
        return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
    }
    if (process.platform !== 'win32') {
        const executable = await access(hookFile, constants.X_OK)
            .then(() => true)
            .catch(() => false);
        if (!executable) {
            return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
        }
    }
    return runProcess(hookFile, args, {
        cwd: root,
        timeoutMs: VCS_TIMEOUT_MS,
        env: { GIT_EDITOR: ':' },
        killTreeOnExit: true,
    });
}

async function commitApprovedTree(
    host: GitCommitHost,
    target: GitApprovalTarget,
    tree: string,
    message: string,
    commitConfig: GitCommitConfig,
): Promise<CommitResult> {
    const failed = (
        errorOutput: string,
        flags: Partial<
            Pick<CommitResult, 'targetChanged' | 'verificationFailed' | 'outOfDate'>
        > = {},
    ): CommitResult => ({
        success: false,
        commitRevision: null,
        outOfDate: false,
        errorOutput,
        ...flags,
    });

    const [targetMatches, commonDir] = await Promise.all([
        host.matchesApprovalTarget(target),
        host.resolveCommonDir(),
    ]);
    if (!targetMatches) {
        return failed('Git 审批目标引用或基线已变化', { targetChanged: true });
    }
    const hooksDir = commitConfig.hooksPath
        ? path.resolve(host.root, commitConfig.hooksPath)
        : commonDir
          ? path.join(commonDir, 'hooks')
          : null;
    const shouldRunHook = (hookName: string): boolean =>
        hooksDir === null || hasGitHookFile(hooksDir, hookName);

    const directory = await mkdtemp(path.join(tmpdir(), 'dcr-approved-message-')).catch(() => null);
    if (!directory) return failed('无法创建审批提交消息文件');
    try {
        const messageFile = path.join(directory, 'COMMIT_EDITMSG');
        await writeFile(messageFile, `${message}\n`, 'utf8');
        let ranPreCommitHook = false;
        for (const [hookName, hookArgs] of [
            ['pre-commit', []],
            ['prepare-commit-msg', [messageFile, 'message']],
            ['commit-msg', [messageFile]],
        ] as const) {
            if (!shouldRunHook(hookName)) continue;
            ranPreCommitHook = true;
            const hook = await runGitHook(host.root, hooksDir, hookName, [...hookArgs]);
            if (hook.processTreeStopped === false) {
                return failed(
                    `Git 提交钩子（${hookName}）退出后无法确认进程树完全停止，已保留现场`,
                    { verificationFailed: true },
                );
            }
            if (hook.code !== 0) return failed(describeProcess(hook));
        }
        if (ranPreCommitHook) {
            const afterHooks = await git(host.root, ['write-tree']);
            if (afterHooks.processTreeStopped === false) {
                return failed('Git write-tree 退出后无法确认进程树完全停止，已保留现场', {
                    verificationFailed: true,
                });
            }
            if (afterHooks.code !== 0 || afterHooks.stdout.trim() !== tree) {
                return failed('Git 提交钩子改变了已核验的提交树');
            }
            if (!(await host.matchesApprovalTarget(target))) {
                return failed('Git 审批目标在提交钩子期间变化', { targetChanged: true });
            }
        }
        const created = await git(host.root, [
            'commit-tree',
            tree,
            '-p',
            target.base,
            ...(commitConfig.gpgSign ? ['-S'] : []),
            '-F',
            messageFile,
        ]);
        if (created.processTreeStopped === false) {
            return failed('Git commit-tree 退出后无法确认进程树完全停止，已保留现场', {
                verificationFailed: true,
            });
        }
        const oid = created.stdout.trim();
        if (created.code !== 0 || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(oid)) {
            return failed(describeProcess(created));
        }
        let sent = false;
        let changed = false;
        const updated = await runProcess(
            'git',
            ['update-ref', '-m', `commit: ${message.split(/\r?\n/)[0] ?? ''}`, '--stdin'],
            {
                cwd: host.root,
                timeoutMs: VCS_TIMEOUT_MS,
                killTreeOnExit: true,
                input: {
                    initial: `start\noption no-deref\nupdate ${target.ref} ${oid} ${target.base}\nprepare\n`,
                    reply: (line) =>
                        line === 'prepare: ok'
                            ? (async () => {
                                  changed = !(await host.matchesApprovalTarget(target));
                                  sent = !changed;
                                  return changed ? 'abort\n' : 'commit\n';
                              })()
                            : undefined,
                },
            },
        );
        if (updated.processTreeStopped === false) {
            return failed('Git update-ref 退出后无法确认进程树完全停止，已保留现场', {
                verificationFailed: true,
            });
        }
        if (changed || (!sent && !(await host.matchesApprovalTarget(target)))) {
            return failed('Git 审批目标引用或基线在提交事务期间变化', { targetChanged: true });
        }
        if (updated.code !== 0 || !/^commit: ok$/m.test(updated.stdout.replaceAll('\r', ''))) {
            if (!sent) {
                return failed(describeProcess(updated), {
                    outOfDate: /cannot lock ref|index\.lock/i.test(updated.stderr),
                });
            }
            const actual = await git(host.root, ['rev-parse', '--verify', target.ref]);
            if (
                actual.processTreeStopped === false ||
                actual.code !== 0 ||
                actual.stdout.trim() !== oid
            ) {
                return failed(describeProcess(updated), { verificationFailed: true });
            }
        }
        if (shouldRunHook('post-commit')) {
            const postCommit = await runGitHook(host.root, hooksDir, 'post-commit').catch(
                () => undefined,
            );
            if (postCommit?.processTreeStopped === false) {
                return {
                    success: false,
                    commitRevision: oid,
                    outOfDate: false,
                    verificationFailed: true,
                    errorOutput: 'Git post-commit 钩子退出后无法确认进程树完全停止，已保留现场',
                };
            }
        }
        return { success: true, commitRevision: oid, outOfDate: false, errorOutput: '' };
    } finally {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
}

export async function atomicGitCommit(
    host: GitCommitHost,
    input: CommitInput,
): Promise<CommitResult> {
    if (input.gitTarget && !(await host.matchesApprovalTarget(input.gitTarget))) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            targetChanged: true,
            errorOutput: 'Git 审批目标引用或基线已变化',
        };
    }
    const paths = input.paths.filter((item) => item.trim().length > 0);
    const deletions = (input.deletePaths ?? []).filter((item) => item.trim().length > 0);
    const stagingPaths = [...new Set(paths.map((item) => normalizeCommitPath(host.root, item)))];
    const deletionPaths = [
        ...new Set(deletions.map((item) => normalizeCommitPath(host.root, item))),
    ];
    const allowed = [...new Set([...stagingPaths, ...deletionPaths])];
    if (allowed.length === 0) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            errorOutput: '没有指定要提交的路径',
        };
    }
    for (const deletion of deletions) {
        const absolute = path.isAbsolute(deletion) ? deletion : path.join(host.root, deletion);
        await rm(absolute, { force: true }).catch(() => undefined);
    }
    const fail = async (errorOutput: string): Promise<CommitResult> => {
        await git(host.root, ['--literal-pathspecs', 'reset', '-q', '--', ...allowed]).catch(
            () => undefined,
        );
        return { success: false, commitRevision: null, outOfDate: false, errorOutput };
    };
    const add = await git(host.root, ['--literal-pathspecs', 'add', '-A', '--', ...allowed]);
    if (add.processTreeStopped === false) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            verificationFailed: true,
            errorOutput: `git add 退出后无法确认进程树完全停止，已保留现场：${describeProcess(add)}`,
        };
    }
    if (add.code !== 0) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            errorOutput: describeProcess(add),
        };
    }
    const planned = input.gitTarget ? await git(host.root, ['write-tree']) : undefined;
    if (
        planned &&
        (planned.code !== 0 || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(planned.stdout.trim()))
    ) {
        return fail(`无法写出审批提交树：${describeProcess(planned)}`);
    }
    const tree = planned?.stdout.trim();
    const stagedDiff = (args: string[]): Promise<ProcessResult> =>
        input.gitTarget && tree
            ? git(host.root, ['diff-tree', '-r', ...args, input.gitTarget.base, tree])
            : git(host.root, ['diff', '--cached', ...args]);
    const stagedChanged = await stagedDiff(['--name-status', '-z']);
    if (stagedChanged.code !== 0 || stagedChanged.truncated) {
        return fail(
            `无法读取完整暂存区，拒绝提交：${stagedChanged.truncated ? '输出超过 8 MiB 上限被截断' : describeProcess(stagedChanged)}`,
        );
    }
    const changedEntries = parseStagedNameStatusZ(stagedChanged.stdout);
    const stagedPaths = changedEntries.flatMap((entry) =>
        entry.takesTwoPaths
            ? [entry.first, entry.second].filter(Boolean)
            : entry.first
              ? [entry.first]
              : [],
    );
    const unexpected = stagedPaths.filter(
        (line) => !allowed.some((item) => line === item || line.startsWith(`${item}/`)),
    );
    if (unexpected.length > 0) {
        return fail(
            `暂存区包含指定路径之外的条目，已拒绝提交：\n${unexpected.slice(0, 20).join('\n')}`,
        );
    }
    const [indexResult, verifiedTree, commitConfigRes] = await Promise.all([
        git(host.root, ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', ...allowed]),
        tree
            ? git(host.root, [
                  '--literal-pathspecs',
                  'ls-tree',
                  '-rz',
                  '--format=%(objectmode) %(objectname) 0%x09%(path)',
                  tree,
                  '--',
                  ...allowed,
              ])
            : Promise.resolve(undefined),
        process.platform === 'win32' || (input.gitTarget && tree)
            ? readGitCommitConfig(host.root)
            : Promise.resolve<GitCommitConfig>({
                  fileMode: true,
                  hooksPath: null,
                  gpgSign: false,
              }),
    ]);
    if (indexResult.code !== 0 || indexResult.truncated) {
        return fail(
            `无法读取完整索引，拒绝提交：${indexResult.truncated ? '输出超过 8 MiB 上限被截断' : describeProcess(indexResult)}`,
        );
    }
    if (verifiedTree && (verifiedTree.code !== 0 || verifiedTree.truncated)) {
        return fail(
            `无法核对完整审批提交树：${verifiedTree.truncated ? '输出超过 8 MiB 上限被截断' : describeProcess(verifiedTree)}`,
        );
    }
    if ('error' in commitConfigRes) {
        return fail(`无法读取 Git 提交配置：${commitConfigRes.error}`);
    }
    const index = parseStagedIndex(verifiedTree?.stdout ?? indexResult.stdout);
    const fileMode = commitConfigRes.fileMode;
    const problems: string[] = [];
    for (const expected of input.verifyEntries ?? []) {
        const rel = normalizeCommitPath(host.root, expected.path);
        const entry = index.get(rel);
        if (!entry) {
            problems.push(`缺少暂存条目：${rel}`);
            continue;
        }
        if (entry.hash !== expected.blobHash) {
            problems.push(`暂存内容与已审核内容不一致：${rel}`);
        }
        if (fileMode && expected.mode && entry.mode !== expected.mode) {
            problems.push(`暂存模式与已审核模式不一致：${rel}（${entry.mode} ≠ ${expected.mode}）`);
        }
    }
    for (const deleted of input.verifyDeletions ?? []) {
        const rel = normalizeCommitPath(host.root, deleted);
        if (index.has(rel)) problems.push(`删除未在暂存区生效：${rel}`);
    }
    if ((input.verifyEntries?.length ?? 0) > 0 || (input.verifyDeletions?.length ?? 0) > 0) {
        const verified = new Set(
            (input.verifyEntries ?? []).map((entry) => normalizeCommitPath(host.root, entry.path)),
        );
        const deletedSet = new Set(
            (input.verifyDeletions ?? []).map((entry) => normalizeCommitPath(host.root, entry)),
        );
        for (const entry of changedEntries) {
            if (entry.status.startsWith('D')) {
                if (entry.first && !deletedSet.has(entry.first)) {
                    problems.push(`暂存删除未列入核对集合：${entry.first}`);
                }
                continue;
            }
            if (entry.takesTwoPaths) {
                if (entry.first && !deletedSet.has(entry.first)) {
                    problems.push(`重命名旧路径未列入删除核对集合：${entry.first}`);
                }
                if (entry.second && !verified.has(entry.second)) {
                    problems.push(`暂存条目未列入核对集合（疑似夹带）：${entry.second}`);
                }
                continue;
            }
            if (entry.first && !verified.has(entry.first)) {
                problems.push(`暂存条目未列入核对集合（疑似夹带）：${entry.first}`);
            }
        }
    }
    if (problems.length > 0) {
        return fail(`已审核内容与暂存区不一致，已拒绝提交：\n${problems.slice(0, 20).join('\n')}`);
    }
    if (changedEntries.length === 0) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            errorOutput: '没有可提交的改动',
        };
    }
    const restorePreparation = async (): Promise<void> => {
        const current = await git(host.root, [
            '--literal-pathspecs',
            'ls-files',
            '-s',
            '-z',
            '--',
            ...allowed,
        ]);
        if (current.code !== 0 || current.truncated || current.stdout !== indexResult.stdout) {
            throw new Error('提交失败后本轮暂存项发生变化');
        }
        const restored = await git(host.root, [
            '--literal-pathspecs',
            'reset',
            '-q',
            '--',
            ...allowed,
        ]);
        if (restored.code !== 0) {
            throw new Error(`无法撤销本轮暂存项：${describeProcess(restored)}`);
        }
    };
    if (input.gitTarget && tree) {
        const result = await commitApprovedTree(
            host,
            input.gitTarget,
            tree,
            input.message,
            commitConfigRes,
        );
        return result.success ? result : { ...result, restorePreparation };
    }
    const commit = await git(host.root, ['commit', '-m', input.message]);
    if (commit.processTreeStopped === false) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            verificationFailed: true,
            errorOutput: `git commit 退出后无法确认进程树完全停止，已保留现场：${describeProcess(commit)}`,
        };
    }
    if (commit.code !== 0) {
        const output = describeProcess(commit);
        return {
            success: false,
            commitRevision: null,
            outOfDate:
                /index\.lock|cannot lock ref|unable to create.*lock|Another git process/i.test(
                    output,
                ),
            errorOutput: output,
            restorePreparation,
        };
    }
    const head = await git(host.root, ['rev-parse', 'HEAD']);
    if (head.processTreeStopped === false) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            verificationFailed: true,
            errorOutput: `git rev-parse HEAD 退出后无法确认进程树完全停止，已保留现场：${describeProcess(head)}`,
        };
    }
    return {
        success: true,
        commitRevision: head.code === 0 ? head.stdout.trim() : null,
        outOfDate: false,
        errorOutput: '',
    };
}
