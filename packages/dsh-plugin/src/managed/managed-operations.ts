import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type {
    ApprovalStage,
    ApprovalStageEntry,
    AuditLeaseSummary,
    AuditSummary,
    CandidateSummary,
    IssueFindingView,
    JsonRecord,
    ManagedCommand,
    ManagedQuery,
    ManagedQueryResult,
    ManagedResult,
    Operation,
    ProjectRecord,
    ProjectSnapshot,
    WorkspaceRegistration,
} from '@dsh-review/protocol';
import type { ProgressEmitter } from './managed-node.js';
import { ReviewApi } from '../host/api.js';
import { withSharedView } from '../host/api-context.js';
import type { ManagedAuditSessions } from './managed-config.js';
import { AuditArchive } from '../host/audit-archive.js';
import { ManagedDelivery, decorateManagedVcs } from './managed-delivery.js';
import { ManagedJournal } from './managed-journal.js';
import { managedSource } from './managed-source.js';
import { DEFAULT_SETTINGS, inspectVcsDirectory } from '../host/settings.js';
import { validateExternalShadowGitPath } from '../host/svn-shadow-git.js';
import {
    scheduledReviewDataClean,
    scheduledReviewDataStatus,
} from '../host/scheduled-audit-vcs.js';
import { readSvnAuditUrl } from '../host/audit-stage-artifacts.js';
import { sameRepoRoot } from '../host/recovery-store.js';
import { runProcess } from '../host/shell.js';
import type { AppSettings } from '../host/types.js';

export interface ManagedWorkspace {
    workspaceId: string;
    label: string;
    root: string;
    enabled?: boolean;
    vcsType?: 'git' | 'svn';
    target?: string;
    settings?: Partial<
        Pick<
            AppSettings,
            | 'runner'
            | 'dshCommand'
            | 'externalCommand'
            | 'gateTimeoutMs'
            | 'syncBeforeApprove'
            | 'autoFixOnFailure'
            | 'stageExecutors'
            | 'stageFallbackPolicy'
            | 'shadowGitRoot'
        >
    >;
}

const routes: Record<Exclude<Operation, 'audit-self-test'>, string> = {
    approve: '/approve',
    comments: '/comments',
    'comments-batch': '/comments/batch',
    'comment-status': '/comment-status',
    takeover: '/takeover',
    'finding-decision': '/finding/decision',
    'reviewers-init': '/reviewers/init',
    rebase: '/rebase',
    'ai-fix': '/ai-fix',
    audit: '/audit',
    'audit-finalize': '/audit/finalize',
    'audit-release': '/audit/release',
    'candidate-finalize': '/candidate/finalize',
    'recovery-clear': '/recovery/clear',
    sync: '/sync',
};

interface WorkspaceRuntime {
    registration: WorkspaceRegistration;
    root: string;
    api: ReviewApi;
    delivery: ManagedDelivery;
}

const object = (value: unknown): JsonRecord =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
const unknownResult = (detail: string): ManagedResult => ({
    outcome: { status: 'RECOVERY_REQUIRED', reason: 'COMMIT_OUTCOME_UNKNOWN', detail },
    delivery: { state: 'unknown' },
});

function normalizedShadowGitRoot(value?: string): string {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed.length > 0 ? path.resolve(trimmed) : '';
}

function executionConfigHash(config: ManagedWorkspace): string {
    const settings = { ...DEFAULT_SETTINGS, ...config.settings };
    const shadowGitRoot = normalizedShadowGitRoot(settings.shadowGitRoot);
    return createHash('sha256')
        .update(
            JSON.stringify({
                runner: settings.runner,
                dshCommand: settings.dshCommand,
                externalCommand: settings.externalCommand,
                gateTimeoutMs: settings.gateTimeoutMs,
                syncBeforeApprove: settings.syncBeforeApprove,
                autoFixOnFailure: settings.autoFixOnFailure,
                stageExecutors: settings.stageExecutors,
                ...(settings.stageFallbackPolicy && settings.stageFallbackPolicy !== 'on_failure'
                    ? { stageFallbackPolicy: settings.stageFallbackPolicy }
                    : {}),
                ...(shadowGitRoot ? { shadowGitRoot } : {}),
            }),
        )
        .digest('hex');
}

class WorkspaceConfigurationError extends Error {}

class WorkspaceTargetError extends WorkspaceConfigurationError {
    constructor(expected?: string, actual?: string) {
        const display = (value: string) =>
            value
                .replace(/[\r\n\t]/g, ' ')
                .replace(/[^\s/]+:\/\/[^\s]+/g, '[已隐藏]')
                .slice(0, 180);
        super(
            '工作副本的目标分支不匹配。期望 ' +
                (expected ? display(expected) : '明确目标') +
                '，实际 ' +
                (actual === undefined ? '读取失败' : actual ? display(actual) : '无明确目标'),
        );
    }
}

export interface RecoveryExecutionOptions {
    discardUnpublishedAudit?: boolean;
}

/** 常规 Git 仓库零子进程快路径读取当前分支；worktree/detached/异常时返回 null 交由 git 命令回退确认。 */
export async function readGitBranchFast(root: string): Promise<string | null> {
    try {
        const gitPath = path.join(root, '.git');
        const info = await lstat(gitPath);
        if (!info.isDirectory()) return null;
        const head = (await readFile(path.join(gitPath, 'HEAD'), 'utf8')).trim();
        const match = /^ref:\s+refs\/heads\/(.+)$/.exec(head);
        return match?.[1]?.trim() || null;
    } catch {
        return null;
    }
}

