/**
 * 托管节点交付验证与指令提交查找：
 * - `findCommandCommit` 合并 Git 检索为单次 `git log --format=%H%x1f%B%x1e`，消除 N+1 `git show` 子进程；
 * - 全链路透传 `AbortSignal`，支持节点停机即时中止远端推拉与日志探测。
 */

import type { ManagedResult } from '@dsh-review/protocol';
import { currentTrustedActor } from '../host/api/context.js';
import { runProcess } from '../host/runtime/shell.js';
import type { VcsAdapter } from '../host/vcs/index.js';

type Delivery = ManagedResult['delivery'];

export class ManagedDelivery {
    constructor(private readonly options: { root: string; type: 'git' | 'svn'; target: string }) {}

    private run(args: string[], signal?: AbortSignal) {
        return runProcess(
            this.options.type,
            this.options.type === 'svn' ? ['--non-interactive', ...args] : args,
            {
                cwd: this.options.root,
                timeoutMs: 180000,
                maxBytes: 8 * 1024 * 1024,
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
    }

    async findCommandCommit(commandId: string, signal?: AbortSignal): Promise<string | null> {
        if (!/^[\w-]+$/.test(commandId)) throw new Error('指令标识无效');
        const marker = `Dsh-Command: ${commandId}`;
        if (this.options.type === 'git') {
            const log = await this.run(
                ['log', '--fixed-strings', '--grep', marker, '--format=%H%x1f%B%x1e'],
                signal,
            );
            if (log.code !== 0 || log.processTreeStopped === false) return null;
            for (const record of log.stdout.split('\x1e')) {
                const trimmed = record.replace(/^\r?\n+/, '');
                if (!trimmed) continue;
                const sep = trimmed.indexOf('\x1f');
                if (sep <= 0) continue;
                const commit = trimmed.slice(0, sep).trim();
                const body = trimmed.slice(sep + 1);
                if (commit && body.split(/\r?\n/).includes(marker)) {
                    return commit;
                }
            }
            return null;
        }
        const log = await this.run(
            ['log', '-r', 'HEAD:1', '--xml', '--search', marker, '--limit', '10', '.'],
            signal,
        );
        if (log.code !== 0 || log.processTreeStopped === false) return null;
        for (const entry of log.stdout.matchAll(
            /<logentry\s+revision="(\d+)"[^>]*>([\s\S]*?)<\/logentry>/g,
        )) {
            const rev = entry[1];
            const body = entry[2];
            if (!rev || !body) continue;
            const message = /<msg>([\s\S]*?)<\/msg>/.exec(body)?.[1];
            if (message?.split(/\r?\n/).includes(marker)) return rev;
        }
        return null;
    }

    async deliver(commitRevision: string, signal?: AbortSignal): Promise<Delivery> {
        if (this.options.type === 'svn') {
            if (!/^\d+$/.test(commitRevision)) throw new Error('SVN 提交版本无效');
            const result = await this.run(['log', '--xml', '-r', commitRevision, '.'], signal);
            if (result.processTreeStopped === false) {
                return {
                    state: 'unknown',
                    commitRevision,
                    reason: 'SVN 交付核验进程树未确认停止，请核验提交结果',
                };
            }
            return {
                state:
                    result.code === 0 && result.stdout.includes(`revision="${commitRevision}"`)
                        ? 'delivered'
                        : 'unknown',
                commitRevision,
            };
        }
        if (!/^[a-f\d]{40,64}$/.test(commitRevision)) throw new Error('Git 提交标识无效');
        const target = this.options.target;
        const ref = `refs/heads/${target}`;
        const valid = await this.run(['check-ref-format', ref], signal);
        const branch = await this.run(['branch', '--show-current'], signal);
        if (valid.processTreeStopped === false || branch.processTreeStopped === false) {
            return {
                state: 'unknown',
                commitRevision,
                reason: 'Git 分支核验进程树未确认停止，请核验工作副本状态',
            };
        }
        if (valid.code !== 0 || branch.code !== 0 || branch.stdout.trim() !== target) {
            return { state: 'conflict', commitRevision, reason: '工作副本目标分支不匹配' };
        }
        const configuredRemote = await this.run(
            ['config', '--get', `branch.${target}.remote`],
            signal,
        );
        if (configuredRemote.processTreeStopped === false) {
            return {
                state: 'unknown',
                commitRevision,
                reason: 'Git 远端配置读取进程树未确认停止，请核验原提交',
            };
        }
        const candidateRemote = configuredRemote.code === 0 ? configuredRemote.stdout.trim() : '';
        const remoteName =
            candidateRemote &&
            /^[a-zA-Z0-9._/-]+$/.test(candidateRemote) &&
            !candidateRemote.startsWith('-')
                ? candidateRemote
                : 'origin';
        let stopUnknown = false;
        const fetchRemote = async (): Promise<string | null> => {
            const fetched = await this.run(['fetch', '--no-tags', remoteName, ref], signal);
            if (fetched.processTreeStopped === false) {
                stopUnknown = true;
                return null;
            }
            if (fetched.code !== 0) return null;
            const remote = await this.run(['rev-parse', 'FETCH_HEAD'], signal);
            if (remote.processTreeStopped === false) {
                stopUnknown = true;
                return null;
            }
            return remote.code === 0 ? remote.stdout.trim() : null;
        };
        const contains = async (ancestor: string, descendant: string): Promise<boolean> => {
            const res = await this.run(
                ['merge-base', '--is-ancestor', ancestor, descendant],
                signal,
            );
            if (res.processTreeStopped === false) {
                stopUnknown = true;
                return false;
            }
            return res.code === 0;
        };
        const before = await fetchRemote();
        if (stopUnknown) {
            return {
                state: 'unknown',
                commitRevision,
                reason: '推送前远端核验进程树未确认停止，请核验原提交',
            };
        }
        if (!before) {
            return {
                state: 'pending',
                commitRevision,
                reason: '无法读取远端目标分支，原提交已保留',
            };
        }
        const alreadyDelivered = await contains(commitRevision, before);
        if (stopUnknown) {
            return {
                state: 'unknown',
                commitRevision,
                reason: '推送前祖先核验进程树未确认停止，请核验原提交',
            };
        }
        if (alreadyDelivered) return { state: 'delivered', commitRevision };
        const fastForwardable = await contains(before, commitRevision);
        if (stopUnknown) {
            return {
                state: 'unknown',
                commitRevision,
                reason: '推送前分叉核验进程树未确认停止，请核验原提交',
            };
        }
        if (!fastForwardable) {
            return { state: 'conflict', commitRevision, reason: '远端已分叉，需要人工处理' };
        }
        const pushed = await this.run(['push', remoteName, `${commitRevision}:${ref}`], signal);
        if (pushed.processTreeStopped === false) {
            return {
                state: 'unknown',
                commitRevision,
                reason: 'Git 推送进程树未确认停止，请核验远端结果',
            };
        }
        const after = await fetchRemote();
        if (stopUnknown || !after) {
            return {
                state: 'unknown',
                commitRevision,
                reason: stopUnknown
                    ? '推送后远端核验进程树未确认停止，请核验原提交'
                    : '推送后无法证明远端结果，请核验原提交',
            };
        }
        const deliveredAfter = await contains(commitRevision, after);
        if (stopUnknown) {
            return {
                state: 'unknown',
                commitRevision,
                reason: '推送后提交确认进程树未确认停止，请核验原提交',
            };
        }
        if (deliveredAfter) return { state: 'delivered', commitRevision };
        const stillFastForwardable = await contains(after, commitRevision);
        if (stopUnknown) {
            return {
                state: 'unknown',
                commitRevision,
                reason: '推送后分叉核验进程树未确认停止，请核验原提交',
            };
        }
        return {
            state: stillFastForwardable ? 'pending' : 'conflict',
            commitRevision,
            reason: pushed.stderr.trim().slice(-2000) || '远端尚未包含原提交',
        };
    }
}

export function decorateManagedVcs(vcs: VcsAdapter): VcsAdapter {
    const appendTrailer = (message: string): string => {
        const commandId = currentTrustedActor()?.commandId;
        return commandId ? `${message}\n\nDsh-Command: ${commandId}` : message;
    };
    return new Proxy(vcs, {
        get(target, property) {
            if (property === 'atomicCommit') {
                return (input: Parameters<VcsAdapter['atomicCommit']>[0]) =>
                    target.atomicCommit({ ...input, message: appendTrailer(input.message) });
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}
