/**
 * 托管工作副本注册表与运行时生命周期管理：
 * - 初始化失败路径强制执行 `api.closeAudit()` 防止租约通道/定时器泄漏；
 * - `stop()` 先等待所有并发 `initializing` 收敛后再逐一关闭全部 `ReviewApi`；
 * - `inspectWorkspace` 异常输出脱敏调试日志，消除静默吞错；
 * - `executionConfigHash` 经 `normalizeNodeExecutionSettings` 规范化生成，并复用零子进程 `readGitBranchFast`。
 */

import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectRecord, WorkspaceRegistration } from '@dsh-review/protocol';
import { ReviewApi } from '../host/api/api.js';
import type { AppSettings } from '../host/domain/types.js';
import { debugLog } from '../host/runtime/debug-log.js';
import type { TaskDebugLogStore } from '../host/runtime/task-debug-log.js';
import {
    DEFAULT_SETTINGS,
    inspectVcsDirectory,
    normalizeNodeExecutionSettings,
} from '../host/runtime/settings.js';
import { runProcess } from '../host/runtime/shell.js';
import { readGitBranchFast, validateExternalShadowGitPath } from '../host/vcs/index.js';
import { decorateManagedVcs, ManagedDelivery } from './managed-delivery.js';
import type { ManagedJournal } from './managed-journal.js';
import {
    executionConfigHash,
    normalizedShadowGitRoot,
    WorkspaceConfigurationError,
    WorkspaceTargetError,
    type ManagedAuditSessions,
    type ManagedWorkspace,
    type WorkspaceRuntime,
} from './types.js';

export { readGitBranchFast };

function redactWorkspaceError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return raw
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
        .replace(/[^\s/]+:\/\/[^\s]+/g, '[已隐藏]')
        .slice(0, 300);
}

export class WorkspaceRegistry {
    private readonly runtimes = new Map<string, WorkspaceRuntime>();
    private readonly configs = new Map<string, ManagedWorkspace>();
    private readonly declarations = new Map<string, WorkspaceRegistration>();
    private readonly initializing = new Map<string, Promise<WorkspaceRuntime>>();
    private readonly roots = new Map<string, string>();
    private readonly issues = new Map<string, string>();
    private readonly transientFailures = new Map<string, number>();
    private stopped = false;

    constructor(
        private readonly options: {
            dataDir: string;
            journal: ManagedJournal;
            workspaces: ManagedWorkspace[];
            debugLogStore?: TaskDebugLogStore;
            resolveCredential?: (reference: string) => Promise<string | undefined>;
            auditSessions?: ManagedAuditSessions;
        },
    ) {}

    auditStageApi(sessionId: string): ReviewApi | undefined {
        return [...this.runtimes.values()].find((runtime) =>
            runtime.api.hasAuditStageSession(sessionId),
        )?.api;
    }

    async init(projects: ProjectRecord[] = []): Promise<void> {
        await mkdir(this.options.dataDir, { recursive: true, mode: 0o700 });
        for (const config of this.options.workspaces) {
            if (!/^[\w-]+$/.test(config.workspaceId) || this.configs.has(config.workspaceId)) {
                throw new Error('workspaceId 无效或重复');
            }
            this.configs.set(config.workspaceId, config);
            await this.inspectWorkspace(
                config,
                config.enabled !== false,
                projects.find((project) => project.workspaceId === config.workspaceId),
            );
        }
    }

    private async inspectWorkspace(
        config: ManagedWorkspace,
        enabled: boolean,
        project?: ProjectRecord,
    ): Promise<void> {
        try {
            if (project && config.target && config.target !== project.target) {
                throw new WorkspaceTargetError(project.target, config.target);
            }
            if (project && config.vcsType && config.vcsType !== project.vcsType) {
                throw new WorkspaceConfigurationError('工作副本的 VCS 类型与中央绑定不匹配');
            }
            if (!enabled) {
                if (!this.declarations.has(config.workspaceId)) {
                    const vcsType = project?.vcsType ?? config.vcsType;
                    const target = project?.target ?? config.target;
                    if ((vcsType !== 'git' && vcsType !== 'svn') || !target) {
                        throw new WorkspaceConfigurationError(
                            '停用工作副本缺少已验证的 VCS 类型或目标',
                        );
                    }
                    const settings = normalizeNodeExecutionSettings(config.settings);
                    this.declarations.set(config.workspaceId, {
                        workspaceId: config.workspaceId,
                        label: config.label,
                        vcsType,
                        target,
                        executionConfigHash: executionConfigHash(config),
                        auditSelfTest: true,
                        supportsAuditAutoFix: true,
                        stageExecutors: settings.stageExecutors,
                    });
                }
                this.issues.delete(config.workspaceId);
                return;
            }
            const runtime = this.runtimes.get(config.workspaceId);
            const current =
                runtime ??
                (await this.runtimeForConfig(
                    project
                        ? { ...config, vcsType: project.vcsType, target: project.target }
                        : config,
                ));
            if (project && current.registration.target !== project.target) {
                throw new WorkspaceTargetError(project.target, current.registration.target);
            }
            if (runtime) await this.checkTarget(runtime);
            this.transientFailures.delete(config.workspaceId);
            this.issues.delete(config.workspaceId);
        } catch (error) {
            const isConfigError = error instanceof WorkspaceConfigurationError;
            debugLog(
                'managed-workspace',
                `工作副本巡检异常（${config.workspaceId}）`,
                {
                    workspaceId: config.workspaceId,
                    isConfigError,
                    detail: redactWorkspaceError(error),
                },
                this.options.dataDir,
            );
            if (!isConfigError && this.runtimes.has(config.workspaceId)) {
                const count = (this.transientFailures.get(config.workspaceId) ?? 0) + 1;
                this.transientFailures.set(config.workspaceId, count);
                if (count < 2) return;
            }
            const message = isConfigError
                ? error.message
                : '无法初始化或读取工作副本，请在节点上核对目录和 VCS 配置';
            this.issues.set(config.workspaceId, message);
        }
    }

