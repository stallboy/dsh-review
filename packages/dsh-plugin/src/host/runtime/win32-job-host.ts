/**
 * Windows 进程内 Job Object 受控执行器：
 * 通过命名管道 + 挂起创建 + 分配 kill-on-close Job Object 后恢复运行，
 * 在不重复拉起 Node 子进程的前提下为 runProcess 与 runProcessBuffer 提供统一的整树停止与精确字节传输保障。
 */

import { randomBytes } from 'node:crypto';
import { closeSync, constants as fsConstants, openSync } from 'node:fs';
import net from 'node:net';
import process from 'node:process';
import type {
    CurrentTokenProcessBindings,
    SpawnedJobProcess,
} from '@deepseek-ai/dsh-win32-process';
import { debugLog, isVerboseDebugLogEnabled } from './debug-log.js';
import {
    createBufferStreamCollector,
    createTextStreamCollector,
    type ProcessBufferResult,
    type ProcessOptions,
    type ProcessResult,
} from './process-streams.js';
import { buildMergedEnv, resolveWindowsSpawnTarget } from './win32-exec.js';

type Win32ProcessModule = typeof import('@deepseek-ai/dsh-win32-process');

interface LoadedWin32Runtime {
    mod: Win32ProcessModule;
    api: CurrentTokenProcessBindings;
}

interface NamedPipeEnd {
    fd: number;
    socket: net.Socket;
    closeServer: () => void;
}

const POLL_BACKOFF_MS = [2, 5, 10, 25] as const;

/** Win32 CreateProcessW 标志：禁止为无控制台的 GUI 宿主（如 Electron/DSH 桌面端）弹出控制台/Windows Terminal 窗口。 */
export const WIN32_CREATE_NO_WINDOW = 0x08000000;

/** 包装 dsh-win32-process 绑定表，强制为所有 Job Object 子进程附加 CREATE_NO_WINDOW，避免 GUI 宿主下反复闪窗或触发 ConPTY 0x800700e8。 */
export function withNoWindowCreateProcess(
    rawApi: CurrentTokenProcessBindings,
): CurrentTokenProcessBindings {
    return {
        ...rawApi,
        createProcessW(
            applicationName,
            commandLine,
            processAttributes,
            threadAttributes,
            inheritHandles,
            creationFlags,
            environment,
            currentDirectory,
            startupInfo,
            processInfo,
        ) {
            return rawApi.createProcessW(
                applicationName,
                commandLine,
                processAttributes,
                threadAttributes,
                inheritHandles,
                (creationFlags | WIN32_CREATE_NO_WINDOW) >>> 0,
                environment,
                currentDirectory,
                startupInfo,
                processInfo,
            );
        },
    };
}

let cachedRuntimePromise: Promise<LoadedWin32Runtime> | undefined;

function loadWin32Runtime(): Promise<LoadedWin32Runtime> {
    if (!cachedRuntimePromise) {
        cachedRuntimePromise = import('@deepseek-ai/dsh-win32-process')
            .then((mod) => {
                debugLog('win32-job', '已加载 dsh-win32-process 绑定表并启用 CREATE_NO_WINDOW');
                return {
                    mod,
                    api: withNoWindowCreateProcess(mod.loadWin32ProcessBindings()),
                };
            })
            .catch((error) => {
                debugLog('win32-job', '加载 dsh-win32-process 失败', { error });
                cachedRuntimePromise = undefined;
                throw error;
            });
    }
    return cachedRuntimePromise;
}

function safeCloseFd(fd: number | null): void {
    if (fd === null) return;
    try {
        closeSync(fd);
    } catch {
        // 句柄已关闭时忽略。
    }
}

function safeClosePipe(pipe: NamedPipeEnd | null, closeFd: boolean): void {
    if (!pipe) return;
    if (closeFd) safeCloseFd(pipe.fd);
    pipe.socket.destroy();
    pipe.closeServer();
}

async function openNamedPipe(direction: 'in' | 'out'): Promise<NamedPipeEnd> {
    const pipePath = `\\\\.\\pipe\\dsh-review-${process.pid}-${randomBytes(16).toString('hex')}`;
    let resolveConn!: (socket: net.Socket) => void;
    let rejectConn!: (error: Error) => void;
    const connPromise = new Promise<net.Socket>((resolve, reject) => {
        resolveConn = resolve;
        rejectConn = reject;
    });
    connPromise.catch(() => undefined);
    const server = net.createServer((socket) => {
        server.close();
        resolveConn(socket);
    });
    server.once('error', (error) => rejectConn(error));
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(pipePath, () => {
            server.removeListener('error', reject);
            resolve();
        });
    });
    let fd: number | undefined;
    try {
        fd = openSync(pipePath, direction === 'in' ? fsConstants.O_RDONLY : fsConstants.O_WRONLY);
        const socket = await connPromise;
        return {
            fd,
            socket,
            closeServer: () => {
                try {
                    server.close();
                } catch {
                    // server 可能已在连接建立时关闭。
                }
            },
        };
    } catch (error) {
        if (fd !== undefined) safeCloseFd(fd);
        try {
            server.close();
        } catch {
            // 清理失败不覆盖原始错误。
        }
        throw error;
    }
}

