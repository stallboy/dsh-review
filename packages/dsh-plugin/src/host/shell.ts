import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { delimiter, join } from 'node:path';
import process from 'node:process';
import { runWin32JobBuffer, runWin32JobProcess } from './win32-job-host.js';

export interface ProcessResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    aborted?: boolean;
    stdout: string;
    stderr: string;
    truncated?: boolean;
    error?: string;
    stdinError?: string;
    processTreeStopped?: boolean;
}

export interface ProcessBufferResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    aborted?: boolean;
    stdout: Buffer;
    stderr: string;
    overflowed?: boolean;
    error?: string;
    processTreeStopped?: boolean;
}

export interface ProcessOptions {
    cwd: string;
    timeoutMs?: number;
    env?: Record<string, string>;
    inheritEnv?: boolean;
    input?: string | { initial: string; reply: (line: string) => Promise<string> | undefined };
    onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
    onTimeout?: () => void;
    maxBytes?: number;
    /** 为 false 时仅向 onLine 流式推送，不累积 stdout 字符串，避免长事件流触发上限截断。 */
    captureStdout?: boolean;
    /** 为 true 时在 Windows 上经 Job Object、在 POSIX 上经独立进程组保证退出后整棵后代进程树停止并汇报 processTreeStopped。 */
    killTreeOnExit?: boolean;
    /** 取消会触发进程树清理，命令在清理尝试结束后返回。 */
    signal?: AbortSignal;
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BUFFER_CHARS = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;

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
            // macOS (XNU) 在进程组仅剩尚未被 waitpid 回收的退出中/僵尸进程时可能短暂返回 EPERM，需继续等待回收直至 ESRCH。
        }
        if (attempt > 0) {
            try {
                process.kill(-pid, 'SIGKILL');
            } catch {
                try {
                    process.kill(pid, 'SIGKILL');
                } catch {}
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
        } catch {}
    }
    return waitProcessGroupGone(pid);
}

function isRegularFile(candidate: string): boolean {
    try {
        return statSync(candidate).isFile();
    } catch {
        return false;
    }
}

function lookupWin32Env(
    env: Record<string, string | undefined> | undefined,
    name: string,
): string | undefined {
    if (!env) return process.env[name];
    const target = name.toUpperCase();
    for (const [key, value] of Object.entries(env)) {
        if (key.toUpperCase() === target && value !== undefined) return value;
    }
    return undefined;
}

const windowsPathCache = new Map<string, string | null>();
const MAX_WINDOWS_PATH_CACHE = 128;

