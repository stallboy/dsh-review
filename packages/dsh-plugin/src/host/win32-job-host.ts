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
    resolveWindowsExecutable,
    type ProcessBufferResult,
    type ProcessOptions,
    type ProcessResult,
} from './shell.js';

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

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BUFFER_CHARS = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;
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

function buildWin32Env(
    options: Pick<ProcessOptions, 'env' | 'inheritEnv'>,
): Record<string, string> {
    const entries = new Map<string, [string, string]>();
    if (options.inheritEnv !== false) {
        for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined) entries.set(key.toUpperCase(), [key, value]);
        }
    }
    for (const [key, value] of Object.entries(options.env ?? {})) {
        if (value !== undefined) entries.set(key.toUpperCase(), [key, value]);
    }
    return Object.fromEntries(entries.values());
}

function findEnvCaseInsensitive(env: Record<string, string>, name: string): string | undefined {
    const upper = name.toUpperCase();
    for (const [key, value] of Object.entries(env)) {
        if (key.toUpperCase() === upper) return value;
    }
    return undefined;
}

async function openNamedPipe(direction: 'in' | 'out'): Promise<NamedPipeEnd> {
    const pipePath = `\\\\.\\pipe\\dsh-review-${process.pid}-${randomBytes(16).toString('hex')}`;
    let resolveConn!: (socket: net.Socket) => void;
    let rejectConn!: (error: Error) => void;
    const connPromise = new Promise<net.Socket>((resolve, reject) => {
        resolveConn = resolve;
        rejectConn = reject;
    });
    connPromise.catch(() => {});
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
                } catch {}
            },
        };
    } catch (error) {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {}
        }
        try {
            server.close();
        } catch {}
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

    const env = buildWin32Env(options);
    const executable = resolveWindowsExecutable(exe, options.cwd, env);
    if (!executable) {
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

    let spawnApp = executable;
    let spawnCmd = exe;
    let spawnArgs = args;
    if (/\.(?:cmd|bat)$/i.test(executable)) {
        const comspec = findEnvCaseInsensitive(env, 'ComSpec') ?? 'C:\\Windows\\System32\\cmd.exe';
        spawnApp = comspec;
        spawnCmd = comspec;
        // 通过 cmd.exe /d /c call 包装 .cmd/.bat，避免 CreateProcessW 触发 ERROR_BAD_EXE_FORMAT 且保留引号边界。
        spawnArgs = ['/d', '/c', 'call', executable, ...args];
    }

    let stdoutPipe: NamedPipeEnd | null = null;
    let stderrPipe: NamedPipeEnd | null = null;
    let stdinPipe: NamedPipeEnd | null = null;
    let stdinNulFd: number | null = null;
    let fdsClosed = false;

    const closeChildFds = (): void => {
        if (fdsClosed) return;
        fdsClosed = true;
        if (stdinPipe) {
            try {
                closeSync(stdinPipe.fd);
            } catch {}
        }
        if (stdinNulFd !== null) {
            try {
                closeSync(stdinNulFd);
            } catch {}
        }
        if (stdoutPipe) {
            try {
                closeSync(stdoutPipe.fd);
            } catch {}
        }
        if (stderrPipe) {
            try {
                closeSync(stderrPipe.fd);
            } catch {}
        }
    };

    const cleanupPipes = (): void => {
        closeChildFds();
        stdinPipe?.socket.destroy();
        stdoutPipe?.socket.destroy();
        stderrPipe?.socket.destroy();
        stdinPipe?.closeServer();
        stdoutPipe?.closeServer();
        stderrPipe?.closeServer();
    };

    try {
        if (hooks.needsStdinPipe) {
            [stdoutPipe, stderrPipe, stdinPipe] = await Promise.all([
                openNamedPipe('out'),
                openNamedPipe('out'),
                openNamedPipe('in'),
            ]);
        } else {
            [stdoutPipe, stderrPipe] = await Promise.all([
                openNamedPipe('out'),
                openNamedPipe('out'),
            ]);
            stdinNulFd = openSync('\\\\.\\NUL', fsConstants.O_RDONLY);
        }
    } catch (error) {
        cleanupPipes();
        return {
            code: null,
            timedOut: false,
            aborted: false,
            error: error instanceof Error ? error.message : String(error),
            processTreeStopped: true,
        };
    }

    if (options.signal?.aborted) {
        cleanupPipes();
        return { code: null, timedOut: false, aborted: true, processTreeStopped: true };
    }

    // 子进程被 TerminateJobObject 强杀时管道服务端可能收到 ECONNRESET/EPIPE，吞掉错误事件避免未捕获异常。
    stdoutPipe.socket.on('error', () => {});
    stderrPipe.socket.on('error', () => {});

    let wakePoll: (() => void) | undefined;
    const triggerWake = (): void => {
        const fn = wakePoll;
        wakePoll = undefined;
        fn?.();
    };

    let outClosed = false;
    let errClosed = false;
    const outDone = new Promise<void>((resolve) => {
        stdoutPipe!.socket.once('close', () => {
            outClosed = true;
            if (errClosed) triggerWake();
            resolve();
        });
    });
    const errDone = new Promise<void>((resolve) => {
        stderrPipe!.socket.once('close', () => {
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
        } catch {}
        triggerWake();
    };

    hooks.attachStreams(stdoutPipe.socket, stderrPipe.socket, stdinPipe?.socket ?? null, terminate);

    const startedAt = Date.now();
    try {
        child = mod.spawnCurrentTokenJobProcess(api, {
            applicationName: spawnApp,
            command: spawnCmd,
            args: spawnArgs,
            cwd: options.cwd,
            env,
            stdio: {
                stdin: stdinPipe ? stdinPipe.fd : stdinNulFd!,
                stdout: stdoutPipe.fd,
                stderr: stderrPipe.fd,
            },
        });
    } catch (error) {
        cleanupPipes();
        const message = error instanceof Error ? error.message : String(error);
        debugLog('win32-job', '子进程启动失败', {
            exe,
            args,
            cwd: options.cwd,
            error: message,
        });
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
            // 轮询期间保持定时器 ref，防止独立 Node 进程在子进程仍运行时因无其他活动句柄而提前退出。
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
        for (;;) {
            exitCode = mod.pollProcessExit(api, child.process);
            if (exitCode !== undefined) break;
            await sleepWakeable(
                POLL_BACKOFF_MS[Math.min(pollAttempt, POLL_BACKOFF_MS.length - 1)]!,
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
            } catch {}
        }
        const drainDeadline = Date.now() + 10_000;
        let drainAttempt = 0;
        while (!mod.isJobEmpty(api, child.job) && Date.now() < drainDeadline) {
            await sleepWakeable(
                POLL_BACKOFF_MS[Math.min(drainAttempt, POLL_BACKOFF_MS.length - 1)]!,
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
            } catch {}
        }
        processTreeStopped = false;
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        stdinPipe?.socket.destroy();
        // 先置空 child 再关闭原生 HANDLE，杜绝 drainGuard 阶段异步回调对已释放句柄调用 TerminateJobObject。
        const activeChild = child;
        child = undefined;
        if (activeChild) {
            try {
                mod.closeHandleChecked(api, activeChild.process, '审查进程');
            } catch {}
            try {
                mod.closeHandleChecked(api, activeChild.job, '审查进程 Job');
            } catch {}
        }
    }

    if (processTreeStopped) {
        // 整棵进程树已退出，等待管道内核缓冲区剩余字节冲刷完毕；设 2 秒护栏防止异常泄露句柄导致挂死。
        const drainGuard = new Promise<void>((resolve) => {
            const id = setTimeout(() => {
                stdoutPipe?.socket.destroy();
                stderrPipe?.socket.destroy();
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
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const captureStdout = options.captureStdout !== false;
    const exchange = typeof options.input === 'object' ? options.input : undefined;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let pendingStdout = '';
    let pendingStderr = '';
    let stdinError: string | undefined;
    let replied = false;
    let settled = false;

    const outcome = await executeWin32Job(exe, args, options, {
        needsStdinPipe: options.input !== undefined,
        defaultTimeoutMs: 120_000,
        attachStreams: (stdoutSocket, stderrSocket, stdinSocket) => {
            const emit = (stream: 'stdout' | 'stderr', chunk: string): void => {
                if (!options.onLine && (!exchange || stream !== 'stdout')) return;
                const buffer = stream === 'stdout' ? pendingStdout + chunk : pendingStderr + chunk;
                const lines = buffer.split(/\r?\n/);
                let rest = lines.pop() ?? '';
                if (rest.length > MAX_LINE_BUFFER_CHARS) rest = rest.slice(-MAX_LINE_BUFFER_CHARS);
                if (stream === 'stdout') pendingStdout = rest;
                else pendingStderr = rest;
                for (const line of lines) {
                    options.onLine?.(line, stream);
                    if (stream !== 'stdout' || replied) continue;
                    const response = exchange?.reply(line);
                    if (!response) continue;
                    replied = true;
                    void response.then(
                        (value) => {
                            if (!settled && stdinSocket && !stdinSocket.destroyed)
                                stdinSocket.end(value);
                        },
                        () => {
                            if (!settled && stdinSocket && !stdinSocket.destroyed)
                                stdinSocket.end();
                        },
                    );
                }
            };

            stdoutSocket.setEncoding('utf8');
            stderrSocket.setEncoding('utf8');
            stdoutSocket.on('data', (chunk: string) => {
                if (captureStdout) {
                    const bytes = Buffer.byteLength(chunk);
                    if (stdoutBytes + bytes <= maxBytes) {
                        stdout += chunk;
                        stdoutBytes += bytes;
                    } else {
                        truncated = true;
                        if (stdoutBytes < maxBytes) {
                            stdout += Buffer.from(chunk, 'utf8')
                                .subarray(0, maxBytes - stdoutBytes)
                                .toString('utf8');
                            stdoutBytes = maxBytes;
                        }
                    }
                }
                emit('stdout', chunk);
            });
            stderrSocket.on('data', (chunk: string) => {
                const bytes = Buffer.byteLength(chunk);
                if (stderrBytes + bytes <= maxBytes) {
                    stderr += chunk;
                    stderrBytes += bytes;
                } else {
                    truncated = true;
                    if (stderrBytes < maxBytes) {
                        stderr += Buffer.from(chunk, 'utf8')
                            .subarray(0, maxBytes - stderrBytes)
                            .toString('utf8');
                        stderrBytes = maxBytes;
                    }
                }
                emit('stderr', chunk);
            });

            if (stdinSocket) {
                stdinSocket.on('error', (error: NodeJS.ErrnoException) => {
                    stdinError = error.code ?? 'UNKNOWN';
                });
            }
        },
        onSpawned: (stdinSocket) => {
            if (!stdinSocket) return;
            if (exchange) stdinSocket.write(exchange.initial);
            else if (typeof options.input === 'string') stdinSocket.end(options.input);
            else stdinSocket.end();
        },
    });

    settled = true;
    if (pendingStdout) options.onLine?.(pendingStdout, 'stdout');
    if (pendingStderr) options.onLine?.(pendingStderr, 'stderr');

    return {
        code: outcome.code,
        signal: null,
        timedOut: outcome.timedOut,
        aborted: outcome.aborted,
        stdout,
        stderr,
        ...(truncated ? { truncated: true } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(stdinError ? { stdinError } : {}),
        processTreeStopped: outcome.processTreeStopped,
    };
}

export async function runWin32JobBuffer(
    exe: string,
    args: string[],
    options: Omit<ProcessOptions, 'onLine' | 'captureStdout' | 'input'>,
): Promise<ProcessBufferResult> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflowed = false;

    const outcome = await executeWin32Job(exe, args, options, {
        needsStdinPipe: false,
        defaultTimeoutMs: 180_000,
        attachStreams: (stdoutSocket, stderrSocket, _stdinSocket, requestTerminate) => {
            stdoutSocket.on('data', (chunk: Buffer) => {
                stdoutBytes += chunk.length;
                if (stdoutBytes <= maxBytes) {
                    stdoutChunks.push(chunk);
                } else if (!overflowed) {
                    overflowed = true;
                    requestTerminate();
                }
            });
            stderrSocket.on('data', (chunk: Buffer) => {
                if (stderrBytes < MAX_STDERR_BYTES) {
                    const remaining = MAX_STDERR_BYTES - stderrBytes;
                    stderrChunks.push(
                        chunk.length > remaining ? chunk.subarray(0, remaining) : chunk,
                    );
                    stderrBytes += Math.min(chunk.length, remaining);
                }
            });
        },
    });

    return {
        code: outcome.code,
        signal: null,
        timedOut: outcome.timedOut,
        aborted: outcome.aborted,
        stdout: overflowed ? Buffer.alloc(0) : Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        ...(overflowed ? { overflowed: true } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        processTreeStopped: outcome.processTreeStopped,
    };
}
