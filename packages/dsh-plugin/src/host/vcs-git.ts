/**
 * Git VCS 适配器：
 * 封装干净工作区检测（含 -z 重命名与 .tmp）、安全同步、严格/三方应用、隔离 worktree 增量对比与原子审批提交。
 */

import { constants, existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { detectPatchStrip } from './approval-merge.js';
import { buildHunkFallbackDiff, isAiReviewPath } from './patch.js';
import { runProcess, tailLines, type ProcessResult } from './shell.js';
import type {
    ApplyPatchResult,
    ApprovalCommitLookup,
    AuthorStats,
    InterRevisionDiff,
} from './types.js';
import { deriveGitApprovalCommit } from './vcs-commit-derive.js';
import {
    acceptedDirtyPath,
    describeProcess,
    git,
    hasReviewTmpDir,
    normalizeCommitPath,
    parseGitPorcelainZ,
    parseStagedIndex,
    REVIEW_TMP_REL,
    reviewTmpDirPath,
    tallyAuthors,
    toRepoRelative,
    VCS_TIMEOUT_MS,
    type ApprovalDeriveInput,
    type ApprovalPatchAttempt,
    type CleanResult,
    type CommitInput,
    type CommitResult,
    type DiffInput,
    type GitApprovalTarget,
    type SyncResult,
    type VcsAdapter,
} from './vcs-types.js';

const ALL_GIT_OP_MARKERS = [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
] as const;
const NON_MERGE_GIT_OP_MARKERS = [
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
] as const;
const MERGE_STATE_MARKERS = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'] as const;

async function hasGitMarkers(root: string, markers: readonly string[]): Promise<boolean> {
    const res = await git(root, ['rev-parse', ...markers.flatMap((file) => ['--git-path', file])]);
    if (res.code !== 0) return true;
    const paths = res.stdout.trimEnd().split(/\r?\n/);
    return paths.some((file) => file.length > 0 && existsSync(path.resolve(root, file)));
}

async function patchStripForFile(patchPath: string): Promise<'-p0' | '-p1'> {
    const text = await readFile(patchPath, 'utf8').catch(() => '');
    return text ? detectPatchStrip(text) : '-p1';
}

export class GitAdapter implements VcsAdapter {
    readonly type = 'git' as const;
    private gitHookRunSupported: boolean | null = null;

    constructor(
        readonly root: string,
        private readonly baseBranch = '',
    ) {}

    async ensureCleanWorkspace(): Promise<CleanResult> {
        const result = await git(this.root, [
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
        ]);
        if (result.code !== 0 || result.truncated) {
            return {
                clean: false,
                dirtyPaths: [],
                message: `无法完整读取 git 状态：${describeProcess(result)}`,
            };
        }
        const dirtyPaths = parseGitPorcelainZ(result.stdout).filter(acceptedDirtyPath);
        if (await hasReviewTmpDir(this.root)) {
            if (!dirtyPaths.includes(REVIEW_TMP_REL)) dirtyPaths.push(REVIEW_TMP_REL);
        }
        if (dirtyPaths.length === 0)
            return { clean: true, dirtyPaths, message: '工作区干净（忽略 .ai-review 数据）' };
        return {
            clean: false,
            dirtyPaths,
            message: `工作区存在未提交改动：\n${dirtyPaths.slice(0, 20).join('\n')}${dirtyPaths.length > 20 ? `\n…共 ${String(dirtyPaths.length)} 项` : ''}`,
        };
    }

    async hasUncommittedAiReviewChanges(): Promise<boolean | null> {
        const result = await git(this.root, [
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
            '--',
            '.ai-review',
        ]);
        if (result.code !== 0 || result.truncated) return null;
        return parseGitPorcelainZ(result.stdout).length > 0;
    }

    async getCurrentBase(): Promise<string | null> {
        const result = await git(this.root, ['rev-parse', 'HEAD']);
        return result.code === 0 ? result.stdout.trim() : null;
    }

    async commitExists(revision: string): Promise<boolean> {
        const rev = revision.trim();
        if (!/^[0-9a-fA-F]{40,64}$/.test(rev)) return false;
        const result = await git(this.root, ['cat-file', '-e', `${rev}^{commit}`]);
        return result.code === 0;
    }

    async getApprovalTarget(): Promise<GitApprovalTarget | null> {
        const [ref, base, sequencer] = await Promise.all([
            git(this.root, ['rev-parse', '--symbolic-full-name', 'HEAD']),
            this.getCurrentBase(),
            git(this.root, [
                'rev-parse',
                ...[
                    'MERGE_HEAD',
                    'CHERRY_PICK_HEAD',
                    'REVERT_HEAD',
                    'rebase-merge',
                    'rebase-apply',
                    'sequencer',
                ].flatMap((file) => ['--git-path', file]),
            ]),
        ]);
        const name = ref.stdout.replace(/\r?\n$/, '');
        const statePaths = sequencer.stdout.trimEnd().split(/\r?\n/);
        if (
            sequencer.code !== 0 ||
            statePaths.length !== 6 ||
            statePaths.some((file) => existsSync(path.resolve(this.root, file)))
        ) {
            return null;
        }
        return ref.code === 0 && base && /^(?:HEAD|refs\/heads\/[^\x00-\x20\x7f]+)$/.test(name)
            ? { ref: name, base }
            : null;
    }

    private async matchesApprovalTarget(target: GitApprovalTarget): Promise<boolean> {
        const current = await this.getApprovalTarget();
        return current?.ref === target.ref && current.base === target.base;
    }

    /** 兼容 Git < 2.36（无 `git hook run` 子命令）：先探测 `git hook run -h`（现代 Git 返回 129 且含 `--ignore-missing`），不支持时按 `core.hooksPath` 或 `.git/hooks` 回落。 */
    private async runGitHook(name: string, args: string[] = []): Promise<ProcessResult> {
        if (this.gitHookRunSupported === null) {
            const probe = await git(this.root, ['hook', 'run', '-h']);
            const usage = `${probe.stdout}\n${probe.stderr}`;
            this.gitHookRunSupported =
                (probe.code === 129 || probe.code === 0) && /--ignore-missing/.test(usage);
        }
        if (this.gitHookRunSupported) {
            const hookArgs =
                args.length > 0
                    ? ['hook', 'run', '--ignore-missing', name, '--', ...args]
                    : ['hook', 'run', '--ignore-missing', name];
            return runProcess('git', hookArgs, {
                cwd: this.root,
                timeoutMs: VCS_TIMEOUT_MS,
                env: { GIT_EDITOR: ':' },
                killTreeOnExit: true,
            });
        }
        let hookFile = '';
        const customHooksPath = await git(this.root, ['config', '--get', 'core.hooksPath']);
        if (customHooksPath.code === 0 && customHooksPath.stdout.trim()) {
            hookFile = path.resolve(this.root, customHooksPath.stdout.trim(), name);
        } else {
            const hooksPathRes = await git(this.root, ['rev-parse', '--git-path', `hooks/${name}`]);
            if (hooksPathRes.code !== 0 || !hooksPathRes.stdout.trim()) {
                return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
            }
            hookFile = path.resolve(this.root, hooksPathRes.stdout.trim());
        }
        if (!existsSync(hookFile)) {
            return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
        }
        if (process.platform !== 'win32') {
            const executable = await access(hookFile, constants.X_OK)
                .then(() => true)
                .catch(() => false);
            if (!executable)
                return { code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
        }
        return runProcess(hookFile, args, {
            cwd: this.root,
            timeoutMs: VCS_TIMEOUT_MS,
            env: { GIT_EDITOR: ':' },
            killTreeOnExit: true,
        });
    }

    private async commitApprovedTree(
        target: GitApprovalTarget,
        tree: string,
        message: string,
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

        if (!(await this.matchesApprovalTarget(target))) {
            return failed('Git 审批目标引用或基线已变化', { targetChanged: true });
        }
        const directory = await mkdtemp(path.join(tmpdir(), 'dcr-approved-message-')).catch(
            () => null,
        );
        if (!directory) return failed('无法创建审批提交消息文件');
        try {
            const messageFile = path.join(directory, 'COMMIT_EDITMSG');
            await writeFile(messageFile, `${message}\n`, 'utf8');
            for (const [hookName, hookArgs] of [
                ['pre-commit', []],
                ['prepare-commit-msg', [messageFile, 'message']],
                ['commit-msg', [messageFile]],
            ] as const) {
                const hook = await this.runGitHook(hookName, [...hookArgs]);
                if (hook.processTreeStopped === false) {
                    return failed(
                        `Git 提交钩子（${hookName}）退出后无法确认进程树完全停止，已保留现场`,
                        { verificationFailed: true },
                    );
                }
                if (hook.code !== 0) return failed(describeProcess(hook));
            }
            const afterHooks = await git(this.root, ['write-tree']);
            if (afterHooks.processTreeStopped === false) {
                return failed('Git write-tree 退出后无法确认进程树完全停止，已保留现场', {
                    verificationFailed: true,
                });
            }
            if (afterHooks.code !== 0 || afterHooks.stdout.trim() !== tree)
                return failed('Git 提交钩子改变了已核验的提交树');
            if (!(await this.matchesApprovalTarget(target)))
                return failed('Git 审批目标在提交钩子期间变化', { targetChanged: true });
            const signing = await git(this.root, ['config', '--bool', '--get', 'commit.gpgsign']);
            if (signing.code !== 0 && signing.code !== 1) return failed(describeProcess(signing));
            const created = await git(this.root, [
                'commit-tree',
                tree,
                '-p',
                target.base,
                ...(signing.stdout.trim() === 'true' ? ['-S'] : []),
                '-F',
                messageFile,
            ]);
            if (created.processTreeStopped === false) {
                return failed('Git commit-tree 退出后无法确认进程树完全停止，已保留现场', {
                    verificationFailed: true,
                });
            }
            const oid = created.stdout.trim();
            if (created.code !== 0 || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(oid))
                return failed(describeProcess(created));
            let sent = false;
            let changed = false;
            const updated = await runProcess(
                'git',
                ['update-ref', '-m', `commit: ${message.split(/\r?\n/)[0] ?? ''}`, '--stdin'],
                {
                    cwd: this.root,
                    timeoutMs: VCS_TIMEOUT_MS,
                    killTreeOnExit: true,
                    input: {
                        initial: `start\noption no-deref\nupdate ${target.ref} ${oid} ${target.base}\nprepare\n`,
                        reply: (line) =>
                            line === 'prepare: ok'
                                ? (async () => {
                                      changed = !(await this.matchesApprovalTarget(target));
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
            if (changed || (!sent && !(await this.matchesApprovalTarget(target)))) {
                return failed('Git 审批目标引用或基线在提交事务期间变化', { targetChanged: true });
            }
            if (updated.code !== 0 || !/^commit: ok$/m.test(updated.stdout.replaceAll('\r', ''))) {
                if (!sent)
                    return failed(describeProcess(updated), {
                        outOfDate: /cannot lock ref|index\.lock/i.test(updated.stderr),
                    });
                const actual = await git(this.root, ['rev-parse', '--verify', target.ref]);
                if (
                    actual.processTreeStopped === false ||
                    actual.code !== 0 ||
                    actual.stdout.trim() !== oid
                ) {
                    return failed(describeProcess(updated), { verificationFailed: true });
                }
            }
            const postCommit = await this.runGitHook('post-commit').catch(() => undefined);
            if (postCommit?.processTreeStopped === false) {
                return {
                    success: false,
                    commitRevision: oid,
                    outOfDate: false,
                    verificationFailed: true,
                    errorOutput: 'Git post-commit 钩子退出后无法确认进程树完全停止，已保留现场',
                };
            }
            return { success: true, commitRevision: oid, outOfDate: false, errorOutput: '' };
        } finally {
            await rm(directory, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    async getCommitProbe(_paths: string[]): Promise<string | null> {
        return this.getCurrentBase();
    }

    async readFileAt(revision: string, relPath: string): Promise<string | null> {
        const rev = revision.trim();
        if (!/^[0-9a-fA-F]+$/.test(rev)) return null;
        const target = toRepoRelative(relPath);
        if (target.length === 0) return null;
        const result = await git(this.root, ['show', `${rev}:${target}`]);
        return result.code === 0 ? result.stdout : null;
    }

    async getBlobHashAt(revision: string, relPath: string): Promise<string | null> {
        const rev = revision.trim();
        if (!/^[0-9a-fA-F]+$/.test(rev)) return null;
        const target = toRepoRelative(relPath);
        if (target.length === 0) return null;
        const result = await git(this.root, [
            '--literal-pathspecs',
            'ls-tree',
            '-z',
            rev,
            '--',
            target,
        ]);
        if (result.code !== 0 || !result.stdout) return null;
        const match = /^\d{6} blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(result.stdout);
        return match && toRepoRelative(match[2] ?? '') === target ? (match[1] ?? null) : null;
    }

    async listCommitPaths(revision: string): Promise<string[] | null> {
        const rev = revision.trim();
        if (!/^[0-9a-fA-F]+$/.test(rev)) return null;
        const result = await git(this.root, [
            'diff-tree',
            '-m',
            '-r',
            '--root',
            '--no-commit-id',
            '--name-only',
            '-z',
            rev,
        ]);
        if (result.code !== 0 || result.truncated) return null;
        return result.stdout
            .split('\0')
            .map((item) => item.trim())
            .filter((item) => item.length > 0)
            .map(toRepoRelative);
    }

    async businessChangesBetween(
        fromRevision: string,
        toRevision: string,
    ): Promise<string[] | null> {
        const from = fromRevision.trim();
        const to = toRevision.trim();
        if (!/^[0-9a-fA-F]+$/.test(from) || !/^[0-9a-fA-F]+$/.test(to)) return null;
        if (from === to) return [];
        const result = await git(this.root, [
            'diff',
            '--name-only',
            '-z',
            from,
            to,
            '--',
            '.',
            ':(exclude).ai-review',
        ]);
        if (result.code !== 0 || result.truncated) return null;
        return result.stdout
            .split('\0')
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
    }

    async authorStats(paths: string[], limit = 500): Promise<AuthorStats> {
        // Git 即使在 -- 后仍解析 pathspec，补丁提供的路径必须按字面匹配。
        const scoped = [
            ...new Set(
                paths
                    .map(toRepoRelative)
                    .filter((item) => item.length > 0 && !isAiReviewPath(item)),
            ),
        ];
        const scope: AuthorStats['scope'] = scoped.length > 0 ? 'tracked' : 'repo';
        const cap = `-${String(Math.max(1, Math.trunc(limit)))}`;
        const logArgs = ['log', '--no-merges', cap, '--format=%aN%x1f%aE'];
        if (scope === 'tracked') logArgs.push('--', ...scoped.map((item) => `:(literal)${item}`));
        const logResult = await git(this.root, logArgs);
        const statusResult = await git(this.root, [
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
        ]);
        const pendingFiles =
            statusResult.code === 0
                ? parseGitPorcelainZ(statusResult.stdout).filter(acceptedDirtyPath).length
                : 0;
        if (logResult.code !== 0) {
            return {
                buckets: [],
                historyCommits: 0,
                pendingFiles,
                diagnostic: describeProcess(logResult).slice(0, 200),
                scope,
            };
        }
        const buckets = tallyAuthors(logResult.stdout);
        return {
            buckets,
            historyCommits: buckets.reduce((sum, bucket) => sum + bucket.commits, 0),
            pendingFiles,
            scope,
        };
    }

    deriveApprovalCommit(input: ApprovalDeriveInput): Promise<ApprovalCommitLookup> {
        return deriveGitApprovalCommit(this, input);
    }

    async getCurrentBranch(): Promise<string | null> {
        const result = await git(this.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
        if (result.code !== 0) return null;
        const branch = result.stdout.trim();
        return branch && branch !== 'HEAD' ? branch : null;
    }

    async checkoutBranch(branch: string): Promise<void> {
        const res = await git(this.root, ['checkout', '-q', '--force', branch]);
        if (res.code !== 0) throw new Error(`git checkout ${branch} 失败：${describeProcess(res)}`);
    }

    hasActiveGitOperation(): Promise<boolean> {
        return hasGitMarkers(this.root, ALL_GIT_OP_MARKERS);
    }

    hasNonMergeGitOperation(): Promise<boolean> {
        return hasGitMarkers(this.root, NON_MERGE_GIT_OP_MARKERS);
    }

    /** 清理 MERGE_HEAD / MERGE_MSG / MERGE_MODE 并重置非 .ai-review 索引项（保留工作区文件），使最终提交为单父线性提交且无残留未合并/过期暂存项。 */
    async clearMergeState(): Promise<void> {
        const pathsRes = await git(this.root, [
            'rev-parse',
            ...MERGE_STATE_MARKERS.flatMap((file) => ['--git-path', file]),
        ]);
        if (pathsRes.code !== 0) {
            throw new Error(`无法定位 Git 合并状态文件：${describeProcess(pathsRes)}`);
        }
        const resolvedPaths = pathsRes.stdout
            .trimEnd()
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        for (const rel of resolvedPaths) {
            await rm(path.resolve(this.root, rel), { force: true });
        }
        const mergeHeadFile = resolvedPaths[0] ? path.resolve(this.root, resolvedPaths[0]) : '';
        if (mergeHeadFile && existsSync(mergeHeadFile)) {
            throw new Error('清理 MERGE_HEAD 失败：合并状态文件仍然存在');
        }
        const reset = await git(this.root, [
            'reset',
            '-q',
            'HEAD',
            '--',
            '.',
            ':(exclude).ai-review',
        ]);
        if (reset.code !== 0 && !/did not match any file\(s\) known to git/i.test(reset.stderr)) {
            throw new Error(`清理合并索引失败：${describeProcess(reset)}`);
        }
    }

    async abortMerge(): Promise<void> {
        const mergeHeadRes = await git(this.root, ['rev-parse', '--git-path', 'MERGE_HEAD']);
        const hasMerge =
            mergeHeadRes.code === 0 &&
            mergeHeadRes.stdout.trim().length > 0 &&
            existsSync(path.resolve(this.root, mergeHeadRes.stdout.trim()));
        if (!hasMerge) return;
        const aborted = await git(this.root, ['merge', '--abort']);
        if (aborted.code !== 0) {
            await this.clearMergeState();
            const reset = await git(this.root, ['reset', '-q', '--', '.']);
            if (reset.code !== 0) throw new Error(`中止合并失败：${describeProcess(aborted)}`);
        }
    }

    async getTreeHash(revision = 'HEAD'): Promise<string | null> {
        const result = await git(this.root, ['rev-parse', `${revision}^{tree}`]);
        return result.code === 0 ? result.stdout.trim() : null;
    }

    async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
        const result = await git(this.root, ['merge-base', '--is-ancestor', ancestor, descendant]);
        return result.code === 0;
    }

    async resetHard(revision: string, options?: { includeAiReview?: boolean }): Promise<void> {
        await this.abortMerge().catch(() => undefined);
        const res = await git(this.root, ['reset', '--hard', revision]);
        if (res.code !== 0)
            throw new Error(`git reset --hard ${revision} 失败：${describeProcess(res)}`);
        const cleanArgs = options?.includeAiReview
            ? ['clean', '-fdq']
            : ['clean', '-fdq', '-e', '.ai-review'];
        const cleaned = await git(this.root, cleanArgs);
        if (cleaned.code !== 0) throw new Error(`git clean 失败：${describeProcess(cleaned)}`);
        await rm(reviewTmpDirPath(this.root), {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
        });
    }

    async revertAllToPreHead(preHead: string, includeAiReview: boolean): Promise<void> {
        await this.resetHard(preHead, { includeAiReview });
    }

    async syncAndGetLatestBase(): Promise<SyncResult> {
        const before = await this.getCurrentBase();
        const remotes = await git(this.root, ['remote']);
        if (remotes.code !== 0) {
            return {
                base: before,
                synced: false,
                failed: true,
                message: `无法列出远端：${describeProcess(remotes)}`,
            };
        }
        const remoteList = remotes.stdout
            .split(/\r?\n/)
            .map((r) => r.trim())
            .filter(Boolean);
        if (remoteList.length === 0) {
            return {
                base: before,
                synced: false,
                message: '本地仓库没有远端，跳过同步（使用当前 HEAD 作为基线）',
            };
        }
        const targetBranch = this.baseBranch.trim();
        if (targetBranch.length > 0) {
            const currentBranch = await this.getCurrentBranch();
            if (!currentBranch) {
                return {
                    base: before,
                    synced: false,
                    failed: true,
                    message: 'Git 仓库处于 detached HEAD，无法对齐目标 baseBranch',
                };
            }
            if (currentBranch !== targetBranch) {
                return {
                    base: before,
                    synced: false,
                    failed: true,
                    message: `当前检出分支（${currentBranch}）与配置的 baseBranch（${targetBranch}）不一致，请先切换分支或清空 baseBranch`,
                };
            }
            const trackingRemote = await git(this.root, [
                'config',
                '--get',
                `branch.${targetBranch}.remote`,
            ]);
            const remoteName =
                trackingRemote.code === 0 && trackingRemote.stdout.trim()
                    ? trackingRemote.stdout.trim()
                    : remoteList.includes('origin')
                      ? 'origin'
                      : remoteList.length === 1
                        ? remoteList[0]!
                        : '';
            if (!remoteName) {
                return {
                    base: before,
                    synced: false,
                    failed: true,
                    message: `分支 ${targetBranch} 未配置跟踪远端且存在多个远端（${remoteList.join(', ')}），无法确定同步目标`,
                };
            }
            const fetch = await git(this.root, ['fetch', remoteName, targetBranch]);
            if (fetch.timedOut || fetch.aborted || fetch.processTreeStopped === false) {
                return {
                    base: null,
                    synced: false,
                    uncertain: true,
                    message: `同步中断、超时或进程树未确认停止，基线状态不明：${describeProcess(fetch)}`,
                };
            }
            if (fetch.code !== 0) {
                return {
                    base: before,
                    synced: false,
                    failed: true,
                    message: `同步失败：${describeProcess(fetch)}`,
                };
            }
            // 已显式 fetch <remote> <targetBranch> 至 FETCH_HEAD，直接 ff-only 合并以避免无 upstream tracking 报错
            const merge = await git(this.root, ['merge', '--ff-only', 'FETCH_HEAD']);
            if (merge.timedOut || merge.aborted || merge.processTreeStopped === false) {
                return {
                    base: null,
                    synced: false,
                    uncertain: true,
                    message: `合并基线中断、超时或进程树未确认停止，状态不明：${describeProcess(merge)}`,
                };
            }
            if (merge.code !== 0) {
                return {
                    base: before,
                    synced: false,
                    failed: true,
                    message: `同步失败：${describeProcess(merge)}`,
                };
            }
            const base = await this.getCurrentBase();
            if (!base) {
                return {
                    base: null,
                    synced: false,
                    uncertain: true,
                    message: `同步后无法读取 ${targetBranch} 当前 HEAD`,
                };
            }
            return {
                base,
                synced: base !== before,
                message:
                    base === before
                        ? '已是最新基线'
                        : `已同步 ${targetBranch} 到 ${String(base).slice(0, 12)}`,
            };
        }
        const upstream = await git(this.root, [
            'rev-parse',
            '--abbrev-ref',
            '--symbolic-full-name',
            '@{u}',
        ]);
        if (upstream.code !== 0) {
            return {
                base: before,
                synced: false,
                message: '当前分支没有 upstream，跳过同步（使用当前 HEAD 作为基线）',
            };
        }
        const pull = await git(this.root, ['pull', '--ff-only']);
        if (pull.timedOut || pull.aborted || pull.processTreeStopped === false) {
            return {
                base: null,
                synced: false,
                uncertain: true,
                message: `同步中断、超时或进程树未确认停止，基线状态不明：${describeProcess(pull)}`,
            };
        }
        if (pull.code !== 0) {
            return {
                base: before,
                synced: false,
                failed: true,
                message: `同步失败：${describeProcess(pull)}`,
            };
        }
        const base = await this.getCurrentBase();
        if (base === null) {
            return {
                base: null,
                synced: false,
                uncertain: true,
                message: '同步后无法读取当前 HEAD，基线状态不明',
            };
        }
        return {
            base,
            synced: base !== before,
            message:
                base === before ? '已是最新基线' : `已同步到最新基线 ${String(base).slice(0, 12)}`,
        };
    }

    async applyPatch(patchPath: string, threeWay: boolean): Promise<ApplyPatchResult> {
        if (!existsSync(patchPath))
            return { ok: false, conflict: false, message: `补丁不存在：${patchPath}` };
        const strip = await patchStripForFile(patchPath);
        const args = threeWay
            ? [
                  '-c',
                  'apply.whitespace=nowarn',
                  'apply',
                  '--3way',
                  strip,
                  '--binary',
                  '--',
                  patchPath,
              ]
            : [
                  '-c',
                  'apply.whitespace=nowarn',
                  'apply',
                  '--check',
                  strip,
                  '--binary',
                  '--',
                  patchPath,
              ];
        if (!threeWay) {
            const check = await git(this.root, args);
            if (check.code !== 0) {
                return {
                    ok: false,
                    conflict: true,
                    message: tailLines(describeProcess(check), 80),
                };
            }
            const apply = await git(this.root, [
                '-c',
                'apply.whitespace=nowarn',
                'apply',
                strip,
                '--binary',
                '--',
                patchPath,
            ]);
            return apply.code === 0
                ? { ok: true, conflict: false, message: '补丁已应用到工作区' }
                : { ok: false, conflict: true, message: tailLines(describeProcess(apply), 80) };
        }
        const apply = await git(this.root, args);
        return apply.code === 0
            ? { ok: true, conflict: false, message: '补丁已三方应用' }
            : { ok: false, conflict: true, message: tailLines(describeProcess(apply), 80) };
    }

    async applyPatchForApproval(
        patchPath: string,
        signal?: AbortSignal,
    ): Promise<ApprovalPatchAttempt> {
        const options = {
            cwd: this.root,
            timeoutMs: VCS_TIMEOUT_MS,
            env: { LC_ALL: 'C' },
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        };
        const strip = await patchStripForFile(patchPath);
        // AC-APPROVE-01：显式关闭空白改写与误报错，并按补丁头剥离层应用，避免全局 apply.whitespace 或 -p0 Unified Diff 破坏严格应用。
        const checked = await runProcess(
            'git',
            [
                '--no-optional-locks',
                '-c',
                'core.quotepath=false',
                '-c',
                'color.ui=false',
                '-c',
                'apply.whitespace=nowarn',
                'apply',
                '--check',
                strip,
                '--binary',
                '--',
                patchPath,
            ],
            options,
        );
        if (checked.processTreeStopped === false) {
            return {
                ok: false,
                conflict: false,
                workspace: 'unknown',
                message: `git apply --check 退出后无法确认进程树完全停止，已保留现场：${tailLines(describeProcess(checked), 80)}`,
            };
        }
        if (checked.code !== 0) {
            return {
                ok: false,
                conflict: checked.code !== null,
                workspace: 'untouched',
                canMerge:
                    checked.code === 1 &&
                    /^error: patch failed:/m.test(checked.stderr) &&
                    !checked.stderr
                        .split(/\r?\n/)
                        .some(
                            (line) =>
                                line.startsWith('error:') &&
                                !/^error: (?:patch failed:|.+: patch does not apply$)/.test(line),
                        ),
                message: tailLines(describeProcess(checked), 80),
            };
        }
        const applied = await runProcess(
            'git',
            [
                '--no-optional-locks',
                '-c',
                'core.quotepath=false',
                '-c',
                'color.ui=false',
                '-c',
                'apply.whitespace=nowarn',
                'apply',
                strip,
                '--binary',
                '--',
                patchPath,
            ],
            options,
        );
        if (applied.processTreeStopped === false) {
            return {
                ok: false,
                conflict: false,
                workspace: 'unknown',
                message: `git apply 退出后无法确认进程树完全停止，已保留现场：${tailLines(describeProcess(applied), 80)}`,
            };
        }
        return applied.code === 0
            ? { ok: true, conflict: false, workspace: 'applied', message: '补丁已应用到工作区' }
            : {
                  ok: false,
                  conflict: false,
                  workspace: 'unknown',
                  message: tailLines(describeProcess(applied), 80),
              };
    }

    async checkPatch(patchPath: string): Promise<ApplyPatchResult> {
        if (!existsSync(patchPath))
            return { ok: false, conflict: false, message: `补丁不存在：${patchPath}` };
        const strip = await patchStripForFile(patchPath);
        const check = await git(this.root, [
            '-c',
            'apply.whitespace=nowarn',
            'apply',
            '--check',
            strip,
            '--binary',
            '--',
            patchPath,
        ]);
        return check.code === 0
            ? { ok: true, conflict: false, message: '补丁可应用到当前基线' }
            : { ok: false, conflict: true, message: tailLines(describeProcess(check), 40) };
    }

    async exportWorkingTreeDiff(base: string, paths: string[]): Promise<string> {
        const rel = [
            ...new Set(
                paths
                    .map((item) => normalizeCommitPath(this.root, item))
                    .filter((item) => item.length > 0),
            ),
        ];
        if (rel.length === 0) return '';
        const existing = rel.filter((item) => existsSync(path.join(this.root, item)));
        if (existing.length > 0) {
            await git(this.root, ['--literal-pathspecs', 'add', '-N', '--', ...existing]).catch(
                () => undefined,
            );
        }
        // AC-APPROVE-01：强制开启 a/ b/ 前缀，防止用户全局 diff.noprefix=true 导出无前缀补丁破坏下游预检与三方合并。
        const diff = await git(this.root, [
            '-c',
            'diff.noprefix=false',
            '--literal-pathspecs',
            'diff',
            '--binary',
            '--no-ext-diff',
            base,
            '--',
            ...rel,
        ]);
        await git(this.root, ['--literal-pathspecs', 'reset', '-q', '--', ...rel]).catch(
            () => undefined,
        );
        if (diff.code !== 0) throw new Error(`导出工作区 diff 失败：${describeProcess(diff)}`);
        return diff.stdout;
    }

    async revertBusinessWorkspace(): Promise<void> {
        const reset = await git(this.root, ['reset', '-q', '--', '.']);
        if (reset.code !== 0) throw new Error(`git reset 失败：${describeProcess(reset)}`);
        const checkout = await git(this.root, ['checkout', '--', '.', ':(exclude).ai-review']);
        if (
            checkout.code !== 0 &&
            !/did not match any file\(s\) known to git/i.test(checkout.stderr)
        ) {
            throw new Error(`git checkout 还原业务目录失败：${describeProcess(checkout)}`);
        }
        const clean = await git(this.root, ['clean', '-fdq', '-e', '.ai-review']);
        if (clean.code !== 0)
            throw new Error(`git clean 清理未跟踪文件失败：${describeProcess(clean)}`);
        await rm(reviewTmpDirPath(this.root), {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
        });
    }

    /**
     * 在系统临时目录初始化隔离只读 alternates 仓库计算跨版本 diff，绝不向真实仓库 .git/worktrees 或 .git/objects 写入。
     */
    private async withIsolatedDiffRepo<T>(
        base: string,
        run: (dir: string) => Promise<T>,
    ): Promise<T> {
        const commonDirRes = await git(this.root, ['rev-parse', '--git-common-dir']);
        if (commonDirRes.code !== 0 || !commonDirRes.stdout.trim()) {
            throw new Error(`无法定位 Git 对象目录：${describeProcess(commonDirRes)}`);
        }
        const gitCommonDir = path.resolve(this.root, commonDirRes.stdout.trim());
        const objectsDir = path.join(gitCommonDir, 'objects');
        const dir = path.join(tmpdir(), 'dsh-code-review-diff', randomUUID());
        await mkdir(dir, { recursive: true });
        try {
            const init = await git(dir, ['init', '-q']);
            if (init.code !== 0)
                throw new Error(`无法初始化临时 diff 仓库：${describeProcess(init)}`);
            const altFile = path.join(dir, '.git', 'objects', 'info', 'alternates');
            await mkdir(path.dirname(altFile), { recursive: true });
            await writeFile(altFile, `${objectsDir.replaceAll('\\', '/')}\n`, 'utf8');
            const checkout = await git(dir, ['checkout', '-q', '--detach', base]);
            if (checkout.code !== 0)
                throw new Error(`无法检出临时 diff 基线 ${base}：${describeProcess(checkout)}`);
            return await run(dir);
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    private async materialize(dir: string, patchPath: string, label: string): Promise<string> {
        const strip = await patchStripForFile(patchPath);
        const apply = await git(dir, [
            '-c',
            'apply.whitespace=nowarn',
            'apply',
            strip,
            '--binary',
            '--',
            patchPath,
        ]);
        if (apply.code !== 0) throw new Error(`${label}补丁应用失败：${describeProcess(apply)}`);
        await git(dir, ['add', '-A']);
        const commit = await git(dir, [
            '-c',
            'user.name=AI Review Diff',
            '-c',
            'user.email=ai-review@local',
            'commit',
            '-q',
            '--no-verify',
            '-m',
            label,
        ]);
        if (commit.code !== 0) throw new Error(`${label}临时提交失败：${describeProcess(commit)}`);
        const head = await git(dir, ['rev-parse', 'HEAD']);
        return head.stdout.trim();
    }

    /** 将共享快照中的补丁文本落盘到临时目录，确保 /diff 绝不读取工作区未提交磁盘补丁。 */
    private async withTempPatches<T>(
        fromPatchText: string,
        toPatchText: string,
        run: (fromFile: string, toFile: string) => Promise<T>,
    ): Promise<T> {
        const scratch = await mkdtemp(path.join(tmpdir(), 'dsh-diff-patches-'));
        try {
            const fromFile = path.join(scratch, 'from.patch');
            const toFile = path.join(scratch, 'to.patch');
            await writeFile(fromFile, fromPatchText, 'utf8');
            await writeFile(toFile, toPatchText, 'utf8');
            return await run(fromFile, toFile);
        } finally {
            await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    async computeInterRevisionDiff(input: DiffInput): Promise<InterRevisionDiff> {
        const sameBase = input.fromBase === input.toBase;
        if (sameBase) {
            try {
                const unifiedDiff = await this.withTempPatches(
                    input.fromPatchText,
                    input.toPatchText,
                    (fromFile, toFile) =>
                        this.withIsolatedDiffRepo(input.fromBase, async (dir) => {
                            const left = await this.materialize(
                                dir,
                                fromFile,
                                `rev ${String(input.fromRevision)}`,
                            );
                            await git(dir, ['reset', '--hard', input.fromBase]);
                            await git(dir, ['clean', '-fdq', '-e', '.ai-review']);
                            const right = await this.materialize(
                                dir,
                                toFile,
                                `rev ${String(input.toRevision)}`,
                            );
                            const diff = await git(dir, [
                                '-c',
                                'diff.noprefix=false',
                                'diff',
                                '--no-ext-diff',
                                '--binary',
                                left,
                                right,
                            ]);
                            if (diff.code !== 0) throw new Error(describeProcess(diff));
                            return diff.stdout;
                        }),
                );
                return {
                    resolutionMode: 'same_base_direct',
                    unifiedDiff,
                    fromRevision: input.fromRevision,
                    toRevision: input.toRevision,
                    fromBase: input.fromBase,
                    toBase: input.toBase,
                    notes: ['两版基线相同，已直接比较两个版本的最终代码树。'],
                };
            } catch (error) {
                return buildHunkFallbackDiff(
                    input.fromRevision,
                    input.toRevision,
                    input.fromBase,
                    input.toBase,
                    input.fromPatchText,
                    input.toPatchText,
                    [
                        `同基线直接比较失败：${error instanceof Error ? error.message : String(error)}`,
                    ],
                );
            }
        }

        try {
            const unifiedDiff = await this.withTempPatches(
                input.fromPatchText,
                input.toPatchText,
                (fromFile, toFile) =>
                    this.withIsolatedDiffRepo(input.toBase, async (dir) => {
                        const fromStrip = await patchStripForFile(fromFile);
                        const appliable = await git(dir, [
                            '-c',
                            'apply.whitespace=nowarn',
                            'apply',
                            '--3way',
                            fromStrip,
                            '--binary',
                            '--',
                            fromFile,
                        ]);
                        if (appliable.code !== 0) {
                            throw new Error(`旧补丁无法三方应用：${describeProcess(appliable)}`);
                        }
                        await git(dir, ['add', '-A']);
                        const commit = await git(dir, [
                            '-c',
                            'user.name=AI Review Diff',
                            '-c',
                            'user.email=ai-review@local',
                            'commit',
                            '-q',
                            '--no-verify',
                            '-m',
                            `rev ${String(input.fromRevision)} on ${input.toBase}`,
                        ]);
                        if (commit.code !== 0)
                            throw new Error(`旧版本临时提交失败：${describeProcess(commit)}`);
                        const left = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
                        await git(dir, ['reset', '--hard', input.toBase]);
                        await git(dir, ['clean', '-fdq', '-e', '.ai-review']);
                        const right = await this.materialize(
                            dir,
                            toFile,
                            `rev ${String(input.toRevision)}`,
                        );
                        const diff = await git(dir, [
                            '-c',
                            'diff.noprefix=false',
                            'diff',
                            '--no-ext-diff',
                            '--binary',
                            left,
                            right,
                        ]);
                        if (diff.code !== 0) throw new Error(describeProcess(diff));
                        return diff.stdout;
                    }),
            );
            return {
                resolutionMode: 'cross_base_3way_clean',
                unifiedDiff,
                fromRevision: input.fromRevision,
                toRevision: input.toRevision,
                fromBase: input.fromBase,
                toBase: input.toBase,
                notes: [`旧补丁已三方应用到新基线 ${input.toBase}，增量对比基于新基线的代码树。`],
            };
        } catch (error) {
            return buildHunkFallbackDiff(
                input.fromRevision,
                input.toRevision,
                input.fromBase,
                input.toBase,
                input.fromPatchText,
                input.toPatchText,
                [
                    `基线已迁移（${input.fromBase} → ${input.toBase}）且旧补丁无法干净三方应用。`,
                    error instanceof Error ? error.message : String(error),
                ],
            );
        }
    }

    async atomicCommit(input: CommitInput): Promise<CommitResult> {
        if (input.gitTarget && !(await this.matchesApprovalTarget(input.gitTarget))) {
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
        const stagingPaths = [
            ...new Set(paths.map((item) => normalizeCommitPath(this.root, item))),
        ];
        const deletionPaths = [
            ...new Set(deletions.map((item) => normalizeCommitPath(this.root, item))),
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
            const absolute = path.isAbsolute(deletion) ? deletion : path.join(this.root, deletion);
            await rm(absolute, { force: true }).catch(() => undefined);
        }
        const fail = async (errorOutput: string): Promise<CommitResult> => {
            // 回退本次暂存范围，保留范围外原先存在的索引条目。
            await git(this.root, ['reset', '-q', '--', ...allowed]).catch(() => undefined);
            return { success: false, commitRevision: null, outOfDate: false, errorOutput };
        };
        const add = await git(this.root, ['add', '-A', '--', ...allowed]);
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
        const planned = input.gitTarget ? await git(this.root, ['write-tree']) : undefined;
        if (
            planned &&
            (planned.code !== 0 || !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(planned.stdout.trim()))
        ) {
            return fail(`无法写出审批提交树：${describeProcess(planned)}`);
        }
        const tree = planned?.stdout.trim();
        const stagedDiff = (args: string[]): Promise<ProcessResult> =>
            input.gitTarget && tree
                ? git(this.root, ['diff-tree', '-r', ...args, input.gitTarget.base, tree])
                : git(this.root, ['diff', '--cached', ...args]);
        const stagedList = await stagedDiff(['--name-only', '-z']);
        if (stagedList.code !== 0) {
            return fail(`无法读取暂存区，拒绝提交：${describeProcess(stagedList)}`);
        }
        const stagedFiles = stagedList.stdout
            .split('\0')
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        const unexpected = stagedFiles.filter(
            (line) => !allowed.some((item) => line === item || line.startsWith(`${item}/`)),
        );
        if (unexpected.length > 0) {
            return fail(
                `暂存区包含指定路径之外的条目，已拒绝提交：\n${unexpected.slice(0, 20).join('\n')}`,
            );
        }
        const indexResult = await git(this.root, ['ls-files', '-s', '-z', '--', ...allowed]);
        if (indexResult.code !== 0) {
            return fail(`无法读取索引，拒绝提交：${describeProcess(indexResult)}`);
        }
        const verifiedTree = tree
            ? await git(this.root, [
                  'ls-tree',
                  '-rz',
                  '--format=%(objectmode) %(objectname) 0%x09%(path)',
                  tree,
                  '--',
                  ...allowed,
              ])
            : undefined;
        if (verifiedTree && verifiedTree.code !== 0)
            return fail(`无法核对审批提交树：${describeProcess(verifiedTree)}`);
        const index = parseStagedIndex(verifiedTree?.stdout ?? indexResult.stdout);
        const fileMode =
            process.platform !== 'win32'
                ? true
                : (await git(this.root, ['config', '--get', 'core.filemode'])).stdout.trim() ===
                  'true';
        const problems: string[] = [];
        for (const expected of input.verifyEntries ?? []) {
            const rel = normalizeCommitPath(this.root, expected.path);
            const entry = index.get(rel);
            if (!entry) {
                problems.push(`缺少暂存条目：${rel}`);
                continue;
            }
            if (entry.hash !== expected.blobHash) {
                problems.push(`暂存内容与已审核内容不一致：${rel}`);
            }
            if (fileMode && expected.mode && entry.mode !== expected.mode) {
                problems.push(
                    `暂存模式与已审核模式不一致：${rel}（${entry.mode} ≠ ${expected.mode}）`,
                );
            }
        }
        for (const deleted of input.verifyDeletions ?? []) {
            const rel = normalizeCommitPath(this.root, deleted);
            if (index.has(rel)) problems.push(`删除未在暂存区生效：${rel}`);
        }
        if ((input.verifyEntries?.length ?? 0) > 0 || (input.verifyDeletions?.length ?? 0) > 0) {
            const verified = new Set([
                ...(input.verifyEntries ?? []).map((entry) =>
                    normalizeCommitPath(this.root, entry.path),
                ),
            ]);
            const deletedSet = new Set(
                (input.verifyDeletions ?? []).map((entry) => normalizeCommitPath(this.root, entry)),
            );
            // 重命名和复制记录有两个路径字段，必须按状态读取，避免下一个记录错位。
            const changed = await stagedDiff(['--name-status', '-z']);
            if (changed.code !== 0) {
                return fail(`无法读取暂存变更，拒绝提交：${describeProcess(changed)}`);
            }
            const tokens = changed.stdout.split('\0');
            for (let idx = 0; idx < tokens.length; ) {
                const status = tokens[idx] ?? '';
                idx += 1;
                if (!status) continue;
                const takesTwoPaths = status.startsWith('R') || status.startsWith('C');
                const first = tokens[idx] ?? '';
                idx += 1;
                const second = takesTwoPaths ? (tokens[idx] ?? '') : '';
                if (takesTwoPaths) idx += 1;
                if (status.startsWith('D')) {
                    if (first && !deletedSet.has(first))
                        problems.push(`暂存删除未列入核对集合：${first}`);
                    continue;
                }
                if (takesTwoPaths) {
                    if (first && !deletedSet.has(first))
                        problems.push(`重命名旧路径未列入删除核对集合：${first}`);
                    if (second && !verified.has(second))
                        problems.push(`暂存条目未列入核对集合（疑似夹带）：${second}`);
                    continue;
                }
                if (first && !verified.has(first))
                    problems.push(`暂存条目未列入核对集合（疑似夹带）：${first}`);
            }
        }
        if (problems.length > 0) {
            return fail(
                `已审核内容与暂存区不一致，已拒绝提交：\n${problems.slice(0, 20).join('\n')}`,
            );
        }
        const staged = await stagedDiff(['--quiet']);
        if (staged.code === 0) {
            return {
                success: false,
                commitRevision: null,
                outOfDate: false,
                errorOutput: '没有可提交的改动',
            };
        }
        if (staged.code !== 1) return fail(`无法确认提交树差异：${describeProcess(staged)}`);
        const restorePreparation = async (): Promise<void> => {
            const current = await git(this.root, ['ls-files', '-s', '-z', '--', ...allowed]);
            if (current.code !== 0 || current.stdout !== indexResult.stdout)
                throw new Error('提交失败后本轮暂存项发生变化');
            const restored = await git(this.root, ['reset', '-q', '--', ...allowed]);
            if (restored.code !== 0)
                throw new Error(`无法撤销本轮暂存项：${describeProcess(restored)}`);
        };
        if (input.gitTarget && tree) {
            const result = await this.commitApprovedTree(input.gitTarget, tree, input.message);
            return result.success ? result : { ...result, restorePreparation };
        }
        const commit = await git(this.root, ['commit', '-m', input.message]);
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
        const head = await git(this.root, ['rev-parse', 'HEAD']);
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
}
