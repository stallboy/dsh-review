/**
 * 定时审查 VCS 预检与安全同步辅助：
 * 统一走标准 `git()`/`svn()` 封装、结构化 `parseSvnStatusXml` / `parseGitPorcelainZ` 与退出码恒 0 的 `git config --list -z`。
 */

import { ApiError } from '../runtime/errors.js';
import { runProcess } from '../runtime/shell.js';
import type { VcsAdapter } from './index.js';
import { parseSvnStatusXml } from './svn-xml.js';
import { git, parseGitConfigListZ, parseGitPorcelainZ, svn } from './types.js';

export interface ScheduledVcsRuntime {
    root: string;
    vcsType: 'git' | 'svn';
    vcs: Pick<VcsAdapter, 'syncAndGetLatestBase' | 'getCurrentBase' | 'ensureCleanWorkspace'>;
}

export interface ScheduledRecoveryMarker {
    markRecoveryRequired(
        repoRoot: string,
        entry: { kind: 'sync'; reason: 'SYNC_STATE_UNKNOWN'; detail: string },
    ): Promise<unknown>;
}

export async function matchesAuditTarget(
    runtime: ScheduledVcsRuntime,
    target: string,
): Promise<boolean> {
    const result =
        runtime.vcsType === 'git'
            ? await git(runtime.root, ['branch', '--show-current'], 30_000)
            : await svn(runtime.root, ['info', '--show-item', 'relative-url', '--', '.'], 30_000);
    return (
        result.code === 0 && result.processTreeStopped !== false && result.stdout.trim() === target
    );
}