interface CoreJobHooks {
    needsStdinPipe: boolean;
    defaultTimeoutMs: number;
    attachStreams: (
        stdoutSocket: net.Socket,
        stderrSocket: net.Socket,
        stdinSocket: net.Socket | null,
        requestTerminate: () => void,
    ) => void;
    onSpawned?: (stdinSocket: net.Socket | null) => void;
}

interface CoreJobOutcome {
    code: number | null;
    timedOut: boolean;
    aborted: boolean;
    error?: string;
    processTreeStopped: boolean;
}

async function openPipeSet(needsStdinPipe: boolean): Promise<{
    stdoutPipe: NamedPipeEnd;
    stderrPipe: NamedPipeEnd;
    stdinPipe: NamedPipeEnd | null;
    stdinNulFd: number | null;
}> {
    // 使用 Promise.allSettled 确保局部失败时已创建的全部内核 FD/Socket/Server 100% 释放，杜绝句柄泄漏。
    const tasks = needsStdinPipe
        ? [openNamedPipe('out'), openNamedPipe('out'), openNamedPipe('in')]
        : [openNamedPipe('out'), openNamedPipe('out')];
    const settled = await Promise.allSettled(tasks);
    const opened = settled
        .filter((r): r is PromiseFulfilledResult<NamedPipeEnd> => r.status === 'fulfilled')
        .map((r) => r.value);
    const firstFailure = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (firstFailure) {
        for (const pipe of opened) safeClosePipe(pipe, true);
        throw firstFailure.reason;
    }
    const stdoutPipe = opened[0];
    const stderrPipe = opened[1];
    if (!stdoutPipe || !stderrPipe) {
        for (const pipe of opened) safeClosePipe(pipe, true);
        throw new Error('Windows Job stdout/stderr 命名管道初始化失败');
    }
    const stdinPipe = needsStdinPipe ? (opened[2] ?? null) : null;
    if (needsStdinPipe && !stdinPipe) {
        for (const pipe of opened) safeClosePipe(pipe, true);
        throw new Error('Windows Job stdin 命名管道初始化失败');
    }
    let stdinNulFd: number | null = null;
    if (!needsStdinPipe) {
        try {
            stdinNulFd = openSync('\\\\.\\NUL', fsConstants.O_RDONLY);
        } catch (error) {
            safeClosePipe(stdoutPipe, true);
            safeClosePipe(stderrPipe, true);
            throw error;
        }
    }
    return { stdoutPipe, stderrPipe, stdinPipe, stdinNulFd };
}