    workspaceIssue(workspaceId: string): string | undefined {
        return this.issues.get(workspaceId);
    }

    workspaceIssues(): { workspaceId: string; message: string }[] {
        return [...this.issues].map(([workspaceId, message]) => ({ workspaceId, message }));
    }

    async refreshWorkspaceIssues(projects: ProjectRecord[]): Promise<void> {
        const bound = new Map(projects.map((project) => [project.workspaceId, project]));
        await Promise.all(
            [...this.configs.values()].map((config) => {
                const project = bound.get(config.workspaceId);
                return this.inspectWorkspace(
                    config,
                    project?.enabled ?? config.enabled !== false,
                    project,
                );
            }),
        );
    }

    private async verifyWorkspaceRoot(
        root: string,
        type: 'git' | 'svn',
        explicitVcsType: boolean,
    ): Promise<void> {
        if (type === 'git') {
            const probe = await runProcess('git', ['rev-parse', '--show-toplevel'], {
                cwd: root,
                timeoutMs: 10000,
                killTreeOnExit: true,
            });
            if (probe.code !== 0 || (await realpath(probe.stdout.trim())) !== root) {
                throw new WorkspaceConfigurationError(
                    explicitVcsType
                        ? 'Git workspace 必须是仓库根目录'
                        : 'workspace 必须是仓库根目录',
                );
            }
            return;
        }
        const wcRoot = await runProcess('svn', ['info', '--show-item', 'wc-root', '.'], {
            cwd: root,
            timeoutMs: 30000,
            killTreeOnExit: true,
        });
        if (wcRoot.code !== 0 || (await realpath(wcRoot.stdout.trim())) !== root) {
            throw new WorkspaceConfigurationError('SVN workspace 必须是工作副本根目录');
        }
    }

