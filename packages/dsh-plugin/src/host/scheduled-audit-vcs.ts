import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink } from 'node:fs/promises';
import path from 'node:path';
import type { Runtime } from './api-context.js';
import type { RepoRecoveryStore } from './recovery-store.js';
import { runProcess } from './shell.js';
import { ApiError } from './types.js';
import type { ApplyPatchResult } from './types.js';
import { svnPatchReportsConflict, type VcsAdapter } from './vcs.js';

export async function matchesAuditTarget(runtime: Runtime, target: string): Promise<boolean> {
    const result = await runProcess(
        runtime.vcsType,
        runtime.vcsType === 'git'
            ? ['branch', '--show-current']
            : ['--non-interactive', 'info', '--show-item', 'relative-url', '.'],
        { cwd: runtime.root, timeoutMs: 30000, killTreeOnExit: true },
    );
    return (
        result.code === 0 && result.processTreeStopped !== false && result.stdout.trim() === target
    );
}

async function uncertain(
    runtime: Runtime,
    message: string,
    recoveryStore?: RepoRecoveryStore,
): Promise<ApiError> {
    // AC-RECOVERY-01：定时审查同步或状态核验结果不明时，抛出 RECOVERY_REQUIRED 前必须持久化恢复阻塞。
    await recoveryStore
        ?.markRecoveryRequired(runtime.root, {
            kind: 'sync',
            reason: 'SYNC_STATE_UNKNOWN',
            detail: message,
        })
        .catch(() => undefined);
    return new ApiError(409, 'conflict', message, {
        status: 'RECOVERY_REQUIRED',
        reason: 'SYNC_STATE_UNKNOWN',
        detail: message,
    });
}

export async function assertScheduledCheckout(runtime: Runtime): Promise<void> {
    const options = { cwd: runtime.root, timeoutMs: 30000, killTreeOnExit: true };
    if (runtime.vcsType === 'git') {
        const sparse = await runProcess(
            'git',
            ['config', '--bool', '--get', 'core.sparseCheckout'],
            options,
        );
        if (
            sparse.processTreeStopped !== false &&
            (sparse.code === 1 || (sparse.code === 0 && sparse.stdout.trim() === 'false'))
        ) {
            const maxBytes = 16 * 1024 * 1024;
            const index = await runProcess('git', ['ls-files', '-t', '-z'], {
                ...options,
                maxBytes,
            });
            if (
                index.code === 0 &&
                index.processTreeStopped !== false &&
                Buffer.byteLength(index.stdout) < maxBytes &&
                !/(?:^|\0)S /.test(index.stdout)
            )
                return;
        }
    } else {
        const version = await runProcess('svnversion', ['-n', '.'], options);
        if (
            version.code === 0 &&
            version.processTreeStopped !== false &&
            /^\d+(?::\d+)?$/.test(version.stdout.trim())
        )
            return;
    }
    throw new ApiError(409, 'conflict', '无法确认工作副本为完整检出，已跳过定时全仓审查', {
        reason: 'SCHEDULE_WORKSPACE_INCOMPLETE',
    });
}