async function executeWin32Job(
    exe: string,
    args: string[],
    options: Pick<
        ProcessOptions,
        'cwd' | 'timeoutMs' | 'env' | 'inheritEnv' | 'onTimeout' | 'signal'
    >,
    hooks: CoreJobHooks,
): Promise<CoreJobOutcome> {
    if (options.signal?.aborted) {
        return { code: null, timedOut: false, aborted: true, processTreeStopped: true };
    }

    const env = buildMergedEnv(options.env, options.inheritEnv);
    let target: ReturnType<typeof resolveWindowsSpawnTarget>;
    try {
        target = resolveWindowsSpawnTarget(exe, args, options.cwd, env);
    } catch (error) {
        return {
            code: null,
            timedOut: false,
            aborted: false,
            error: error instanceof Error ? error.message : String(error),
            processTreeStopped: true,
        };
    }
    if (!target) {
        return {
            code: null,
            timedOut: false,
            aborted: false,
            error: `无法找到进程执行文件：${exe}`,
            processTreeStopped: true,
        };
    }

    let runtime: LoadedWin32Runtime;
    try {
        runtime = await loadWin32Runtime();
    } catch (error) {
        return {
            code: null,
            timedOut: false,
            aborted: false,
            error: error instanceof Error ? error.message : String(error),
            processTreeStopped: true,
        };
    }
    const { mod, api } = runtime;

    let stdoutPipe: NamedPipeEnd;
    let stderrPipe: NamedPipeEnd;
    let stdinPipe: NamedPipeEnd | null;
    let stdinNulFd: number | null;
    try {
        ({ stdoutPipe, stderrPipe, stdinPipe, stdinNulFd } = await openPipeSet(
            hooks.needsStdinPipe,
        ));
    } catch (error) {
        return {
            code: null,
            timedOut: false,
            aborted: false,
            error: error instanceof Error ? error.message : String(error),
            processTreeStopped: true,
        };
    }

    let fdsClosed = false;
    const closeChildFds = (): void => {
        if (fdsClosed) return;
        fdsClosed = true;
        safeCloseFd(stdinPipe?.fd ?? null);
        safeCloseFd(stdinNulFd);
        safeCloseFd(stdoutPipe.fd);
        safeCloseFd(stderrPipe.fd);
    };
    const cleanupPipes = (): void => {
        closeChildFds();
        safeClosePipe(stdinPipe, false);
        safeClosePipe(stdoutPipe, false);
        safeClosePipe(stderrPipe, false);
    };

    if (options.signal?.aborted) {
        cleanupPipes();
        return { code: null, timedOut: false, aborted: true, processTreeStopped: true };
    }

    // 子进程被 TerminateJobObject 强杀时管道服务端可能收到 ECONNRESET/EPIPE，忽略以避免未捕获异常。
    stdoutPipe.socket.on('error', () => undefined);
    stderrPipe.socket.on('error', () => undefined);

    let wakePoll: (() => void) | undefined;
    const triggerWake = (): void => {
        const fn = wakePoll;
        wakePoll = undefined;
        fn?.();
    };

    let outClosed = false;
    let errClosed = false;
    const outDone = new Promise<void>((resolve) => {
        stdoutPipe.socket.once('close', () => {
            outClosed = true;
            if (errClosed) triggerWake();
            resolve();
        });
    });
    const errDone = new Promise<void>((resolve) => {
        stderrPipe.socket.once('close', () => {
            errClosed = true;
            if (outClosed) triggerWake();
            resolve();
        });
    });

    let child: SpawnedJobProcess | undefined;
    let terminated = false;
    const terminate = (): void => {
        if (terminated || !child) return;
        terminated = true;
        try {
            mod.terminateJob(api, child.job, 143);
        } catch {
            // Job 可能已空或退出。
        }
        triggerWake();
    };

    hooks.attachStreams(stdoutPipe.socket, stderrPipe.socket, stdinPipe?.socket ?? null, terminate);

    const startedAt = Date.now();
    try {
        const stdinFd = stdinPipe ? stdinPipe.fd : stdinNulFd;
        if (stdinFd === null) throw new Error('Windows Job stdin 句柄不可用');
        child = mod.spawnCurrentTokenJobProcess(api, {
            applicationName: target.applicationName,
            command: target.command,
            args: target.args,
            cwd: options.cwd,
            env,
            stdio: {
                stdin: stdinFd,
                stdout: stdoutPipe.fd,
                stderr: stderrPipe.fd,
            },
        });
    } catch (error) {
        cleanupPipes();
        const message = error instanceof Error ? error.message : String(error);
        debugLog('win32-job', '子进程启动失败', { exe, args, cwd: options.cwd, error: message });
        return {
            code: null,
            timedOut: false,
            aborted: false,
            error: message,
            processTreeStopped: true,
        };
    } finally {
        closeChildFds();
    }
    hooks.onSpawned?.(stdinPipe?.socket ?? null);

    let timedOut = false;
    let aborted = false;

    const timer = setTimeout(() => {
        timedOut = true;
        options.onTimeout?.();
        terminate();
    }, options.timeoutMs ?? hooks.defaultTimeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
        aborted = true;
        clearTimeout(timer);
        terminate();
    };
    if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const sleepWakeable = (ms: number): Promise<void> =>
        new Promise((resolve) => {
            const id = setTimeout(() => {
                wakePoll = undefined;
                resolve();
            }, ms);
            wakePoll = () => {
                clearTimeout(id);
                resolve();
            };
        });

    let code: number | null = null;
    let processTreeStopped = false;
    let runtimeError: string | undefined;

    try {
        let exitCode: number | undefined;
        let pollAttempt = 0;
        let postCloseImmediateAttempts = 0;
        for (;;) {
            exitCode = mod.pollProcessExit(api, child.process);
            if (exitCode !== undefined) break;
            // stdout/stderr 管道均已关闭但进程退出码尚未就绪时，先用 setImmediate 快速复探两次，避免立刻撞 Windows 15.6ms timer tick
            if (outClosed && errClosed && postCloseImmediateAttempts < 2) {
                postCloseImmediateAttempts += 1;
                await new Promise<void>((resolve) => setImmediate(resolve));
                continue;
            }
            await sleepWakeable(
                POLL_BACKOFF_MS[Math.min(pollAttempt, POLL_BACKOFF_MS.length - 1)] ?? 100,
            );
            pollAttempt += 1;
        }
        code = exitCode;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        stdinPipe?.socket.destroy();

        if (!mod.isJobEmpty(api, child.job)) {
            try {
                mod.terminateJob(api, child.job, 143);
            } catch {
                // 进程树可能刚好退出。
            }
        }
        const drainDeadline = Date.now() + 10_000;
        let drainAttempt = 0;
        while (!mod.isJobEmpty(api, child.job) && Date.now() < drainDeadline) {
            await sleepWakeable(
                POLL_BACKOFF_MS[Math.min(drainAttempt, POLL_BACKOFF_MS.length - 1)] ?? 100,
            );
            drainAttempt += 1;
        }
        processTreeStopped = mod.isJobEmpty(api, child.job);
        if (timedOut || aborted || !processTreeStopped || isVerboseDebugLogEnabled()) {
            debugLog('win32-job', '子进程结束', {
                exe,
                args,
                cwd: options.cwd,
                code,
                timedOut,
                aborted,
                processTreeStopped,
                durationMs: Date.now() - startedAt,
            });
        }
    } catch (error) {
        runtimeError = error instanceof Error ? error.message : String(error);
        debugLog('win32-job', '子进程等待/清理异常', {
            exe,
            args,
            cwd: options.cwd,
            error: runtimeError,
            durationMs: Date.now() - startedAt,
        });
        if (child) {
            try {
                mod.terminateJob(api, child.job, 143);
            } catch {
                // 尽力终止，最终由 processTreeStopped=false 触发上层恢复门禁。
            }
        }
        processTreeStopped = false;
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        stdinPipe?.socket.destroy();
        const activeChild = child;
        child = undefined;
        if (activeChild) {
            try {
                mod.closeHandleChecked(api, activeChild.process, '审查进程');
            } catch {
                // 关闭原生句柄失败不影响其他句柄释放。
            }
            try {
                mod.closeHandleChecked(api, activeChild.job, '审查进程 Job');
            } catch {
                // 关闭原生句柄失败不中断收尾。
            }
        }
    }

    if (processTreeStopped) {
        const drainGuard = new Promise<void>((resolve) => {
            const id = setTimeout(() => {
                stdoutPipe.socket.destroy();
                stderrPipe.socket.destroy();
                resolve();
            }, 2_000);
            void Promise.all([outDone, errDone]).then(() => {
                clearTimeout(id);
                resolve();
            });
        });
        await drainGuard;
    } else {
        stdoutPipe.socket.destroy();
        stderrPipe.socket.destroy();
    }
    stdinPipe?.closeServer();
    stdoutPipe.closeServer();
    stderrPipe.closeServer();

    return {
        code,
        timedOut,
        aborted,
        ...(runtimeError ? { error: runtimeError } : {}),
        processTreeStopped,
    };
}

