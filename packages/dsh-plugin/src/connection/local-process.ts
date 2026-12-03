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

export class LocalCentralProcess {
    private child: ChildProcess | null = null;
    private exited: Promise<void> | null = null;
    private terminated = true;

    constructor(
        readonly entry: URL = new URL(
            '../../central-runtime/server/dist/owned.js',
            import.meta.url,
        ),
        private readonly onExit: () => void = () => {},
        private readonly spawnProcess: typeof spawn = spawn,
    ) {}

    get running(): boolean {
        return this.child !== null && !this.terminated;
    }

    async available(entry = this.entry): Promise<boolean> {
        try {
            await access(entry);
            return true;
        } catch {
            return false;
        }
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
        if (Number(process.versions.node.split('.')[0]) < 24)
            throw new Error('本机中央需要 Node.js 24 或更新运行时');
        if (!(await this.available(entry)))
            throw new Error('当前插件未包含中央运行包，请安装本机整合插件包，或连接已有中央');
        const entryPath = fileURLToPath(entry);
        debugLog('local-central', '拉起本机中央子进程', {
            entryPath,
            dataDir: input.dataDir,
            reviewIdentity: input.reviewIdentity,
        });
        const child = this.spawnProcess(process.execPath, [entryPath], {
            windowsHide: true,
            shell: false,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        this.child = child;
        this.terminated = false;
        this.exited = new Promise((resolve) => {
            let settled = false;
            const settle = (code?: number | null, signal?: NodeJS.Signals | null) => {
                if (settled) return;
                settled = true;
                child.off('exit', settle);
                debugLog('local-central', '本机中央子进程退出', {
                    pid: child.pid,
                    code: code ?? child.exitCode,
                    signal: signal ?? child.signalCode,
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
                debugLog('local-central', '本机中央子进程 spawn error', {
                    pid: child.pid,
                    error: error?.message,
                });
                // AC-PLUGIN-CENTRAL-02：spawn 失败仅触发 error 不触发 exit，须同步 resolve exited 并记录终态，防止 stop() 挂起死锁队列。
                if (
                    child.pid !== undefined &&
                    child.exitCode === null &&
                    child.signalCode === null
                ) {
                    try {
                        child.kill();
                    } catch {
                        // 子进程未启动或已不可杀死时仍按终态收口。
                    }
                }
                settle();
            };
            child.once('exit', settle);
            child.on('error', onProcessError);
        });
        try {
            return await new Promise<LocalReady>((resolve, reject) => {
                const timer = setTimeout(() => finish(new Error('本机中央启动超时')), 20000);
                const onError = () => finish(new Error('无法启动本机中央进程'));
                const onExit = () =>
                    finish(new Error('本机中央在就绪前退出，请检查运行包和本地审核身份'));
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
                    else resolve(value!);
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
        if (!child || this.terminated) return;
        const killSafely = () => {
            try {
                if (
                    child.pid !== undefined &&
                    child.exitCode === null &&
                    child.signalCode === null
                ) {
                    child.kill();
                }
            } catch {
                // 进程可能已退出或未成功启动。
            }
        };
        if (child.connected) {
            try {
                child.send({ type: 'stop' }, (error) => {
                    if (error) killSafely();
                });
            } catch {
                killSafely();
            }
        } else {
            killSafely();
        }
        const timer = setTimeout(killSafely, 5000);
        try {
            await this.exited;
        } finally {
            clearTimeout(timer);
        }
    }
}