export async function syncScheduledAudit(
    runtime: Runtime,
    target: string,
    before: string,
    signal: AbortSignal,
    recoveryStore?: RepoRecoveryStore,
): Promise<string> {
    const { vcs } = runtime;
    const assertNotCancelled = () => {
        if (signal.aborted)
            throw new ApiError(409, 'conflict', '定时审查在同步期间已取消', {
                reason: 'CANCELLED',
            });
    };
    if (!(await matchesAuditTarget(runtime, target)))
        throw new ApiError(409, 'conflict', '工作副本目标已变化，已跳过定时审查');
    assertNotCancelled();
    let expected: string | null;
    let syncError: string | undefined;
    if (runtime.vcsType === 'git') {
        const git = (args: string[]) =>
            runProcess('git', args, {
                cwd: runtime.root,
                timeoutMs: 180000,
                signal,
                killTreeOnExit: true,
            });
        const configuredRemote = await git(['config', '--get', `branch.${target}.remote`]);
        if (configuredRemote.processTreeStopped === false)
            throw await uncertain(
                runtime,
                '读取远端配置进程树未确认停止，需要核验现场',
                recoveryStore,
            );
        assertNotCancelled();
        const candidateRemote = configuredRemote.code === 0 ? configuredRemote.stdout.trim() : '';
        const remoteName =
            candidateRemote &&
            /^[a-zA-Z0-9._/-]+$/.test(candidateRemote) &&
            !candidateRemote.startsWith('-')
                ? candidateRemote
                : 'origin';
        const fetched = await git(['fetch', '--no-tags', remoteName, `refs/heads/${target}`]);
        if (fetched.processTreeStopped === false)
            throw await uncertain(
                runtime,
                '同步 fetch 进程树未确认停止，需要核验现场',
                recoveryStore,
            );
        assertNotCancelled();
        if (fetched.code !== 0)
            throw new ApiError(409, 'conflict', '无法获取绑定分支的最新版本，已跳过定时审查');
        const remote = await git(['rev-parse', 'FETCH_HEAD']);
        if (remote.processTreeStopped === false)
            throw await uncertain(
                runtime,
                '读取远端版本进程树未确认停止，需要核验现场',
                recoveryStore,
            );
        assertNotCancelled();
        if (remote.code !== 0)
            throw new ApiError(409, 'conflict', '无法读取绑定分支的远端版本，已跳过定时审查');
        expected = remote.stdout.trim();
        const ancestor = await git(['merge-base', '--is-ancestor', before, expected]);
        if (ancestor.processTreeStopped === false)
            throw await uncertain(
                runtime,
                '祖先链核验进程树未确认停止，需要核验现场',
                recoveryStore,
            );
        assertNotCancelled();
        if (ancestor.code !== 0)
            throw new ApiError(409, 'conflict', '本地分支无法快进到绑定分支，已跳过定时审查');
        if (expected !== before) {
            const merged = await git(['merge', '--ff-only', '--', expected]);
            if (merged.processTreeStopped === false)
                throw await uncertain(
                    runtime,
                    '快进合并进程树未确认停止，需要核验现场',
                    recoveryStore,
                );
            if (merged.code !== 0) syncError = '快进绑定分支失败';
        }
    } else {
        const updated = await vcs.syncAndGetLatestBase();
        if (updated.uncertain || updated.failed)
            throw await uncertain(runtime, updated.message, recoveryStore);
        expected = updated.base;
    }
    const after = await vcs.getCurrentBase().catch(() => null);
    const clean = await vcs.ensureCleanWorkspace().catch(() => null);
    if (!after || !clean?.clean || !(await matchesAuditTarget(runtime, target)))
        throw await uncertain(
            runtime,
            '同步后无法确认绑定工作副本安全，需要核验现场',
            recoveryStore,
        );
    if (syncError && after !== expected) {
        if (after !== before) throw await uncertain(runtime, syncError, recoveryStore);
        assertNotCancelled();
        throw new ApiError(409, 'conflict', syncError);
    }
    if (syncError || expected !== after)
        throw await uncertain(
            runtime,
            syncError ?? '同步后实际版本与绑定分支不一致',
            recoveryStore,
        );
    return after;
}

