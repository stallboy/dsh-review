/**
 * 跨平台受控子进程执行器（POSIX 进程组 + Windows Job Object / ComSpec 安全包装）。
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import process from 'node:process';
import {
    createBufferStreamCollector,
    createTextStreamCollector,
    type ProcessBufferResult,
    type ProcessOptions,
    type ProcessResult,
} from './process-streams.js';
import {
    buildMergedEnv,
    isRegularFile,
    resolveWindowsExecutable,
    resolveWindowsSpawnTarget,
} from './win32-exec.js';
import { runWin32JobBuffer, runWin32JobProcess } from './win32-job-host.js';

export type { ProcessBufferResult, ProcessOptions, ProcessResult };
export { resolveWindowsExecutable };

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 发送终止信号后子进程可能派生新孙进程或尚未退出，循环补发 SIGKILL 并探测进程组消失（兼容 macOS XNU 退出态瞬态 EPERM）。 */
async function waitProcessGroupGone(pid: number): Promise<boolean> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
        try {
            process.kill(-pid, 0);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
        }
        if (attempt > 0) {
            try {
                process.kill(-pid, 'SIGKILL');
            } catch {
                try {
                    process.kill(pid, 'SIGKILL');
                } catch {
                    // 进程已退出。
                }
            }
        }
        await delay(50);
    }
    return false;
}

function isPidGone(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
}

export function killProcessTree(pid: number | undefined, _cwd?: string): Promise<boolean> {
    return killTree(pid);
}

function killTree(pid: number | undefined): Promise<boolean> {
    if (pid === undefined) return Promise.resolve(true);
    if (process.platform === 'win32') {
        return new Promise((resolve) => {
            const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
                windowsHide: true,
                stdio: 'ignore',
            });
            killer.on('close', (code) => resolve(code === 0 || isPidGone(pid)));
            killer.on('error', () => resolve(isPidGone(pid)));
        });
    }
    try {
        process.kill(-pid, 'SIGKILL');
    } catch {
        try {
            process.kill(pid, 'SIGKILL');
        } catch {
            // 进程已退出。
        }
    }
    return waitProcessGroupGone(pid);
}

function resolveSpawnTarget(
    exe: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
): { command: string; args: string[] } {
    if (process.platform !== 'win32') return { command: exe, args };
    const winTarget = resolveWindowsSpawnTarget(exe, args, cwd, env);
    if (!winTarget) return { command: exe, args };
    return { command: winTarget.applicationName, args: winTarget.args };
}

