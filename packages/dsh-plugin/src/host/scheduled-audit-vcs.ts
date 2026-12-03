import type { Runtime } from './api-context.js';
import type { RepoRecoveryStore } from './recovery-store.js';
import { runProcess } from './shell.js';
import { ApiError } from './types.js';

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