export async function scheduledReviewDataStatus(
    runtime: Runtime,
    recoveryStore?: RepoRecoveryStore,
): Promise<{ clean: boolean; paths: string[]; allPaths: string[] }> {
    const result = await runProcess(
        runtime.vcsType,
        runtime.vcsType === 'git'
            ? [
                  'status',
                  '--porcelain=v1',
                  '-z',
                  '--untracked-files=all',
                  '--ignored=matching',
                  '--no-renames',
                  '--',
                  '.ai-review',
              ]
            : [
                  '--non-interactive',
                  'status',
                  '--xml',
                  '--no-ignore',
                  '--ignore-externals',
                  '--',
                  '.ai-review',
              ],
        { cwd: runtime.root, timeoutMs: 30000, killTreeOnExit: true },
    );
    if (result.code !== 0 || result.processTreeStopped === false)
        throw await uncertain(runtime, '无法核验评审数据是否干净', recoveryStore);
    if (runtime.vcsType === 'svn') {
        const svnPaths = [...result.stdout.matchAll(/<entry\b[^>]*\bpath="([^"]+)"/g)]
            .map((match) => (match[1] ?? '').replaceAll('\\', '/').replace(/^\.\//, ''))
            .filter(Boolean);
        return {
            clean: !/<entry\b/.test(result.stdout),
            paths: svnPaths.slice(0, 5),
            allPaths: svnPaths,
        };
    }
    const gitPaths = result.stdout
        .split('\0')
        .filter(Boolean)
        .map((entry) => entry.slice(3).replaceAll('\\', '/'));
    return {
        clean: !result.stdout,
        paths: gitPaths.slice(0, 5),
        allPaths: gitPaths,
    };
}

export async function scheduledReviewDataClean(
    runtime: Runtime,
    recoveryStore?: RepoRecoveryStore,
): Promise<boolean> {
    return (await scheduledReviewDataStatus(runtime, recoveryStore)).clean;
}

async function svnScheduledPatch(
    vcs: VcsAdapter,
    patchPath: string,
    dryRun: boolean,
): Promise<ApplyPatchResult> {
    const result = await runProcess(
        'svn',
        [
            '--non-interactive',
            'patch',
            ...(dryRun ? ['--dry-run'] : []),
            '--',
            path.relative(vcs.root, patchPath),
        ],
        { cwd: vcs.root, timeoutMs: 180000, env: { LC_ALL: 'C' }, killTreeOnExit: true },
    );
    if (result.processTreeStopped === false) {
        return { ok: false, conflict: false, message: 'svn patch 退出后无法确认进程树完全停止' };
    }
    const conflict = svnPatchReportsConflict(result.stdout);
    return {
        ok: result.code === 0 && !conflict,
        conflict,
        message: (result.stderr || result.stdout).trim(),
    };
}

export function scheduledPatch(
    vcs: VcsAdapter,
    patchPath: string,
    dryRun: boolean,
): Promise<ApplyPatchResult> {
    if (vcs.type === 'svn') return svnScheduledPatch(vcs, patchPath, dryRun);
    return dryRun ? vcs.checkPatch(patchPath) : vcs.applyPatch(patchPath, false);
}

export async function scheduledGateState(
    vcs: VcsAdapter,
    targetFiles: readonly string[],
): Promise<string> {
    const commands =
        vcs.type === 'git'
            ? [
                  ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
                  ['diff', '--no-ext-diff', '--binary', 'HEAD', '--'],
                  ['diff', '--no-ext-diff', '--binary', '--cached', '--'],
              ]
            : [
                  ['--non-interactive', 'status', '--ignore-externals', '--', '.'],
                  ['--non-interactive', 'diff', '--git', '--', '.'],
              ];
    const maxBytes = 16 * 1024 * 1024;
    const outputs = await Promise.all(
        commands.map((args) =>
            runProcess(vcs.type, args, {
                cwd: vcs.root,
                timeoutMs: 30000,
                maxBytes,
                killTreeOnExit: true,
            }),
        ),
    );
    if (
        outputs.some(
            (result) =>
                result.code !== 0 ||
                result.processTreeStopped === false ||
                Buffer.byteLength(result.stdout) >= maxBytes,
        )
    )
        throw new Error('无法核验门禁业务工作区状态');
    const contents = await Promise.all(
        targetFiles.map(async (file) => {
            const absolute = path.join(vcs.root, file);
            const info = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            if (!info) return null;
            if (info.isSymbolicLink()) return [info.mode, await readlink(absolute)];
            if (!info.isFile()) return [info.mode];
            const hash = createHash('sha256');
            for await (const chunk of createReadStream(absolute)) hash.update(chunk);
            return [info.mode, hash.digest('hex')];
        }),
    );
    return createHash('sha256')
        .update(JSON.stringify([outputs.map((output) => output.stdout), contents]))
        .digest('hex');
}

export async function undoScheduledGatePatch(
    vcs: VcsAdapter,
    patchPath: string,
    targetFiles: readonly string[],
): Promise<boolean> {
    const options = {
        cwd: vcs.root,
        timeoutMs: 180000,
        env: { LC_ALL: 'C' },
        killTreeOnExit: true,
    };
    if (vcs.type === 'git') {
        const result = await runProcess(
            'git',
            ['apply', '--reverse', '--binary', '--', patchPath],
            options,
        );
        return result.code === 0 && result.processTreeStopped !== false;
    }
    const reverse = await runProcess(
        'svn',
        ['--non-interactive', 'patch', '--reverse-diff', '--', path.relative(vcs.root, patchPath)],
        options,
    );
    if (
        reverse.code !== 0 ||
        reverse.processTreeStopped === false ||
        svnPatchReportsConflict(reverse.stdout)
    )
        return false;
    // 反向补丁恢复被删除的路径时，SVN 会把它记为 replaced，即使文件内容已恢复原样。
    for (const file of targetFiles) {
        const target = file.includes('@') ? `${file}@` : file;
        const status = await runProcess(
            'svn',
            ['--non-interactive', 'status', '--xml', '--depth', 'empty', '--', target],
            options,
        );
        if (status.code !== 0 || status.processTreeStopped === false) return false;
        if (!/\bitem="replaced"/.test(status.stdout)) continue;
        const restored = await runProcess(
            'svn',
            ['--non-interactive', 'revert', '--depth', 'empty', '--', target],
            options,
        );
        if (restored.code !== 0 || restored.processTreeStopped === false) return false;
    }
    return true;
}