async function uncertain(
    runtime: ScheduledVcsRuntime,
    message: string,
    recoveryStore?: ScheduledRecoveryMarker,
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

export async function assertScheduledCheckout(runtime: ScheduledVcsRuntime): Promise<void> {
    if (runtime.vcsType === 'git') {
        // 使用退出码恒 0 的 `git config --list -z`，避免未配置 `core.sparseCheckout` 时 `--get` 返回 1 触发 Windows PcaSvc。
        const cfg = await git(runtime.root, ['config', '--list', '-z'], 30_000);
        const sparseVal =
            cfg.code === 0
                ? (parseGitConfigListZ(cfg.stdout)
                      .get('core.sparsecheckout')
                      ?.trim()
                      .toLowerCase() ?? 'false')
                : '';
        if (cfg.code === 0 && cfg.processTreeStopped !== false && sparseVal === 'false') {
            const maxBytes = 16 * 1024 * 1024;
            const index = await git(runtime.root, ['ls-files', '-t', '-z'], {
                timeoutMs: 30_000,
                maxBytes,
            });
            if (
                index.code === 0 &&
                index.processTreeStopped !== false &&
                Buffer.byteLength(index.stdout) < maxBytes &&
                !/(?:^|\0)S /.test(index.stdout)
            ) {
                return;
            }
        }
    } else {
        const version = await runProcess('svnversion', ['-n', '.'], {
            cwd: runtime.root,
            timeoutMs: 30_000,
            killTreeOnExit: true,
        });
        if (
            version.code === 0 &&
            version.processTreeStopped !== false &&
            /^\d+(?::\d+)?$/.test(version.stdout.trim())
        ) {
            return;
        }
    }
    throw new ApiError(409, 'conflict', '无法确认工作副本为完整检出，已跳过定时全仓审查', {
        reason: 'SCHEDULE_WORKSPACE_INCOMPLETE',
    });
}

export async function syncScheduledAudit(
    runtime: ScheduledVcsRuntime,
    target: string,
    before: string,
    signal: AbortSignal,
    recoveryStore?: ScheduledRecoveryMarker,
): Promise<string> {
    const { vcs } = runtime;
    const assertNotCancelled = () => {
        if (signal.aborted) {
            throw new ApiError(409, 'conflict', '定时审查在同步期间已取消', {
                reason: 'CANCELLED',
            });
        }
    };
    if (!(await matchesAuditTarget(runtime, target))) {
        throw new ApiError(409, 'conflict', '工作副本目标已变化，已跳过定时审查');
    }
    assertNotCancelled();
    let expected: string | null;
    let syncError: string | undefined;
    if (runtime.vcsType === 'git') {
        const runGit = (args: string[]) => git(runtime.root, args, { timeoutMs: 180_000, signal });
        const cfg = await runGit(['config', '--list', '-z']);
        if (cfg.processTreeStopped === false) {
            throw await uncertain(
                runtime,
                '读取远端配置进程树未确认停止，需要核验现场',
                recoveryStore,
            );
        }
        assertNotCancelled();
        const candidateRemote =
            cfg.code === 0
                ? (parseGitConfigListZ(cfg.stdout)
                      .get(`branch.${target.toLowerCase()}.remote`)
                      ?.trim() ?? '')
                : '';
        const remoteName =
            candidateRemote &&
            /^[a-zA-Z0-9._/-]+$/.test(candidateRemote) &&
            !candidateRemote.startsWith('-')
                ? candidateRemote
                : 'origin';
        const fetched = await runGit([
            'fetch',
            '--no-tags',
            '--',
            remoteName,
            `refs/heads/${target}`,
        ]);
        if (fetched.processTreeStopped === false) {
            throw await uncertain(
                runtime,
                '同步 fetch 进程树未确认停止，需要核验现场',
                recoveryStore,
            );
        }
        assertNotCancelled();
        if (fetched.code !== 0) {
            throw new ApiError(409, 'conflict', '无法获取绑定分支的最新版本，已跳过定时审查');
        }
        const remote = await runGit(['rev-parse', 'FETCH_HEAD']);
        if (remote.processTreeStopped === false) {
            throw await uncertain(
                runtime,
                '读取远端版本进程树未确认停止，需要核验现场',
                recoveryStore,
            );
        }
        assertNotCancelled();
        if (remote.code !== 0) {
            throw new ApiError(409, 'conflict', '无法读取绑定分支的远端版本，已跳过定时审查');
        }
        expected = remote.stdout.trim();
        const ancestor = await runGit(['merge-base', '--is-ancestor', before, expected]);
        if (ancestor.processTreeStopped === false) {
            throw await uncertain(
                runtime,
                '祖先链核验进程树未确认停止，需要核验现场',
                recoveryStore,
            );
        }
        assertNotCancelled();
        if (ancestor.code !== 0) {
            throw new ApiError(409, 'conflict', '本地分支无法快进到绑定分支，已跳过定时审查');
        }
        if (expected !== before) {
            const merged = await runGit(['merge', '--ff-only', '--', expected]);
            if (merged.processTreeStopped === false) {
                throw await uncertain(
                    runtime,
                    '快进合并进程树未确认停止，需要核验现场',
                    recoveryStore,
                );
            }
            if (merged.code !== 0) syncError = '快进绑定分支失败';
        }
    } else {
        const updated = await vcs.syncAndGetLatestBase();
        if (updated.uncertain || updated.failed) {
            throw await uncertain(runtime, updated.message, recoveryStore);
        }
        expected = updated.base;
    }
    const after = await vcs.getCurrentBase().catch(() => null);
    const clean = await vcs.ensureCleanWorkspace().catch(() => null);
    if (!after || !clean?.clean || !(await matchesAuditTarget(runtime, target))) {
        throw await uncertain(
            runtime,
            '同步后无法确认绑定工作副本安全，需要核验现场',
            recoveryStore,
        );
    }
    if (syncError && after !== expected) {
        if (after !== before) throw await uncertain(runtime, syncError, recoveryStore);
        assertNotCancelled();
        throw new ApiError(409, 'conflict', syncError);
    }
    if (syncError || expected !== after) {
        throw await uncertain(
            runtime,
            syncError ?? '同步后实际版本与绑定分支不一致',
            recoveryStore,
        );
    }
    return after;
}

export async function scheduledReviewDataStatus(
    runtime: ScheduledVcsRuntime,
    recoveryStore?: ScheduledRecoveryMarker,
): Promise<{ clean: boolean; paths: string[]; allPaths: string[] }> {
    const result =
        runtime.vcsType === 'git'
            ? await git(
                  runtime.root,
                  [
                      'status',
                      '--porcelain=v1',
                      '-z',
                      '--untracked-files=all',
                      '--ignored=matching',
                      '--no-renames',
                      '--',
                      '.ai-review',
                  ],
                  30_000,
              )
            : await svn(
                  runtime.root,
                  ['status', '--xml', '--no-ignore', '--ignore-externals', '--', '.ai-review'],
                  30_000,
              );
    if (result.code !== 0 || result.processTreeStopped === false) {
        throw await uncertain(runtime, '无法核验评审数据是否干净', recoveryStore);
    }
    if (runtime.vcsType === 'svn') {
        const entries = parseSvnStatusXml(result.stdout);
        const svnPaths = entries.map((e) => e.path).filter(Boolean);
        return {
            clean: entries.length === 0,
            paths: svnPaths.slice(0, 5),
            allPaths: svnPaths,
        };
    }
    const gitPaths = parseGitPorcelainZ(result.stdout);
    return {
        clean: !result.stdout,
        paths: gitPaths.slice(0, 5),
        allPaths: gitPaths,
    };
}

export async function scheduledReviewDataClean(
    runtime: ScheduledVcsRuntime,
    recoveryStore?: ScheduledRecoveryMarker,
): Promise<boolean> {
    return (await scheduledReviewDataStatus(runtime, recoveryStore)).clean;
}
