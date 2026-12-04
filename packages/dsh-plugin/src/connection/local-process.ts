/**
 * 本机托管中央子进程管理器（AC-PLUGIN-CENTRAL-02）：
 * - 使用 `stderr: 'pipe'` + 8 KiB 环形缓冲采集启动/运行期诊断日志；
 * - 区分 spawn 失败与运行期 IPC `error`，防止子进程尚存活时提前 `settle()`；
 * - `stop()` 执行分阶段停机：`IPC stop → 5s SIGTERM → 3s SIGKILL → 超时兜底`。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { debugLog } from '../host/runtime/debug-log.js';

export interface LocalReady {
    centerUrl: string;
    centralId: string;
    nodeId: string;
    token: string;
    localAccess?: true;
}

const STDERR_RING_LIMIT = 8 * 1024;
const STOP_SIGTERM_DELAY_MS = 5_000;
const STOP_SIGKILL_DELAY_MS = 3_000;
const STOP_HARD_TIMEOUT_MS = 10_000;

export class LocalCentralProcess {
    private child: ChildProcess | null = null;
    private exited: Promise<void> | null = null;
    private terminated = true;
    private stderrTail = '';

    constructor(
        readonly entry: URL = new URL(
            '../../central-runtime/server/dist/owned.js',
            import.meta.url,
        ),
        private readonly onExit: () => void = () => undefined,
        private readonly spawnProcess: typeof spawn = spawn,
    ) {}

    get running(): boolean {
        return this.child !== null && !this.terminated;
    }

    get recentStderr(): string {
        return this.stderrTail;
    }

    async available(entry = this.entry): Promise<boolean> {
        try {
            await access(entry);
            return true;
        } catch {
            return false;
        }
    }

    private appendStderr(chunk: Buffer | string): void {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (!text) return;
        const combined = this.stderrTail + text;
        this.stderrTail =
            combined.length > STDERR_RING_LIMIT
                ? combined.slice(combined.length - STDERR_RING_LIMIT)
                : combined;
    }

    async start(
        input: {
            dataDir: string;
            reviewIdentity: string;
            password: string;
            node?: { nodeId: string; token: string };
        },
        entry = this.entry,
    ): Promise<LocalReady> {
        if (this.child) throw new Error('本机中央已经启动');
        if (Number(process.versions.node.split('.')[0]) < 24) {
            throw new Error('本机中央需要 Node.js 24 或更新运行时');
        }
        if (!(await this.available(entry))) {
            throw new Error('当前插件未包含中央运行包，请安装本机整合插件包，或连接已有中央');
        }
        const entryPath = fileURLToPath(entry);
        this.stderrTail = '';
        debugLog('local-central', '拉起本机中央子进程', {
            entryPath,
            dataDir: input.dataDir,
            reviewIdentity: input.reviewIdentity,
        });
        const child = this.spawnProcess(process.execPath, [entryPath], {
            windowsHide: true,
            shell: false,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
            this.appendStderr(chunk);
        });
        this.child = child;
        this.terminated = false;
        this.exited = new Promise((resolve) => {
            let settled = false;
            const settle = (code?: number | null, signal?: NodeJS.Signals | null) => {
                if (settled) return;
                settled = true;
                child.off('exit', settle);
                const stderrSnippet = this.stderrTail.trim().slice(-600);
                debugLog('local-central', '本机中央子进程退出', {
                    pid: child.pid,
                    code: code ?? child.exitCode,
                    signal: signal ?? child.signalCode,
                    ...(stderrSnippet ? { stderr: stderrSnippet } : {}),
                });
                if (this.child === child) {
                    this.child = null;
                    this.terminated = true;
                }
                resolve();
                this.onExit();
            };
            const onProcessError = (error?: Error) => {
                if (settled) return;
                debugLog('local-central', '本机中央子进程 error 事件', {
                    pid: child.pid,
                    error: error?.message,
                });
                // 仅当 spawn 未能启动（无 pid）时才不会触发 exit，须同步 settle 防止 stop() 死等；
                // 已启动进程的运行期 IPC error 仅记录日志，等待真实 exit 事件收口。
                if (child.pid === undefined) {
                    settle();
                }
            };
            child.once('exit', settle);
            child.on('error', onProcessError);
        });
        try {
            return await new Promise<LocalReady>((resolve, reject) => {
                const timer = setTimeout(() => finish(new Error('本机中央启动超时')), 20000);
                const onError = () => finish(new Error('无法启动本机中央进程'));
                const onExit = () => {
                    const tail = this.stderrTail.trim().slice(-300);
                    finish(
                        new Error(
                            tail
                                ? `本机中央在就绪前退出，请检查运行包和本地审核身份（${tail}）`
                                : '本机中央在就绪前退出，请检查运行包和本地审核身份',
                        ),
                    );
                };
                const onMessage = (message: unknown) => {
                    const value = message as Partial<LocalReady> & {
                        type?: string;
                        message?: string;
                    };
                    if (value?.type === 'error') {
                        debugLog('local-central', '本机中央返回初始化错误', {
                            detail: value.message,
                        });
                        finish(new Error('本机中央初始化失败，请检查运行包、数据目录和审核身份'));
                    }
                    if (
                        value?.type === 'ready' &&
                        typeof value.centerUrl === 'string' &&
                        typeof value.centralId === 'string' &&
                        typeof value.nodeId === 'string' &&
                        typeof value.token === 'string'
                    ) {
                        debugLog('local-central', '本机中央已就绪', {
                            pid: child.pid,
                            centerUrl: value.centerUrl,
                            centralId: value.centralId,
                            nodeId: value.nodeId,
                        });
                        finish(undefined, value as LocalReady);
                    }
                };
                const finish = (error?: Error, value?: LocalReady) => {
                    clearTimeout(timer);
                    child.off('error', onError);
                    child.off('exit', onExit);
                    child.off('message', onMessage);
                    if (error) reject(error);
                    else if (value) resolve(value);
                    else reject(new Error('本机中央未返回启动就绪信息'));
                };
                child.once('error', onError);
                child.once('exit', onExit);
                child.on('message', onMessage);
                try {
                    child.send({ type: 'start', ...input }, (error) => {
                        if (error) onError();
                    });
                } catch {
                    onError();
                }
            });
        } catch (error) {
            await this.stop();
            throw error;
        }
    }

    async stop(): Promise<void> {
        const child = this.child;
        const exited = this.exited;
        if (!child || this.terminated) return;

        const isAlive = () =>
            child.pid !== undefined && child.exitCode === null && child.signalCode === null;
        const sendSignal = (sig?: NodeJS.Signals) => {
            try {
                if (isAlive()) child.kill(sig);
            } catch {
                // 进程可能已退出或权限不可达，交由退出监听或超时兜底处理。
            }
        };

        let sigtermTimer: ReturnType<typeof setTimeout> | undefined;
        let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
        let hardTimer: ReturnType<typeof setTimeout> | undefined;

        const escalateKill = () => {
            sendSignal('SIGTERM');
            sigkillTimer = setTimeout(() => sendSignal('SIGKILL'), STOP_SIGKILL_DELAY_MS);
            sigkillTimer.unref?.();
        };

        if (child.connected) {
            try {
                child.send({ type: 'stop' }, (error) => {
                    if (error) escalateKill();
                });
            } catch {
                escalateKill();
            }
            sigtermTimer = setTimeout(escalateKill, STOP_SIGTERM_DELAY_MS);
            sigtermTimer.unref?.();
        } else {
            escalateKill();
        }

        try {
            if (exited) {
                await Promise.race([
                    exited,
                    new Promise<void>((resolve) => {
                        hardTimer = setTimeout(() => {
                            sendSignal('SIGKILL');
                            if (this.child === child) {
                                this.child = null;
                                this.terminated = true;
                            }
                            resolve();
                        }, STOP_HARD_TIMEOUT_MS);
                        hardTimer.unref?.();
                    }),
                ]);
            }
        } finally {
            if (sigtermTimer) clearTimeout(sigtermTimer);
            if (sigkillTimer) clearTimeout(sigkillTimer);
            if (hardTimer) clearTimeout(hardTimer);
        }
    }
}