export function runProcess(
    exe: string,
    args: string[],
    options: ProcessOptions,
): Promise<ProcessResult> {
    if (
        process.platform === 'win32' &&
        options.killTreeOnExit === true &&
        options.fastLeafProcess !== true
    ) {
        return runWin32JobProcess(exe, args, options);
    }
    return new Promise((resolve) => {
        if (options.signal?.aborted) {
            resolve({
                code: null,
                signal: null,
                timedOut: false,
                aborted: true,
                stdout: '',
                stderr: '',
                ...(options.killTreeOnExit ? { processTreeStopped: true } : {}),
            });
            return;
        }
        const env = buildMergedEnv(options.env, options.inheritEnv);
        let child: ReturnType<typeof spawn>;
        try {
            const target = resolveSpawnTarget(exe, args, options.cwd, env);
            child = spawn(target.command, target.args, {
                cwd: options.cwd,
                windowsHide: true,
                detached: process.platform !== 'win32',
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
        } catch (error) {
            resolve({
                code: null,
                signal: null,
                timedOut: false,
                stdout: '',
                stderr: '',
                error: error instanceof Error ? error.message : String(error),
                ...(options.killTreeOnExit ? { processTreeStopped: true } : {}),
            });
            return;
        }

        const collector = createTextStreamCollector(options);
        collector.attach(child.stdout, child.stderr, child.stdin);

        let timedOut = false;
        let aborted = false;
        let termination: Promise<boolean> | undefined;
        let settled = false;
        const terminate = () => (termination ??= killTree(child.pid));

        const timer = setTimeout(() => {
            timedOut = true;
            options.onTimeout?.();
            void terminate();
        }, options.timeoutMs ?? 120_000);
        timer.unref?.();

        const onAbort = (): void => {
            aborted = true;
            clearTimeout(timer);
            void terminate();
        };
        if (options.signal) {
            if (options.signal.aborted) onAbort();
            else options.signal.addEventListener('abort', onAbort, { once: true });
        }

        const finish = (
            code: number | null,
            signal: NodeJS.Signals | null,
            error?: string,
        ): void => {
            if (settled) return;
            settled = true;
            collector.markSettled();
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            const fastLeafNormalExit =
                process.platform === 'win32' &&
                options.fastLeafProcess === true &&
                !timedOut &&
                !aborted;
            const shouldKill =
                timedOut ||
                aborted ||
                process.platform !== 'win32' ||
                (options.killTreeOnExit === true && !fastLeafNormalExit);
            const cleanup = shouldKill
                ? terminate()
                : Promise.resolve(fastLeafNormalExit ? true : undefined);
            void cleanup.then((processTreeStopped) => {
                collector.flushPendingLines();
                const collected = collector.snapshot();
                resolve({
                    code,
                    signal,
                    timedOut,
                    aborted,
                    stdout: collected.stdout,
                    stderr: collected.stderr,
                    ...(collected.truncated ? { truncated: true } : {}),
                    ...(error ? { error } : {}),
                    ...(collected.stdinError ? { stdinError: collected.stdinError } : {}),
                    ...(timedOut || aborted || options.killTreeOnExit
                        ? { processTreeStopped }
                        : {}),
                });
            });
        };

        child.on('error', (error) => finish(null, null, error.message));
        child.on('close', (code, signal) => finish(code, signal));
        collector.writeInitialInput(child.stdin);
    });
}

/** 二进制精确字节受控子进程：统一进程组 / Windows Job Object 清理、超时、有界 stderr 与超限早停。 */
export function runProcessBuffer(
    exe: string,
    args: string[],
    options: Omit<ProcessOptions, 'onLine' | 'captureStdout' | 'input'>,
): Promise<ProcessBufferResult> {
    if (
        process.platform === 'win32' &&
        options.killTreeOnExit === true &&
        options.fastLeafProcess !== true
    ) {
        return runWin32JobBuffer(exe, args, options);
    }
    return new Promise((resolve) => {
        if (options.signal?.aborted) {
            resolve({
                code: null,
                signal: null,
                timedOut: false,
                aborted: true,
                stdout: Buffer.alloc(0),
                stderr: '',
                ...(options.killTreeOnExit ? { processTreeStopped: true } : {}),
            });
            return;
        }
        const env = buildMergedEnv(options.env, options.inheritEnv);
        let child: ReturnType<typeof spawn>;
        try {
            const target = resolveSpawnTarget(exe, args, options.cwd, env);
            child = spawn(target.command, target.args, {
                cwd: options.cwd,
                windowsHide: true,
                detached: process.platform !== 'win32',
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (error) {
            resolve({
                code: null,
                signal: null,
                timedOut: false,
                stdout: Buffer.alloc(0),
                stderr: '',
                error: error instanceof Error ? error.message : String(error),
                ...(options.killTreeOnExit ? { processTreeStopped: true } : {}),
            });
            return;
        }

        const collector = createBufferStreamCollector(options.maxBytes);
        let timedOut = false;
        let aborted = false;
        let settled = false;
        let termination: Promise<boolean> | undefined;
        const terminate = () => (termination ??= killTree(child.pid));

        collector.attach(child.stdout, child.stderr, () => {
            void terminate();
        });

        const timer = setTimeout(() => {
            timedOut = true;
            options.onTimeout?.();
            void terminate();
        }, options.timeoutMs ?? 180_000);
        timer.unref?.();

        const onAbort = (): void => {
            aborted = true;
            clearTimeout(timer);
            void terminate();
        };
        if (options.signal) {
            if (options.signal.aborted) onAbort();
            else options.signal.addEventListener('abort', onAbort, { once: true });
        }

        const finish = (
            code: number | null,
            signal: NodeJS.Signals | null,
            error?: string,
        ): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            const overflowed = collector.isOverflowed();
            const fastLeafNormalExit =
                process.platform === 'win32' &&
                options.fastLeafProcess === true &&
                !timedOut &&
                !aborted &&
                !overflowed;
            const shouldKill =
                timedOut ||
                aborted ||
                overflowed ||
                process.platform !== 'win32' ||
                (options.killTreeOnExit === true && !fastLeafNormalExit);
            const cleanup = shouldKill
                ? terminate()
                : Promise.resolve(fastLeafNormalExit ? true : undefined);
            void cleanup.then((processTreeStopped) => {
                const collected = collector.snapshot();
                resolve({
                    code,
                    signal,
                    timedOut,
                    aborted,
                    stdout: collected.stdout,
                    stderr: collected.stderr,
                    ...(collected.overflowed ? { overflowed: true } : {}),
                    ...(error ? { error } : {}),
                    ...(timedOut || aborted || collected.overflowed || options.killTreeOnExit
                        ? { processTreeStopped }
                        : {}),
                });
            });
        };

        child.on('error', (error) => finish(null, null, error.message));
        child.on('close', (code, signal) => finish(code, signal));
    });
}

/** 用临时脚本执行原始命令，避免传参时再次解释引号和 shell 元字符。 */
export async function runShell(command: string, options: ProcessOptions): Promise<ProcessResult> {
    const isWindows = process.platform === 'win32';
    const dir = await mkdtemp(join(tmpdir(), 'dsh-shell-'));
    const file = join(dir, isWindows ? 'run.cmd' : 'run.sh');
    const body = isWindows ? `@echo off\r\n${command}\r\n` : `#!/bin/sh\n${command}\n`;
    try {
        await writeFile(file, body, 'utf8');
        if (isWindows) {
            return await runProcess(
                process.env['COMSPEC'] ?? 'cmd.exe',
                ['/d', '/c', 'call', file],
                { ...options, killTreeOnExit: true },
            );
        }
        return await runProcess('/bin/sh', [file], { ...options, killTreeOnExit: true });
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}

export function commandExists(command: string): boolean {
    if (process.platform === 'win32') {
        return resolveWindowsExecutable(command, process.cwd()) !== null;
    }
    if (command.includes('/')) return isRegularFile(command);
    for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
        if (!dir) continue;
        if (isRegularFile(join(dir, command))) return true;
    }
    return false;
}

export function tailLines(text: string, maxLines: number): string {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines.length <= maxLines) return text;
    return lines.slice(-maxLines).join('\n');
}