    private async initializeWorkspace(config: ManagedWorkspace): Promise<WorkspaceRuntime> {
        if (this.stopped) throw new Error('托管执行器已停止');
        const root = await realpath(config.root);
        const identity = process.platform === 'win32' ? root.toLowerCase() : root;
        if (this.roots.has(identity)) throw new Error('多个 workspace 不能共享同一工作副本');
        this.roots.set(identity, config.workspaceId);
        let api: ReviewApi | undefined;
        try {
            const inspected = inspectVcsDirectory(root);
            if (inspected.ambiguous && !config.vcsType) {
                throw new WorkspaceConfigurationError(
                    '工作副本根目录同时存在 .svn 与 .git，请在节点配置中显式指定 vcsType 为 "svn" 或 "git"',
                );
            }
            const type: 'git' | 'svn' =
                config.vcsType ??
                (() => {
                    if (!inspected.vcsType) {
                        throw new WorkspaceConfigurationError('工作副本目录不在 Git 或 SVN 仓库内');
                    }
                    return inspected.vcsType;
                })();
            await this.verifyWorkspaceRoot(root, type, Boolean(config.vcsType));

            const shadowGitRoot = normalizedShadowGitRoot(config.settings?.shadowGitRoot);
            if (type === 'svn' && shadowGitRoot) {
                const shadowCheck = await validateExternalShadowGitPath(root, shadowGitRoot);
                if (!shadowCheck.ok) throw new WorkspaceConfigurationError(shadowCheck.detail);
            }
            const targetResult = await runProcess(
                type,
                type === 'git'
                    ? ['branch', '--show-current']
                    : ['info', '--show-item', 'relative-url', '.'],
                { cwd: root, timeoutMs: 30000, killTreeOnExit: true },
            );
            const target = targetResult.stdout.trim();
            if (targetResult.code !== 0 || !target || (config.target && config.target !== target)) {
                throw new WorkspaceTargetError(
                    config.target,
                    targetResult.code === 0 ? target : undefined,
                );
            }
            this.options.journal.bindWorkspace(
                config.workspaceId,
                JSON.stringify({ root: identity, type, target }),
            );
            const normalizedExec = normalizeNodeExecutionSettings(config.settings);
            const settings: AppSettings = {
                ...DEFAULT_SETTINGS,
                ...normalizedExec,
                shadowGitRoot,
                repoRoot: root,
                vcsType: type,
                baseBranch: target,
                owner: 'managed-node',
            };
            api = new ReviewApi({
                settings,
                saveSettings: async () => {
                    throw new Error('托管配置仅由节点本地文件管理');
                },
                statePath: path.join(this.options.dataDir, `${config.workspaceId}-runtime.json`),
                ...(this.options.debugLogStore
                    ? { debugLogStore: this.options.debugLogStore }
                    : {}),
                decorateVcs: decorateManagedVcs,
                ...this.options.auditSessions,
                ...(this.options.resolveCredential
                    ? { resolveCredential: this.options.resolveCredential }
                    : {}),
            });
            await api.init();
            if (api.lastConfigErrors.length) throw new Error(api.lastConfigErrors.join('；'));
            if (this.stopped) throw new Error('托管执行器已停止');
            const registration: WorkspaceRegistration = {
                workspaceId: config.workspaceId,
                label: config.label,
                vcsType: type,
                target,
                executionConfigHash: executionConfigHash(config),
                auditSelfTest: true,
                supportsAuditAutoFix: true,
                stageExecutors: settings.stageExecutors,
                ...(settings.runner !== 'manual' &&
                (settings.runner !== 'external' || settings.externalCommand.trim())
                    ? { supportsScheduledAudit: true }
                    : {}),
            };
            const runtime: WorkspaceRuntime = {
                root,
                api,
                registration,
                delivery: new ManagedDelivery({ root, type, target }),
            };
            this.runtimes.set(config.workspaceId, runtime);
            this.declarations.set(config.workspaceId, registration);
            return runtime;
        } catch (error) {
            api?.closeAudit();
            this.roots.delete(identity);
            throw error;
        }
    }

    registrations(): WorkspaceRegistration[] {
        return [...this.declarations.values()].map((registration) => ({ ...registration }));
    }

    async runtime(project: ProjectRecord): Promise<WorkspaceRuntime> {
        const registration = this.declarations.get(project.workspaceId);
        if (
            !registration ||
            registration.vcsType !== project.vcsType ||
            registration.target !== project.target
        ) {
            throw new Error('项目与节点工作副本不匹配');
        }
        if (
            project.executionConfigHash &&
            project.executionConfigHash !== registration.executionConfigHash
        ) {
            throw new Error('本机执行配置与项目快照不一致');
        }
        if (this.stopped) throw new Error('托管执行器已停止');
        const runtime = this.runtimes.get(project.workspaceId);
        if (runtime) return runtime;
        const config = this.configs.get(project.workspaceId);
        if (!config) throw new Error('工作副本配置不存在');
        return this.runtimeForConfig({
            ...config,
            vcsType: project.vcsType,
            target: project.target,
        });
    }

    private runtimeForConfig(config: ManagedWorkspace): Promise<WorkspaceRuntime> {
        let pending = this.initializing.get(config.workspaceId);
        if (!pending) {
            pending = this.initializeWorkspace(config).finally(() =>
                this.initializing.delete(config.workspaceId),
            );
            this.initializing.set(config.workspaceId, pending);
        }
        return pending;
    }

    async checkTarget(runtime: WorkspaceRuntime): Promise<void> {
        if (runtime.registration.vcsType === 'git') {
            const fastBranch = await readGitBranchFast(runtime.root);
            if (fastBranch === runtime.registration.target) {
                return;
            }
        }
        const result = await runProcess(
            runtime.registration.vcsType,
            runtime.registration.vcsType === 'git'
                ? ['branch', '--show-current']
                : ['info', '--show-item', 'relative-url', '.'],
            { cwd: runtime.root, timeoutMs: 30000, killTreeOnExit: true },
        );
        if (result.timedOut) {
            throw new Error('读取工作副本目标分支超时');
        }
        if (
            result.code !== 0 ||
            result.processTreeStopped === false ||
            result.stdout.trim() !== runtime.registration.target
        ) {
            throw new WorkspaceTargetError(
                runtime.registration.target,
                result.code === 0 ? result.stdout.trim() : undefined,
            );
        }
    }

    async stop(): Promise<void> {
        this.stopped = true;
        if (this.initializing.size > 0) {
            await Promise.allSettled([...this.initializing.values()]);
        }
        for (const runtime of this.runtimes.values()) {
            runtime.api.closeAudit();
        }
        this.runtimes.clear();
        this.roots.clear();
    }
}