export async function runWin32JobProcess(
    exe: string,
    args: string[],
    options: ProcessOptions,
): Promise<ProcessResult> {
    const collector = createTextStreamCollector(options);
    const outcome = await executeWin32Job(exe, args, options, {
        needsStdinPipe: options.input !== undefined,
        defaultTimeoutMs: 120_000,
        attachStreams: (stdoutSocket, stderrSocket, stdinSocket) => {
            collector.attach(stdoutSocket, stderrSocket, stdinSocket);
        },
        onSpawned: (stdinSocket) => {
            collector.writeInitialInput(stdinSocket);
        },
    });
    collector.markSettled();
    collector.flushPendingLines();
    const collected = collector.snapshot();
    return {
        code: outcome.code,
        signal: null,
        timedOut: outcome.timedOut,
        aborted: outcome.aborted,
        stdout: collected.stdout,
        stderr: collected.stderr,
        ...(collected.truncated ? { truncated: true } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(collected.stdinError ? { stdinError: collected.stdinError } : {}),
        processTreeStopped: outcome.processTreeStopped,
    };
}

export async function runWin32JobBuffer(
    exe: string,
    args: string[],
    options: Omit<ProcessOptions, 'onLine' | 'captureStdout' | 'input'>,
): Promise<ProcessBufferResult> {
    const collector = createBufferStreamCollector(options.maxBytes);
    const outcome = await executeWin32Job(exe, args, options, {
        needsStdinPipe: false,
        defaultTimeoutMs: 180_000,
        attachStreams: (stdoutSocket, stderrSocket, _stdinSocket, requestTerminate) => {
            collector.attach(stdoutSocket, stderrSocket, requestTerminate);
        },
    });
    const collected = collector.snapshot();
    return {
        code: outcome.code,
        signal: null,
        timedOut: outcome.timedOut,
        aborted: outcome.aborted,
        stdout: collected.stdout,
        stderr: collected.stderr,
        ...(collected.overflowed ? { overflowed: true } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        processTreeStopped: outcome.processTreeStopped,
    };
}
