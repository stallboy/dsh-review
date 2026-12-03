/**
 * Git VCS 适配器：
 * 封装干净工作区检测（含 -z 重命名与 .tmp）、安全同步、严格/三方应用、隔离 alternates 跨版对比与审批状态查询；
 * 原子提交与 Hook 调度已抽离至 `vcs/git-commit.ts`。
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isAiReviewPath } from '@dsh-review/protocol';
import { buildHunkFallbackDiff } from '../domain/patch.js';
import { runProcess, tailLines } from '../runtime/shell.js';
import type {
    ApplyPatchResult,
    ApprovalCommitLookup,
    AuthorStats,
    InterRevisionDiff,
} from '../domain/types.js';
import { deriveGitApprovalCommit } from './commit-derive.js';
import { atomicGitCommit } from './git-commit.js';
import { detectPatchStrip } from './git-temp-patch.js';
import {
    acceptedDirtyPath,
    describeProcess,
    git,
    hasReviewTmpDir,
    normalizeCommitPath,
    parseGitConfigListZ,
    parseGitPorcelainZ,
    REVIEW_TMP_REL,
    reviewTmpDirPath,
    tallyAuthors,
    toRepoRelative,
    VCS_TIMEOUT_MS,
    type ActiveGitOperation,
    type ApprovalDeriveInput,
    type ApprovalPatchAttempt,
    type CleanResult,
    type CommitInput,
    type CommitResult,
    type DiffInput,
    type GitApprovalTarget,
    type SyncResult,
    type VcsAdapter,
} from './types.js';

const GIT_OP_MARKERS: ReadonlyArray<
    readonly [string, Exclude<ActiveGitOperation, 'none' | 'unknown'>]
> = [
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['sequencer', 'sequencer'],
] as const;

const MERGE_STATE_MARKERS = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'] as const;

interface GitMetaPaths {
    commonDir: string;
    markers: Array<{ file: string; op: Exclude<ActiveGitOperation, 'none' | 'unknown'> }>;
}

async function patchStripForFile(patchPath: string): Promise<'-p0' | '-p1'> {
    const text = await readFile(patchPath, 'utf8').catch(() => '');
    return text ? detectPatchStrip(text) : '-p1';
}

export class GitAdapter implements VcsAdapter {
    readonly type = 'git' as const;
    private metaPathsPromise: Promise<GitMetaPaths | null> | undefined;

    constructor(
        readonly root: string,
        private readonly baseBranch = '',
    ) {}

    private resolveGitMetaPaths(): Promise<GitMetaPaths | null> {
        if (!this.metaPathsPromise) {
            this.metaPathsPromise = (async () => {
                const res = await git(this.root, [
                    'rev-parse',
                    '--git-common-dir',
                    ...GIT_OP_MARKERS.flatMap(([file]) => ['--git-path', file]),
                ]);
                if (res.code !== 0) {
                    this.metaPathsPromise = undefined;
                    return null;
                }
                const lines = res.stdout
                    .trimEnd()
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean);
                if (lines.length !== 1 + GIT_OP_MARKERS.length) {
                    this.metaPathsPromise = undefined;
                    return null;
                }
                const commonDir = path.resolve(this.root, lines[0]!);
                const markers = GIT_OP_MARKERS.map(([, op], idx) => ({
                    file: path.resolve(this.root, lines[idx + 1]!),
                    op,
                }));
                return { commonDir, markers };
            })().catch(() => {
                this.metaPathsPromise = undefined;
                return null;
            });
        }
        return this.metaPathsPromise;
    }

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
        if (dirtyPaths.length === 0) {
            return { clean: true, dirtyPaths, message: '工作区干净（忽略 .ai-review 数据）' };
        }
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
        const [rev, activeOp] = await Promise.all([
            git(this.root, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD']),
            this.getActiveGitOperation(),
        ]);
        if (activeOp !== 'none') return null;
        if (rev.code !== 0) return null;
        const [base = '', name = ''] = rev.stdout.replace(/\r/g, '').trimEnd().split('\n');
        return base && /^(?:HEAD|refs\/heads\/[^\x00-\x20\x7f]+)$/.test(name)
            ? { ref: name, base }
            : null;
    }

    async matchesApprovalTarget(target: GitApprovalTarget): Promise<boolean> {
        const current = await this.getApprovalTarget();
        return current?.ref === target.ref && current.base === target.base;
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
        return result.code === 0 && !result.truncated ? result.stdout : null;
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
        const cleanBranch = branch.trim();
        if (!cleanBranch || cleanBranch.startsWith('-') || /[\x00-\x20\x7f]/.test(cleanBranch)) {
            throw new Error(`非法 Git 分支名：${branch}`);
        }
        const res = await git(this.root, ['checkout', '-q', '--force', cleanBranch, '--']);
        if (res.code !== 0) {
            throw new Error(`git checkout ${cleanBranch} 失败：${describeProcess(res)}`);
        }
    }

    async getActiveGitOperation(): Promise<ActiveGitOperation> {
        const meta = await this.resolveGitMetaPaths();
        if (!meta) return 'unknown';
        // 优先报告非 merge 的高危进行态（如 rebase/cherry-pick/revert），其次报告 merge。
        for (const marker of meta.markers) {
            if (marker.op !== 'merge' && existsSync(marker.file)) return marker.op;
        }
        for (const marker of meta.markers) {
            if (marker.op === 'merge' && existsSync(marker.file)) return 'merge';
        }
        return 'none';
    }

    async hasActiveGitOperation(): Promise<boolean> {
        return (await this.getActiveGitOperation()) !== 'none';
    }

    async hasNonMergeGitOperation(): Promise<boolean> {
        const op = await this.getActiveGitOperation();
        return op !== 'none' && op !== 'merge';
    }

    /** 清理 MERGE_HEAD / MERGE_MSG / MERGE_MODE 并重置非 .ai-review 索引项（保留工作区文件）。 */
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
        if (res.code !== 0) {
            throw new Error(`git reset --hard ${revision} 失败：${describeProcess(res)}`);
        }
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
            return this.syncExplicitBranch(before, targetBranch, remoteList);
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

    private async syncExplicitBranch(
        before: string | null,
        targetBranch: string,
        remoteList: string[],
    ): Promise<SyncResult> {
        if (targetBranch.startsWith('-') || /[\x00-\x20\x7f]/.test(targetBranch)) {
            return {
                base: before,
                synced: false,
                failed: true,
                message: `非法的 baseBranch 配置：${targetBranch}`,
            };
        }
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
        const cfgRes = await git(this.root, ['config', '--list', '-z']);
        const configuredRemote =
            cfgRes.code === 0
                ? (parseGitConfigListZ(cfgRes.stdout)
                      .get(`branch.${targetBranch.toLowerCase()}.remote`)
                      ?.trim() ?? '')
                : '';
        const candidateRemote =
            configuredRemote && !configuredRemote.startsWith('-') ? configuredRemote : '';
        const remoteName = candidateRemote
            ? candidateRemote
            : remoteList.includes('origin')
              ? 'origin'
              : remoteList.length === 1
                ? remoteList[0]!
                : '';
        if (!remoteName || remoteName.startsWith('-')) {
            return {
                base: before,
                synced: false,
                failed: true,
                message: `分支 ${targetBranch} 未配置跟踪远端且存在多个远端（${remoteList.join(', ')}），无法确定同步目标`,
            };
        }
        const fetch = await git(this.root, ['fetch', '--', remoteName, targetBranch]);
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

    async applyPatch(patchPath: string, threeWay: boolean): Promise<ApplyPatchResult> {
        if (!existsSync(patchPath)) {
            return { ok: false, conflict: false, message: `补丁不存在：${patchPath}` };
        }
        const strip = await patchStripForFile(patchPath);
        if (!threeWay) {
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
        const apply = await git(this.root, [
            '-c',
            'apply.whitespace=nowarn',
            'apply',
            '--3way',
            strip,
            '--binary',
            '--',
            patchPath,
        ]);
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
        if (!existsSync(patchPath)) {
            return { ok: false, conflict: false, message: `补丁不存在：${patchPath}` };
        }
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
        if (diff.processTreeStopped === false) {
            throw new Error(
                `导出工作区 diff 退出后无法确认进程树完全停止：${describeProcess(diff)}`,
            );
        }
        if (diff.truncated) {
            throw new Error('导出工作区 diff 输出超过 8 MiB 上限被截断，拒绝消费不完整补丁');
        }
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
        if (clean.code !== 0) {
            throw new Error(`git clean 清理未跟踪文件失败：${describeProcess(clean)}`);
        }
        await rm(reviewTmpDirPath(this.root), {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
        });
    }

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
            if (init.code !== 0) {
                throw new Error(`无法初始化临时 diff 仓库：${describeProcess(init)}`);
            }
            const altFile = path.join(dir, '.git', 'objects', 'info', 'alternates');
            await mkdir(path.dirname(altFile), { recursive: true });
            await writeFile(altFile, `${objectsDir.replaceAll('\\', '/')}\n`, 'utf8');
            const checkout = await git(dir, ['checkout', '-q', '--detach', base]);
            if (checkout.code !== 0) {
                throw new Error(`无法检出临时 diff 基线 ${base}：${describeProcess(checkout)}`);
            }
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
                        if (commit.code !== 0) {
                            throw new Error(`旧版本临时提交失败：${describeProcess(commit)}`);
                        }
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

    atomicCommit(input: CommitInput): Promise<CommitResult> {
        return atomicGitCommit(
            {
                root: this.root,
                matchesApprovalTarget: (target) => this.matchesApprovalTarget(target),
                resolveCommonDir: async () => (await this.resolveGitMetaPaths())?.commonDir ?? null,
            },
            input,
        );
    }
}