function isOwnedAuditTempPath(rawPath: string, auditId: string): boolean {
    const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized) return false;
    const auditDir = `.ai-review/audits/${auditId}`;
    return (
        normalized === auditDir ||
        normalized.startsWith(`${auditDir}/`) ||
        normalized === '.ai-review/.tmp' ||
        normalized.startsWith('.ai-review/.tmp/')
    );
}

function isBusinessCleanIgnoringReviewTmp(workspace: {
    clean: boolean;
    dirtyPaths: string[];
}): boolean {
    return (
        workspace.clean ||
        (workspace.dirtyPaths.length > 0 &&
            workspace.dirtyPaths.every((p) => p === '.ai-review/.tmp'))
    );
}

async function safeRemoveOwnedAuditDir(root: string, relativePath: string): Promise<void> {
    const realRoot = await realpath(root);
    const targetAbs = path.resolve(realRoot, relativePath);
    const info = await lstat(targetAbs).catch(() => null);
    if (!info) return;
    if (info.isSymbolicLink()) {
        throw new Error(`拒绝清理符号链接路径：${relativePath}`);
    }
    const realTarget = await realpath(targetAbs);
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const rel = path.relative(norm(realRoot), norm(realTarget));
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`清理目标越界：${relativePath}`);
    }
    await rm(realTarget, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

export class ManagedOperations {
    private readonly runtimes = new Map<string, WorkspaceRuntime>();
    private readonly configs = new Map<string, ManagedWorkspace>();
    private readonly declarations = new Map<string, WorkspaceRegistration>();
    private readonly initializing = new Map<string, Promise<WorkspaceRuntime>>();
    private readonly roots = new Map<string, string>();
    private stopped = false;
    private readonly issues = new Map<string, string>();
    private readonly transientFailures = new Map<string, number>();

    constructor(
        private readonly options: {
            dataDir: string;
            journal: ManagedJournal;
            workspaces: ManagedWorkspace[];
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
            if (!/^[\w-]+$/.test(config.workspaceId) || this.configs.has(config.workspaceId))
                throw new Error('workspaceId 无效或重复');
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
            if (project && config.target && config.target !== project.target)
                throw new WorkspaceTargetError(project.target, config.target);
            if (project && config.vcsType && config.vcsType !== project.vcsType)
                throw new WorkspaceConfigurationError('工作副本的 VCS 类型与中央绑定不匹配');
            if (!enabled) {
                if (!this.declarations.has(config.workspaceId)) {
                    const vcsType = project?.vcsType ?? config.vcsType,
                        target = project?.target ?? config.target;
                    if ((vcsType !== 'git' && vcsType !== 'svn') || !target)
                        throw new WorkspaceConfigurationError(
                            '停用工作副本缺少已验证的 VCS 类型或目标',
                        );
                    const settings = { ...DEFAULT_SETTINGS, ...config.settings };
                    this.declarations.set(config.workspaceId, {
                        workspaceId: config.workspaceId,
                        label: config.label,
                        vcsType,
                        target,
                        executionConfigHash: executionConfigHash(config),
                        auditSelfTest: true,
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
            let type: 'git' | 'svn';
            if (config.vcsType) {
                type = config.vcsType;
                if (type === 'git') {
                    const probe = await runProcess('git', ['rev-parse', '--show-toplevel'], {
                        cwd: root,
                        timeoutMs: 10000,
                        killTreeOnExit: true,
                    });
                    if (probe.code !== 0 || (await realpath(probe.stdout.trim())) !== root) {
                        throw new WorkspaceConfigurationError('Git workspace 必须是仓库根目录');
                    }
                } else {
                    const wcRoot = await runProcess(
                        'svn',
                        ['info', '--show-item', 'wc-root', '.'],
                        { cwd: root, timeoutMs: 30000, killTreeOnExit: true },
                    );
                    if (wcRoot.code !== 0 || (await realpath(wcRoot.stdout.trim())) !== root) {
                        throw new WorkspaceConfigurationError('SVN workspace 必须是工作副本根目录');
                    }
                }
            } else {
                if (!inspected.vcsType) {
                    throw new WorkspaceConfigurationError('工作副本目录不在 Git 或 SVN 仓库内');
                }
                type = inspected.vcsType;
                if (type === 'git') {
                    const probe = await runProcess('git', ['rev-parse', '--show-toplevel'], {
                        cwd: root,
                        timeoutMs: 10000,
                        killTreeOnExit: true,
                    });
                    if (probe.code !== 0 || (await realpath(probe.stdout.trim())) !== root)
                        throw new WorkspaceConfigurationError('workspace 必须是仓库根目录');
                } else {
                    const wcRoot = await runProcess(
                        'svn',
                        ['info', '--show-item', 'wc-root', '.'],
                        { cwd: root, timeoutMs: 30000, killTreeOnExit: true },
                    );
                    if (wcRoot.code !== 0 || (await realpath(wcRoot.stdout.trim())) !== root)
                        throw new WorkspaceConfigurationError('SVN workspace 必须是工作副本根目录');
                }
            }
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
            const settings: AppSettings = {
                ...DEFAULT_SETTINGS,
                ...config.settings,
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
                stageExecutors: settings.stageExecutors,
                ...(settings.runner !== 'manual' &&
                (settings.runner !== 'external' || settings.externalCommand.trim())
                    ? { supportsScheduledAudit: true }
                    : {}),
            };
            const runtime = {
                root,
                api,
                registration,
                delivery: new ManagedDelivery({ root, type, target }),
            };
            this.runtimes.set(config.workspaceId, runtime);
            this.declarations.set(config.workspaceId, registration);
            return runtime;
        } catch (error) {
            this.roots.delete(identity);
            throw error;
        }
    }

    registrations(): WorkspaceRegistration[] {
        return [...this.declarations.values()].map((registration) => ({ ...registration }));
    }

    private async runtime(project: ProjectRecord): Promise<WorkspaceRuntime> {
        const registration = this.declarations.get(project.workspaceId);
        if (
            !registration ||
            registration.vcsType !== project.vcsType ||
            registration.target !== project.target
        )
            throw new Error('项目与节点工作副本不匹配');
        if (
            project.executionConfigHash &&
            project.executionConfigHash !== registration.executionConfigHash
        )
            throw new Error('本机执行配置与项目快照不一致');
        if (this.stopped) throw new Error('托管执行器已停止');
        const runtime = this.runtimes.get(project.workspaceId);
        if (runtime) return runtime;
        const config = this.configs.get(project.workspaceId)!;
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

    private async checkTarget(runtime: WorkspaceRuntime): Promise<void> {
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

    async execute(
        command: ManagedCommand,
        signal: AbortSignal,
        emit: ProgressEmitter,
        project: ProjectRecord,
        reportStopping?: (line: string) => Promise<void>,
        nodeShutdown?: AbortSignal,
    ): Promise<ManagedResult> {
        const runtime = await this.runtime(project);
        try {
            await this.checkTarget(runtime);
        } catch (error) {
            if (!(error instanceof WorkspaceTargetError)) throw error;
            return {
                outcome: {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message: error.message,
                    ...(command.operation === 'audit-self-test' ? { step: 'workspace' } : {}),
                },
                delivery: { state: 'not_required' },
            };
        }
        if (
            command.projectId !== project.projectId ||
            command.bindingGeneration !== project.bindingGeneration ||
            command.projectConfigRevision !== project.projectConfigRevision
        ) {
            throw new Error('执行配置已过期');
        }
        if (command.operation === 'audit-self-test') {
            const outcome = await runtime.api.runAuditSelfTest(signal, (step, message) => {
                this.options.journal.checkpoint(command.commandId, { phase: 'test', step });
                emit(message);
            });
            const result: ManagedResult = {
                outcome: outcome as unknown as ManagedResult['outcome'],
                delivery: { state: 'not_required' },
            };
            this.options.journal.checkpoint(command.commandId, { phase: 'finished', result });
            return result;
        }
        if (command.operation === 'recovery-clear') {
            this.options.journal.checkpoint(command.commandId, {
                phase: 'invoking',
                workspaceId: project.workspaceId,
            });
            const response = await runtime.api.invoke({
                method: 'POST',
                path: '/recovery/clear',
                body: { ...command.payload },
                actor: { ...command.actor, commandId: command.commandId },
            });
            const data = object(response.body);
            let outcome: ManagedResult['outcome'];
            if (response.status >= 400) {
                const error = object(data.error),
                    details = object(error.details);
                outcome = {
                    status: 'ABORTED',
                    reason: details.reason ?? error.code ?? 'RECOVERY_STILL_BLOCKED',
                    cleared: false,
                    message: error.message ?? '无法解除恢复阻塞，请先清理工作区',
                    httpStatus: response.status,
                };
            } else if (data.cleared === true) {
                outcome = {
                    ...data,
                    status: 'SUCCEEDED',
                    cleared: true,
                    message: '已核验工作区并解除恢复阻塞',
                };
            } else {
                // 本地未记录持久化 recoveryStore 阻塞时，仍须核验工作区、.ai-review/、Git 活动状态与审查租约后才允许解除中央恢复态。
                const verified = await runtime.api.withWriteLock(runtime.root, async () => {
                    const current = await runtime.api.runtimeFor(new URL('http://managed/'));
                    const clean = await current.vcs.ensureCleanWorkspace();
                    if (!clean.clean)
                        return {
                            ok: false,
                            message: `无法解除恢复阻塞：业务工作区仍不干净（${clean.dirtyPaths.join(', ') || clean.message}）`,
                        };
                    const aiDirty = await current.vcs
                        .hasUncommittedAiReviewChanges?.()
                        .catch(() => null);
                    if (aiDirty === true || aiDirty === null) {
                        return {
                            ok: false,
                            message:
                                aiDirty === null
                                    ? '无法解除恢复阻塞：无法读取 .ai-review/ 的 VCS 状态'
                                    : '无法解除恢复阻塞：.ai-review/ 仍存在未提交改动',
                        };
                    }
                    if (
                        current.vcs.type === 'git' &&
                        (await current.vcs.hasActiveGitOperation?.())
                    ) {
                        return {
                            ok: false,
                            message: '无法解除恢复阻塞：Git 仍处于未完成的合并/变基状态',
                        };
                    }
                    if (runtime.api.auditLifecycle.blockingLeaseFor(runtime.root)) {
                        return {
                            ok: false,
                            message:
                                '无法解除恢复阻塞：存在未释放的审查租约，请先在任务页对原审查任务执行恢复核验（recover）',
                        };
                    }
                    return { ok: true, message: '已核验工作区与 VCS 状态干净，恢复阻塞已解除' };
                });
                outcome = verified.ok
                    ? { status: 'SUCCEEDED', cleared: true, message: verified.message }
                    : {
                          status: 'ABORTED',
                          reason: 'RECOVERY_STILL_BLOCKED',
                          cleared: false,
                          message: verified.message,
                      };
            }
            const result: ManagedResult = { outcome, delivery: { state: 'not_required' } };
            if (outcome.status === 'SUCCEEDED' && outcome.cleared === true) {
                this.options.journal.settleProjectRecoveryCleared(
                    command.projectId,
                    command.commandId,
                );
            }
            this.options.journal.checkpoint(command.commandId, { phase: 'finished', result });
            return result;
        }
        if (command.payload.autoFix === true) {
            return {
                outcome: {
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    message:
                        'comments/comments-batch 不支持 autoFix，请先提交评论，再单独发起 ai-fix',
                },
                delivery: { state: 'not_required' },
            };
        }
        if (command.scheduledAudit && !runtime.registration.supportsScheduledAudit) {
            return {
                outcome: {
                    status: 'ABORTED',
                    reason: 'RUNNER_UNAVAILABLE',
                    message: '此工作副本未配置进程型审查 Runner',
                },
                delivery: { state: 'not_required' },
            };
        }
        this.options.journal.checkpoint(command.commandId, {
            phase: 'invoking',
            workspaceId: project.workspaceId,
        });
        const inSession =
            command.operation === 'audit' &&
            !command.scheduledAudit &&
            Boolean(this.options.auditSessions?.createAuditSession);
        let session: { auditId: string; sessionId: string } | undefined;
        const response = await runtime.api.invoke({
            method: 'POST',
            path: inSession ? '/audit/session' : routes[command.operation],
            body: {
                ...command.payload,
                ...command.guard,
                ...(command.operation === 'takeover'
                    ? {
                          owner:
                              typeof command.payload.owner === 'string' &&
                              command.payload.owner.trim()
                                  ? command.payload.owner.trim()
                                  : command.actor.reviewIdentity,
                      }
                    : {}),
            },
            actor: {
                ...command.actor,
                commandId: command.commandId,
                ...(inSession
                    ? {
                          managedAuditSession: {
                              signal,
                              ...(reportStopping ? { reportStopping } : {}),
                              ...(nodeShutdown ? { nodeShutdown } : {}),
                              onCreated: (auditId: string, sessionId: string) => {
                                  session = { auditId, sessionId };
                                  this.options.journal.checkpoint(command.commandId, {
                                      phase: 'session',
                                      workspaceId: project.workspaceId,
                                      ...session,
                                  });
                                  emit(`已在 DSH 项目中创建审查会话：${sessionId}`);
                              },
                          },
                      }
                    : {}),
                ...(command.scheduledAudit
                    ? {
                          scheduledAudit: {
                              ...command.scheduledAudit,
                              target: runtime.registration.target,
                              signal,
                          },
                      }
                    : {}),
            },
        });
        const data = object(response.body);
        let outcome: ManagedResult['outcome'];
        if (response.status >= 400) {
            const error = object(data.error),
                details = object(error.details);
            outcome =
                details.status === 'RECOVERY_REQUIRED'
                    ? { ...details, status: 'RECOVERY_REQUIRED', message: error.message }
                    : {
                          status: response.status < 500 ? 'ABORTED' : 'RECOVERY_REQUIRED',
                          reason: details.reason ?? error.code ?? 'EXECUTION_EXCEPTION',
                          message: error.message,
                          httpStatus: response.status,
                      };
        } else if (typeof data.jobId === 'string') {
            this.options.journal.checkpoint(command.commandId, {
                ...this.options.journal.recoveryData(command.commandId),
                phase: 'job',
                workspaceId: project.workspaceId,
                jobId: data.jobId,
                ...session,
            });
            let offset = 0;
            let lastStageKey = '';
            let lastStages: ApprovalStageEntry[] | undefined;
            const cancel = () => runtime.api.jobManager.abort(String(data.jobId));
            if (!inSession) {
                signal.addEventListener('abort', cancel, { once: true });
                if (signal.aborted) cancel();
            }
            try {
                for (;;) {
                    const job = runtime.api.jobManager.get(data.jobId);
                    if (!job) throw new Error('执行 Job 记录丢失，需要核验现场');
                    const start = job.logStartOffset ?? 0;
                    const newLines = job.log.slice(Math.max(0, offset - start));
                    const stageMeta =
                        job.stage || job.stages?.length
                            ? {
                                  ...(job.stage ? { stage: job.stage as ApprovalStage } : {}),
                                  ...(job.stages?.length
                                      ? {
                                            stages: structuredClone(
                                                job.stages,
                                            ) as ApprovalStageEntry[],
                                        }
                                      : {}),
                              }
                            : undefined;
                    if (stageMeta?.stages) lastStages = stageMeta.stages;
                    const stageKey = stageMeta ? JSON.stringify(stageMeta) : '';
                    const stageChanged = Boolean(stageMeta && stageKey !== lastStageKey);
                    if (newLines.length > 0) {
                        for (let i = 0; i < newLines.length; i += 1) {
                            emit(
                                newLines[i]!,
                                i === newLines.length - 1 && stageChanged ? stageMeta : undefined,
                            );
                        }
                        if (stageChanged) lastStageKey = stageKey;
                    } else if (stageChanged) {
                        emit('', stageMeta);
                        lastStageKey = stageKey;
                    }
                    offset = start + job.log.length;
                    if (
                        job.status === 'running' &&
                        nodeShutdown?.aborted &&
                        session &&
                        runtime.api.isAuditStopping(session.auditId)
                    )
                        nodeShutdown.throwIfAborted();
                    if (job.status !== 'running') {
                        outcome =
                            job.status === 'succeeded' &&
                            typeof object(job.result).status === 'string'
                                ? (object(job.result) as ManagedResult['outcome'])
                                : unknownResult(job.error ?? '任务没有可证明的结果').outcome;
                        break;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 100));
                }
            } finally {
                signal.removeEventListener('abort', cancel);
            }
            if (lastStages && command.operation === 'approve') {
                this.options.journal.checkpoint(command.commandId, {
                    ...this.options.journal.recoveryData(command.commandId),
                    stages: lastStages,
                });
            }
        } else {
            const commitRevision = data.commitRevision ?? object(data.commit).commitRevision;
            outcome = {
                ...data,
                status: typeof commitRevision === 'string' ? 'COMMITTED' : 'SUCCEEDED',
                ...(typeof commitRevision === 'string' ? { commitRevision } : {}),
            };
        }
        if (session) outcome = { ...outcome, ...session };
        // 任何操作进入 RECOVERY_REQUIRED 时（无论是否 audit），结果未经证实，严禁自动推送远端交付
        const unverifiedRecovery = outcome.status === 'RECOVERY_REQUIRED';
        const stageLease =
            inSession && unverifiedRecovery && session && outcome.stageFailure
                ? runtime.api.leaseLookup(session.auditId)
                : undefined;
        let commit = typeof outcome.commitRevision === 'string' ? outcome.commitRevision : null;
        if (!commit && (!stageLease || stageLease.stageSeal || stageLease.commitOutcomeUnknown)) {
            commit = await runtime.delivery.findCommandCommit(command.commandId);
        }
        const result: ManagedResult = {
            outcome,
            delivery: unverifiedRecovery
                ? { state: 'unknown', ...(commit ? { commitRevision: commit } : {}) }
                : commit
                  ? { state: 'pending', commitRevision: commit }
                  : { state: 'not_required' },
        };
        this.options.journal.checkpoint(command.commandId, {
            phase: 'business_finished',
            result,
            ...session,
        });
        if (commit && !unverifiedRecovery) {
            const savedStages = Array.isArray(
                this.options.journal.recoveryData(command.commandId)?.stages,
            )
                ? (structuredClone(
                      this.options.journal.recoveryData(command.commandId)!.stages,
                  ) as ApprovalStageEntry[])
                : undefined;
            if (savedStages) {
                const deliverStart = new Date().toISOString();
                const withRunning: ApprovalStageEntry[] = [
                    ...savedStages.filter((s) => s.stage !== 'deliver'),
                    { stage: 'deliver', status: 'running', startedAt: deliverStart },
                ];
                emit('正在交付远端…', { stage: 'deliver', stages: withRunning });
                result.delivery = await runtime.api.withWriteLock(runtime.root, () =>
                    runtime.delivery.deliver(commit!),
                );
                const deliveredOk =
                    result.delivery.state === 'delivered' ||
                    result.delivery.state === 'not_required';
                const withDone: ApprovalStageEntry[] = [
                    ...savedStages.filter((s) => s.stage !== 'deliver'),
                    {
                        stage: 'deliver',
                        status: deliveredOk ? 'completed' : 'failed',
                        startedAt: deliverStart,
                        finishedAt: new Date().toISOString(),
                        ...(result.delivery.reason ? { detail: result.delivery.reason } : {}),
                    },
                ];
                emit(
                    deliveredOk
                        ? '远端交付完成'
                        : `远端交付未完成：${result.delivery.reason ?? result.delivery.state}`,
                    { stage: 'deliver', stages: withDone },
                );
            } else {
                result.delivery = await runtime.api.withWriteLock(runtime.root, () =>
                    runtime.delivery.deliver(commit!),
                );
            }
        }
        if (
            command.operation === 'audit-finalize' &&
            (result.outcome.status === 'COMMITTED' ||
                (result.outcome.status === 'VALIDATION_FAILED' &&
                    Boolean(result.outcome.commitRevision))) &&
            (result.delivery.state === 'delivered' || result.delivery.state === 'not_required')
        ) {
            this.options.journal.settleProjectAuditFinalized(project.projectId, command.commandId);
        }
        this.options.journal.checkpoint(command.commandId, {
            phase: 'finished',
            result,
            ...session,
        });
        return result;
    }

    async recover(
        command: ManagedCommand,
        previous: ManagedResult | undefined,
        project: ProjectRecord,
        options?: RecoveryExecutionOptions,
    ): Promise<ManagedResult> {
        if (command.operation === 'audit-self-test') {
            const checkpoint = this.options.journal.recoveryData(command.commandId);
            return (
                (checkpoint?.result as ManagedResult | undefined) ?? {
                    outcome: {
                        status: 'ABORTED',
                        reason: 'NODE_RESTARTED',
                        step: checkpoint?.step ?? 'coordinator',
                        message: '自检执行中断，请重新发起自检',
                    },
                    delivery: { state: 'not_required' },
                }
            );
        }
        if (command.operation === 'recovery-clear') {
            const checkpoint = this.options.journal.recoveryData(command.commandId);
            return (
                (checkpoint?.result as ManagedResult | undefined) ?? {
                    outcome: {
                        status: 'ABORTED',
                        reason: 'NODE_RESTARTED',
                        cleared: false,
                        message: '恢复核验指令执行中断，未产生业务提交；请重新发起核验',
                    },
                    delivery: { state: 'not_required' },
                }
            );
        }
        const runtime = await this.runtime(project);
        return runtime.api.withWriteLock(runtime.root, async () => {
            let checkpoint = this.options.journal.recoveryData(command.commandId);
            if (
                !previous &&
                !checkpoint &&
                this.options.journal.get(command.commandId)?.phase === 'accepted'
            ) {
                checkpoint = { phase: 'not_started', workspaceId: project.workspaceId };
                this.options.journal.checkpoint(command.commandId, checkpoint);
            }
            await this.checkTarget(runtime);
            const saved = object(checkpoint?.result) as unknown as ManagedResult;
            const result = saved?.outcome
                ? structuredClone(saved)
                : previous?.outcome.status !== 'RECOVERY_REQUIRED'
                  ? structuredClone(previous)
                  : undefined;
            const commit =
                result?.delivery.commitRevision ??
                (await runtime.delivery.findCommandCommit(command.commandId));
            const blocking = runtime.api.auditLifecycle.blockingLeaseFor(runtime.root);
            const originalLease = blocking?.commandId === command.commandId ? blocking : undefined;
            const sessionId =
                result?.outcome.sessionId ??
                checkpoint?.sessionId ??
                previous?.outcome.sessionId ??
                originalLease?.sessionId;
            const auditId =
                result?.outcome.auditId ??
                checkpoint?.auditId ??
                previous?.outcome.auditId ??
                originalLease?.auditId;
            const session =
                typeof sessionId === 'string' && typeof auditId === 'string'
                    ? { auditId, sessionId }
                    : undefined;
            const lease =
                typeof auditId === 'string' ? runtime.api.leaseLookup(auditId) : undefined;
            const phasedRunner =
                command.operation === 'audit' &&
                lease &&
                !lease.sessionId &&
                lease.commandId === command.commandId &&
                sameRepoRoot(lease.root, runtime.root) &&
                lease.trigger === (command.scheduledAudit ? 'scheduled' : 'manual')
                    ? lease
                    : undefined;
            if (!commit) {
                if (checkpoint?.phase === 'finished' && result?.delivery.state === 'not_required')
                    return result;
                let diagnostic =
                    '没有足够证据证明原执行结果；请保留现场并人工核验，不会重跑业务操作';
                if (phasedRunner) {
                    const releaseStarted = checkpoint?.phase === 'runner_releasing';
                    const current = await runtime.api.runtimeFor(new URL('http://managed/'));
                    const baseOk =
                        !phasedRunner.commitOutcomeUnknown &&
                        (phasedRunner.state === 'releasable' ||
                            (phasedRunner.state === 'released' && releaseStarted)) &&
                        (await current.vcs.getCurrentBase()) === phasedRunner.baseRevision &&
                        (current.vcsType !== 'svn' ||
                            Boolean(
                                phasedRunner.svnUrl &&
                                    (await readSvnAuditUrl(current.root)) === phasedRunner.svnUrl &&
                                    (
                                        await (
                                            await managedSource(current.root, current.vcsType)
                                        ).source.snapshotId()
                                    )?.endsWith(`@${phasedRunner.baseRevision}`),
                            ));
                    if (baseOk) {
                        let workspace = await current.vcs.ensureCleanWorkspace();
                        const businessClean = isBusinessCleanIgnoringReviewTmp(workspace);
                        let reviewData = businessClean
                            ? await scheduledReviewDataStatus(current)
                            : undefined;
                        const onlyOwnedResidue =
                            businessClean &&
                            reviewData !== undefined &&
                            (!workspace.clean || !reviewData.clean) &&
                            reviewData.allPaths.every((p) =>
                                isOwnedAuditTempPath(p, phasedRunner.auditId),
                            );
                        if (onlyOwnedResidue) {
                            if (options?.discardUnpublishedAudit === true) {
                                await safeRemoveOwnedAuditDir(
                                    current.root,
                                    `.ai-review/audits/${phasedRunner.auditId}`,
                                );
                                await safeRemoveOwnedAuditDir(current.root, '.ai-review/.tmp');
                                workspace = await current.vcs.ensureCleanWorkspace();
                                reviewData = await scheduledReviewDataStatus(current);
                            } else {
                                diagnostic = `工作副本仅残留本轮未交付审查目录（.ai-review/audits/${phasedRunner.auditId}/），未触及业务代码。如需保留请先人工备份，或勾选「同时清理本轮未交付审查目录」后重新核验恢复。`;
                            }
                        }
                        if (workspace.clean && reviewData?.clean) {
                            this.options.journal.checkpoint(command.commandId, {
                                phase: 'runner_releasing',
                                auditId: phasedRunner.auditId,
                            });
                            if (phasedRunner.state !== 'released')
                                await runtime.api.leaseTransition(phasedRunner.auditId, 'released');
                            const recovered: ManagedResult = {
                                outcome: {
                                    status: 'ABORTED',
                                    reason: 'CANCELLED',
                                    auditId: phasedRunner.auditId,
                                    baseRevision: phasedRunner.baseRevision,
                                    message:
                                        options?.discardUnpublishedAudit === true
                                            ? '已清理本轮未交付审查目录、核验工作副本安全并释放租约'
                                            : '已核验原 Runner 的工作副本安全并释放租约',
                                },
                                delivery: { state: 'not_required' },
                            };
                            this.options.journal.checkpoint(command.commandId, {
                                phase: 'finished',
                                result: recovered,
                            });
                            return recovered;
                        }
                    }
                    return {
                        outcome: {
                            ...unknownResult(diagnostic).outcome,
                            auditId: phasedRunner.auditId,
                        },
                        delivery: { state: 'unknown' },
                    };
                }
                if (session && !command.scheduledAudit && command.operation === 'audit') {
                    const lease = runtime.api.leaseLookup(session.auditId);
                    const releaseStarted = checkpoint?.phase === 'session_releasing';
                    if (
                        lease &&
                        sameRepoRoot(lease.root, runtime.root) &&
                        lease.trigger === 'manual' &&
                        lease.sessionId === session.sessionId &&
                        !lease.commitOutcomeUnknown &&
                        (lease.state !== 'released' || releaseStarted)
                    ) {
                        const current = await runtime.api.runtimeFor(new URL('http://managed/'));
                        const revision = await current.vcs.getCurrentBase();
                        const shared =
                            current.vcsType === 'svn'
                                ? await (
                                      await managedSource(current.root, current.vcsType)
                                  ).source.snapshotId()
                                : null;
                        if (
                            revision !== lease.baseRevision ||
                            (current.vcsType === 'svn' && !shared?.endsWith(`@${revision}`))
                        ) {
                            diagnostic = '工作副本的版本与原审查基线不一致，请核验变更后重试恢复。';
                        } else {
                            let workspace = await current.vcs.ensureCleanWorkspace();
                            const businessClean = isBusinessCleanIgnoringReviewTmp(workspace);
                            let reviewData = businessClean
                                ? await scheduledReviewDataStatus(current)
                                : undefined;
                            const onlyOwnedResidue =
                                businessClean &&
                                reviewData !== undefined &&
                                (!workspace.clean || !reviewData.clean) &&
                                reviewData.allPaths.every((p) =>
                                    isOwnedAuditTempPath(p, lease.auditId),
                                );
                            if (onlyOwnedResidue) {
                                if (options?.discardUnpublishedAudit === true) {
                                    await safeRemoveOwnedAuditDir(
                                        current.root,
                                        `.ai-review/audits/${lease.auditId}`,
                                    );
                                    await safeRemoveOwnedAuditDir(current.root, '.ai-review/.tmp');
                                    workspace = await current.vcs.ensureCleanWorkspace();
                                    reviewData = await scheduledReviewDataStatus(current);
                                } else {
                                    diagnostic = `工作副本仅残留本轮未交付审查目录（.ai-review/audits/${lease.auditId}/），未触及业务代码。如需保留请先人工备份，或勾选「同时清理本轮未交付审查目录」后重新核验恢复。`;
                                    return {
                                        outcome: {
                                            ...unknownResult(diagnostic).outcome,
                                            ...session,
                                        },
                                        delivery: { state: 'unknown' },
                                    };
                                }
                            }
                            if (!workspace.clean || !reviewData?.clean) {
                                const paths = (reviewData?.paths ?? workspace.dirtyPaths).slice(
                                    0,
                                    5,
                                );
                                diagnostic =
                                    !workspace.clean && !paths.length
                                        ? workspace.message
                                        : `工作副本仍有待处理的改动${paths.length ? `（${paths.join('、')}）` : ''}。请在执行节点保留并处理这些改动，再重试核验。`;
                                return {
                                    outcome: { ...unknownResult(diagnostic).outcome, ...session },
                                    delivery: { state: 'unknown' },
                                };
                            }
                            if (runtime.api.hasActiveAuditWork(lease.auditId)) {
                                const active = unknownResult(
                                    '审查阶段或收尾仍在执行，须等待停止后再核验。',
                                );
                                return {
                                    outcome: { ...active.outcome, ...session },
                                    delivery: active.delivery,
                                };
                            }
                            this.options.journal.checkpoint(command.commandId, {
                                phase: 'session_releasing',
                                ...session,
                            });
                            if (lease.state !== 'released')
                                await runtime.api.leaseTransition(lease.auditId, 'released');
                            const recovered: ManagedResult = {
                                outcome: {
                                    status: 'ABORTED',
                                    reason: 'CANCELLED',
                                    ...session,
                                    message:
                                        options?.discardUnpublishedAudit === true
                                            ? '已确认会话停止、清理本轮未交付审查目录并释放审查占用'
                                            : '已确认会话停止且工作副本无本轮遗留改动，审查占用已释放',
                                },
                                delivery: { state: 'not_required' },
                            };
                            this.options.journal.checkpoint(command.commandId, {
                                phase: 'finished',
                                result: recovered,
                            });
                            return recovered;
                        }
                    }
                }
                if (result?.delivery.state === 'not_required') return result;
                if (
                    checkpoint?.phase === 'not_started' &&
                    (!previous || previous.outcome.status === 'RECOVERY_REQUIRED') &&
                    !runtime.api.auditLifecycle.blockingLeaseFor(runtime.root)
                ) {
                    const current = await runtime.api.runtimeFor(new URL('http://managed/'));
                    const clean = await current.vcs.ensureCleanWorkspace();
                    if (clean.clean) {
                        return {
                            outcome: {
                                status: 'ABORTED',
                                reason:
                                    command.operation === 'approve' ? 'COMMIT_FAILED' : 'CANCELLED',
                                message:
                                    '原指令未进入业务执行，已核验工作副本安全；不会重跑业务操作',
                            },
                            delivery: { state: 'not_required' },
                        };
                    }
                }
                const unresolved = unknownResult(diagnostic);
                if (session) unresolved.outcome = { ...unresolved.outcome, ...session };
                return unresolved;
            }
            const restored = result ?? {
                outcome: {
                    status: 'RECOVERY_REQUIRED',
                    reason: 'EXECUTION_OUTCOME_UNKNOWN',
                    commitRevision: commit,
                    detail: '已找到原指令的提交，但缺少完整业务结果，不能仅据提交标记推断执行成功',
                },
                delivery: { state: 'pending' as const, commitRevision: commit },
            };
            if (session) restored.outcome = { ...restored.outcome, ...session };
            if (restored.outcome.status === 'RECOVERY_REQUIRED') {
                return { ...restored, delivery: { state: 'unknown', commitRevision: commit } };
            }
            restored.delivery = await runtime.delivery.deliver(commit);
            this.options.journal.checkpoint(command.commandId, {
                phase: 'finished',
                result: restored,
            });
            return restored;
        });
    }

    async snapshot(
        project: ProjectRecord,
    ): Promise<
        Pick<
            ProjectSnapshot,
            | 'vcsSnapshot'
            | 'currentBase'
            | 'counts'
            | 'queue'
            | 'findings'
            | 'audits'
            | 'errors'
            | 'auditLease'
        >
    > {
        const runtime = await this.runtime(project);
        await this.checkTarget(runtime);
        const pinned = await managedSource(runtime.root, runtime.registration.vcsType);
        const view = {
            source: pinned.source,
            snapshot:
                runtime.registration.vcsType === 'git' ? await pinned.source.snapshotId() : null,
        };
        return withSharedView(runtime.root, view, async () => {
            const read = async (route: string) => {
                const response = await runtime.api.invoke({
                    method: 'GET',
                    path: route,
                    query: { owner: '' },
                });
                if (response.status !== 200) throw new Error(`读取 ${route} 失败`);
                return object(response.body);
            };
            const queue = await read('/queue'),
                findings = await read('/findings'),
                audits = await read('/audits');
            const after = await managedSource(runtime.root, runtime.registration.vcsType);
            if (after.identity !== pinned.identity)
                throw new Error('采集期间快照发生变化，将在下次重试');
            const rawCounts = object(queue.counts);
            const counts: Record<string, number> = {};
            for (const [k, v] of Object.entries(rawCounts)) {
                if (typeof v === 'number' && Number.isFinite(v)) counts[k] = v;
            }
            const rawLease = queue.auditLease;
            const auditLease =
                rawLease && typeof rawLease === 'object' && !Array.isArray(rawLease)
                    ? (rawLease as AuditLeaseSummary)
                    : undefined;
            return {
                vcsSnapshot: pinned.identity,
                currentBase: typeof queue.currentBase === 'string' ? queue.currentBase : null,
                counts,
                queue: (queue.items ?? []) as CandidateSummary[],
                findings: (findings.findings ?? []) as IssueFindingView[],
                audits: (audits.audits ?? []) as AuditSummary[],
                errors: [
                    ...((queue.errors as string[]) ?? []),
                    ...((findings.errors as string[]) ?? []),
                    ...((audits.errors as string[]) ?? []),
                ],
                ...(auditLease ? { auditLease } : {}),
            };
        });
    }

    async read(query: ManagedQuery, project: ProjectRecord): Promise<ManagedQueryResult> {
        const runtime = await this.runtime(project);
        await this.checkTarget(runtime);
        const pinned = await managedSource(runtime.root, runtime.registration.vcsType);
        const moved = (): ManagedQueryResult => ({
            queryId: query.queryId,
            vcsSnapshot: pinned.identity,
            status: 'snapshot_moved',
        });
        if (
            query.bindingGeneration !== project.bindingGeneration ||
            pinned.identity !== query.vcsSnapshot
        )
            return moved();
        const data = await withSharedView(
            runtime.root,
            {
                source: pinned.source,
                snapshot:
                    runtime.registration.vcsType === 'git'
                        ? await pinned.source.snapshotId()
                        : null,
            },
            async () => {
                if (query.kind === 'audit') {
                    const id = String(query.params.id ?? '');
                    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))
                        throw new Error('审查档案标识无效');
                    return new AuditArchive(runtime.root).read(id, pinned.source);
                }
                const params: Record<string, string> = {};
                for (const name of ['id', 'name', 'from', 'to', 'mode', 'optionId', 'patchId'])
                    if (query.params[name] !== undefined) params[name] = String(query.params[name]);
                const response = await runtime.api.invoke({
                    method: 'GET',
                    path: `/${query.kind}`,
                    query: params,
                });
                if (response.status !== 200)
                    throw new Error(
                        String(object(object(response.body).error).message ?? '详情读取失败'),
                    );
                const value = object(response.body);
                delete value.me;
                delete value.canAct;
                delete value.jobs;
                return value;
            },
        );
        if (
            (await managedSource(runtime.root, runtime.registration.vcsType)).identity !==
            pinned.identity
        )
            return moved();
        return { queryId: query.queryId, vcsSnapshot: pinned.identity, status: 'ready', data };
    }

    async stop(): Promise<void> {
        this.stopped = true;
        await Promise.all([...this.runtimes.values()].map(({ api }) => api.closeAudit()));
    }
}
