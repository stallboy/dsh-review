/**
 * 进程标准输出/错误流公共收集器与类型定义：
 * 由 shell.ts 与 win32-job-host.ts 共享，彻底消除两模块间的循环依赖与双份流处理代码，
 * 并确保多字节 UTF-8 截断不产生非法替换字符（\uFFFD）。
 */

import type { Readable, Writable } from 'node:stream';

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
    input?:
        | string
        | Buffer
        | { initial: string; reply: (line: string) => Promise<string> | undefined };
    onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
    onTimeout?: () => void;
    maxBytes?: number;
    /** 为 false 时仅向 onLine 流式推送，不累积 stdout 字符串，避免长事件流触发上限截断。 */
    captureStdout?: boolean;
    /** 为 true 时在 Windows 上经 Job Object、在 POSIX 上经独立进程组保证退出后整棵后代进程树停止并汇报 processTreeStopped。 */
    killTreeOnExit?: boolean;
    /** 为 true 时表示调用方确认该命令为无外部 hook/无后台孙进程的本地单进程叶子命令；Windows 下正常退出直走原生 spawn，超时/取消/超限时仍走整树清理。 */
    fastLeafProcess?: boolean;
    /** 取消会触发进程树清理，命令在清理尝试结束后返回。 */
    signal?: AbortSignal;
}

export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_LINE_BUFFER_CHARS = 4 * 1024 * 1024;
export const MAX_STDERR_BYTES = 1024 * 1024;

/** 按字节上限安全截断 UTF-8 字符串：回退跳过末尾被劈开的 UTF-8 多字节序列，避免产生 \uFFFD。 */
export function sliceUtf8Safe(chunk: string, maxBytes: number): string {
    if (maxBytes <= 0) return '';
    const buf = Buffer.from(chunk, 'utf8');
    if (buf.length <= maxBytes) return chunk;
    let end = maxBytes;
    // 若截断位置落在 UTF-8 续字节（10xxxxxx）上，向前退回至该字符起始字节之前。
    while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
        end -= 1;
    }
    return buf.subarray(0, end).toString('utf8');
}

export interface TextStreamCollector {
    attach(stdout: Readable | null, stderr: Readable | null, stdin: Writable | null): void;
    writeInitialInput(stdin: Writable | null): void;
    markSettled(): void;
    flushPendingLines(): void;
    snapshot(): {
        stdout: string;
        stderr: string;
        truncated: boolean;
        stdinError?: string;
    };
}

export function createTextStreamCollector(options: ProcessOptions): TextStreamCollector {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const captureStdout = options.captureStdout !== false;
    const exchange =
        typeof options.input === 'object' && !Buffer.isBuffer(options.input)
            ? options.input
            : undefined;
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

    return {
        attach(stdoutStream, stderrStream, stdinStream) {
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
                            if (!settled && stdinStream && !stdinStream.destroyed) {
                                stdinStream.end(value);
                            }
                        },
                        () => {
                            if (!settled && stdinStream && !stdinStream.destroyed) {
                                stdinStream.end();
                            }
                        },
                    );
                }
            };

            stdoutStream?.setEncoding('utf8');
            stderrStream?.setEncoding('utf8');
            stdoutStream?.on('data', (chunk: string) => {
                if (captureStdout) {
                    const bytes = Buffer.byteLength(chunk);
                    if (stdoutBytes + bytes <= maxBytes) {
                        stdout += chunk;
                        stdoutBytes += bytes;
                    } else {
                        truncated = true;
                        if (stdoutBytes < maxBytes) {
                            stdout += sliceUtf8Safe(chunk, maxBytes - stdoutBytes);
                            stdoutBytes = maxBytes;
                        }
                    }
                }
                emit('stdout', chunk);
            });
            stderrStream?.on('data', (chunk: string) => {
                const bytes = Buffer.byteLength(chunk);
                if (stderrBytes + bytes <= maxBytes) {
                    stderr += chunk;
                    stderrBytes += bytes;
                } else {
                    truncated = true;
                    if (stderrBytes < maxBytes) {
                        stderr += sliceUtf8Safe(chunk, maxBytes - stderrBytes);
                        stderrBytes = maxBytes;
                    }
                }
                emit('stderr', chunk);
            });
            stdinStream?.on('error', (error: NodeJS.ErrnoException) => {
                stdinError = error.code ?? 'UNKNOWN';
            });
        },
        writeInitialInput(stdinStream) {
            if (!stdinStream) return;
            if (exchange) stdinStream.write(exchange.initial);
            else if (typeof options.input === 'string' || Buffer.isBuffer(options.input))
                stdinStream.end(options.input);
            else stdinStream.end();
        },
        markSettled() {
            settled = true;
        },
        flushPendingLines() {
            if (pendingStdout) {
                const rest = pendingStdout;
                pendingStdout = '';
                options.onLine?.(rest, 'stdout');
            }
            if (pendingStderr) {
                const rest = pendingStderr;
                pendingStderr = '';
                options.onLine?.(rest, 'stderr');
            }
        },
        snapshot() {
            return {
                stdout,
                stderr,
                truncated,
                ...(stdinError ? { stdinError } : {}),
            };
        },
    };
}

export interface BufferStreamCollector {
    attach(stdout: Readable | null, stderr: Readable | null, onOverflow: () => void): void;
    isOverflowed(): boolean;
    snapshot(): { stdout: Buffer; stderr: string; overflowed: boolean };
}

export function createBufferStreamCollector(maxBytesInput?: number): BufferStreamCollector {
    const maxBytes = maxBytesInput ?? DEFAULT_MAX_BYTES;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflowed = false;

    return {
        attach(stdoutStream, stderrStream, onOverflow) {
            stdoutStream?.on('data', (chunk: Buffer) => {
                stdoutBytes += chunk.length;
                if (stdoutBytes <= maxBytes) {
                    stdoutChunks.push(chunk);
                } else if (!overflowed) {
                    overflowed = true;
                    onOverflow();
                }
            });
            stderrStream?.on('data', (chunk: Buffer) => {
                if (stderrBytes < MAX_STDERR_BYTES) {
                    const remaining = MAX_STDERR_BYTES - stderrBytes;
                    stderrChunks.push(
                        chunk.length > remaining ? chunk.subarray(0, remaining) : chunk,
                    );
                    stderrBytes += Math.min(chunk.length, remaining);
                }
            });
        },
        isOverflowed() {
            return overflowed;
        },
        snapshot() {
            return {
                stdout: overflowed ? Buffer.alloc(0) : Buffer.concat(stdoutChunks),
                stderr: Buffer.concat(stderrChunks).toString('utf8'),
                overflowed,
            };
        },
    };
}