/** Windows 共享可执行文件解析：拒绝同名目录，同时支持带路径分隔符/绝对路径按 PATHEXT 补全后缀。 */
export function resolveWindowsExecutable(
    command: string,
    cwd: string,
    env?: Record<string, string | undefined>,
): string | null {
    const hasSep = command.includes('/') || command.includes('\\');
    const hasExt = path.extname(command).length > 0;
    const pathext = lookupWin32Env(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
    const exts = hasExt ? [''] : pathext.split(';').filter(Boolean);

    if (hasSep) {
        const base = path.isAbsolute(command) ? command : path.resolve(cwd, command);
        if (isRegularFile(base)) return base;
        if (!hasExt) {
            for (const ext of exts) {
                const candidate = `${base}${ext}`;
                if (isRegularFile(candidate)) return candidate;
            }
        }
        return null;
    }

    // 优先检查 cwd 下的同名可执行文件（不做跨目录缓存）
    for (const ext of exts) {
        const localCandidate = join(cwd, `${command}${ext}`);
        if (isRegularFile(localCandidate)) return localCandidate;
    }

    const pathEnv = lookupWin32Env(env, 'PATH') ?? '';
    const cacheKey = `${command}\0${pathext}\0${pathEnv}`;
    if (windowsPathCache.has(cacheKey)) {
        const cached = windowsPathCache.get(cacheKey) ?? null;
        if (cached === null || isRegularFile(cached)) return cached;
        windowsPathCache.delete(cacheKey);
    }

    let resolved: string | null = null;
    for (const dir of pathEnv.split(delimiter)) {
        if (!dir) continue;
        for (const ext of exts) {
            const candidate = join(dir, `${command}${ext}`);
            if (isRegularFile(candidate)) {
                resolved = candidate;
                break;
            }
        }
        if (resolved) break;
    }
    if (windowsPathCache.size >= MAX_WINDOWS_PATH_CACHE) windowsPathCache.clear();
    windowsPathCache.set(cacheKey, resolved);
    return resolved;
}

/** 在 Windows 非 Job 路径下解析 PATH 中的 .cmd/.bat，改由 cmd.exe 包装执行以兼容 Node 24。 */
function resolveSpawnTarget(
    exe: string,
    args: string[],
    cwd: string,
): { command: string; args: string[] } {
    if (process.platform !== 'win32') return { command: exe, args };
    const resolved = resolveWindowsExecutable(exe, cwd);
    if (resolved && /\.(?:cmd|bat)$/i.test(resolved)) {
        const comspec = process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'cmd.exe';
        return { command: comspec, args: ['/d', '/c', 'call', resolved, ...args] };
    }
    return { command: resolved ?? exe, args };
}

export function runProcess(
    exe: string,
    args: string[],
    options: ProcessOptions,
): Promise<ProcessResult> {
    if (process.platform === 'win32' && options.killTreeOnExit === true) {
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
        const target = resolveSpawnTarget(exe, args, options.cwd);
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(target.command, target.args, {
                cwd: options.cwd,
                windowsHide: true,
                // 独立的 POSIX 进程组可在退出或取消时一次停止所有后代进程。
                detached: process.platform !== 'win32',
                env:
                    options.inheritEnv === false
                        ? (options.env ?? {})
                        : { ...process.env, ...options.env },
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
            });
            return;
        }
        const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
        const captureStdout = options.captureStdout !== false;
        let stdout = '';
        let stderr = '';
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let truncated = false;
        let pendingStdout = '';
        let pendingStderr = '';
        let timedOut = false;
        let aborted = false;
        let stdinError: string | undefined;
        let termination: Promise<boolean> | undefined;
        let settled = false;
        const terminate = () => (termination ??= killTree(child.pid));
        const exchange = typeof options.input === 'object' ? options.input : undefined;
        let replied = false;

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
                        if (!settled) child.stdin?.end(value);
                    },
                    () => {
                        if (!settled) child.stdin?.end();
                    },
                );
            }
        };

        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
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
        child.stderr?.on('data', (chunk: string) => {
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

        // 即使主进程正常退出，POSIX 同组子进程也可能仍在运行。
        const finish = (
            code: number | null,
            signal: NodeJS.Signals | null,
            error?: string,
        ): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            const shouldKill =
                timedOut ||
                aborted ||
                process.platform !== 'win32' ||
                options.killTreeOnExit === true;
            const cleanup = shouldKill ? terminate() : Promise.resolve(undefined);
            void cleanup.then((processTreeStopped) => {
                if (pendingStdout) options.onLine?.(pendingStdout, 'stdout');
                if (pendingStderr) options.onLine?.(pendingStderr, 'stderr');
                resolve({
                    code,
                    signal,
                    timedOut,
                    aborted,
                    stdout,
                    stderr,
                    ...(truncated ? { truncated: true } : {}),
                    ...(error ? { error } : {}),
                    ...(stdinError ? { stdinError } : {}),
                    ...(timedOut || aborted || options.killTreeOnExit
                        ? { processTreeStopped }
                        : {}),
                });
            });
        };

        child.on('error', (error) => finish(null, null, error.message));
        child.on('close', (code, signal) => finish(code, signal));
        child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
            stdinError = error.code ?? 'UNKNOWN';
        });
        if (exchange) child.stdin?.write(exchange.initial);
        else child.stdin?.end(typeof options.input === 'string' ? options.input : undefined);
    });
}

/** 二进制精确字节受控子进程：统一进程组 / Windows Job Object 清理、超时、有界 stderr 与超限早停。 */
export function runProcessBuffer(
    exe: string,
    args: string[],
    options: Omit<ProcessOptions, 'onLine' | 'captureStdout' | 'input'>,
): Promise<ProcessBufferResult> {
    if (process.platform === 'win32' && options.killTreeOnExit === true) {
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
        const target = resolveSpawnTarget(exe, args, options.cwd);
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(target.command, target.args, {
                cwd: options.cwd,
                windowsHide: true,
                detached: process.platform !== 'win32',
                env:
                    options.inheritEnv === false
                        ? (options.env ?? {})
                        : { ...process.env, ...options.env },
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
            });
            return;
        }

        const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let overflowed = false;
        let timedOut = false;
        let aborted = false;
        let settled = false;
        let termination: Promise<boolean> | undefined;

        const terminate = () => (termination ??= killTree(child.pid));

        child.stdout?.on('data', (chunk: Buffer) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes <= maxBytes) {
                stdoutChunks.push(chunk);
            } else if (!overflowed) {
                overflowed = true;
                void terminate();
            }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderrBytes < MAX_STDERR_BYTES) {
                const remaining = MAX_STDERR_BYTES - stderrBytes;
                stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
                stderrBytes += Math.min(chunk.length, remaining);
            }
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
            const shouldKill =
                timedOut ||
                aborted ||
                overflowed ||
                process.platform !== 'win32' ||
                options.killTreeOnExit === true;
            const cleanup = shouldKill ? terminate() : Promise.resolve(undefined);
            void cleanup.then((processTreeStopped) => {
                resolve({
                    code,
                    signal,
                    timedOut,
                    aborted,
                    stdout: overflowed ? Buffer.alloc(0) : Buffer.concat(stdoutChunks),
                    stderr: Buffer.concat(stderrChunks).toString('utf8'),
                    ...(overflowed ? { overflowed: true } : {}),
                    ...(error ? { error } : {}),
                    ...(timedOut || aborted || overflowed || options.killTreeOnExit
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
