/**
 * 托管节点轮询、注册、指令派发与事件上行循环（AC-CENTRAL-05 / AC-PLUGIN-CENTRAL-02）：
 * - 修复 `/ack` 返回非 `accepted` 或 4xx 拒收导致 `journal` 永久死锁 `localBlockers` 的缺陷；
 * - 在 `cycle()` 早期与末尾循环冲刷 `outbox`，避免事件积压饿死；
 * - 所有上行请求均绑定 `AbortSignal.any([shutdown.signal, timeout])` 并在各派发点复查 `stopping`；
 * - 屏蔽 `launch()` 结束后迟到日志定时器，定期清理已移除项目的 `lastSync`/`snapshotErrors` 缓存。
 */

import { createHash, randomUUID } from 'node:crypto';
import {
    PROTOCOL_VERSION,
    validateCommand,
    type CommandRecord,
    type ManagedCommand,
    type ManagedQuery,
    type ManagedQueryResult,
    type ManagedResult,
    type ProjectRecord,
    type ProjectSnapshot,
    type WorkspaceRegistration,
} from '@dsh-review/protocol';
import type { ManagedJournal } from './managed-journal.js';
import type { ProgressEmitter, SnapshotPayload } from './types.js';

export type { ProgressEmitter, SnapshotPayload };

export interface ManagedNodeOptions {
    config: {
        centerUrl: string;
        nodeId: string;
        token: string;
        instanceId?: string;
        pluginVersion?: string;
        dshVersion?: string;
        workspaces: WorkspaceRegistration[];
        pauseAdmission?: boolean;
    };
    journal: ManagedJournal;
    execute(
        command: ManagedCommand,
        signal: AbortSignal,
        emit: ProgressEmitter,
        project: ProjectRecord,
        reportStopping?: (line: string) => Promise<void>,
        nodeShutdown?: AbortSignal,
    ): Promise<ManagedResult>;
    read(
        query: ManagedQuery,
        project: ProjectRecord,
        signal?: AbortSignal,
    ): Promise<ManagedQueryResult>;
    snapshot?: (project: ProjectRecord, signal?: AbortSignal) => Promise<SnapshotPayload>;
    recover?: (
        command: ManagedCommand,
        previous: ManagedResult | undefined,
        project: ProjectRecord,
        options?: { discardUnpublishedAudit?: boolean },
    ) => Promise<ManagedResult>;
    initializeWorkspaces?: () => Promise<void>;
    workspaceIssues?: () => { workspaceId: string; message: string }[];
    refreshWorkspaceIssues?: (projects: ProjectRecord[]) => Promise<void>;
    workspaceCheckIntervalMs?: number;
    fetch?: typeof globalThis.fetch;
    clock?: () => Date;
    onError?: (error: Error) => void;
}

interface PollResult {
    commands: ManagedCommand[];
    cancellations: string[];
    recoveries: string[];
    recoveryOptions?: Record<string, { discardUnpublishedAudit?: boolean }>;
    projects: ProjectRecord[];
    queries: ManagedQuery[];
}

class ManagedHttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

const registrationFailures = {
    instance_conflict: '相同节点已有活动实例',
    binding_mismatch: '既有项目的工作副本目标不能变更',
    configuration_required: '节点必须继续提供已登记的执行配置摘要',
    project_busy: '项目有未决操作，不能更改执行配置',
};
const registrationFields = [
    'registration',
    'protocolVersion',
    'instanceId',
    'pluginVersion',
    'dshVersion',
    'platform',
    'workspaces',
    'workspace',
    'workspaceId',
    '重复 workspaceId',
    'workspace.label',
    'workspace.vcsType',
    'workspace.target',
    'workspace.executionConfigHash',
    'workspace.supportsScheduledAudit',
    'workspace.stageExecutors',
];

export class NodeRegistrationError extends Error {
    readonly code:
        | keyof typeof registrationFailures
        | 'registration_rejected'
        | 'workspace_rejected'
        | 'registration_field_invalid';

    constructor(
        readonly status?: number,
        rejection?: keyof typeof registrationFailures,
        readonly protocolField?: string,
    ) {
        super(
            protocolField
                ? `无效协议字段：${protocolField}`
                : rejection
                  ? registrationFailures[rejection]
                  : status
                    ? '中央服务器拒绝注册节点'
                    : '节点注册请求失败',
        );
        this.code =
            rejection ??
            (protocolField === 'workspace'
                ? 'workspace_rejected'
                : protocolField
                  ? 'registration_field_invalid'
                  : 'registration_rejected');
    }
}

export function managedCenterUrl(value: string): URL {
    const url = new URL(value.replace(/\/?$/, '/'));
    if (url.username || url.password || url.search || url.hash) {
        throw new Error('中央地址不能包含凭据、查询参数或片段');
    }
    if (
        url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    ) {
        throw new Error('跨机器节点通信必须使用 HTTPS');
    }
    return url;
}

const MAX_OUTBOX_BATCHES_PER_FLUSH = 10;

export class ManagedNode {
    private readonly centerUrl: URL;
    readonly instanceId: string;
    private readonly transport: typeof globalThis.fetch;
    private readonly clock: () => Date;
    private readonly shutdown = new AbortController();
    private readonly active = new Map<
        string,
        {
            projectId: string;
            operation: string;
            controller: AbortController;
            promise: Promise<void>;
        }
    >();
    private readonly background = new Map<string, { projectId: string; promise: Promise<void> }>();
    private readonly lastSync = new Map<string, number>();
    private readonly snapshotErrors = new Map<string, string>();
    private timer: ReturnType<typeof setInterval> | null = null;
    private registered = false;
    private registrationKey = '';
    private capabilities?: {
        executionConfigHash: boolean;
        workspaceIssues: boolean;
        auditSelfTest: boolean;
    };
    private nextCapabilityCheck = 0;
    private nextWorkspaceCheckAt = 0;
    private workspaceCheck: Promise<void> | undefined;
    private initialized = false;
    private ticking: Promise<void> | null = null;
    private stopping = false;

    constructor(private readonly options: ManagedNodeOptions) {
        this.centerUrl = managedCenterUrl(options.config.centerUrl);
        this.instanceId = options.config.instanceId ?? randomUUID();
        this.transport = options.fetch ?? globalThis.fetch;
        this.clock = options.clock ?? (() => new Date());
    }

    private transportSignal(timeoutMs: number, ignoreShutdown = false): AbortSignal {
        const timeout = AbortSignal.timeout(timeoutMs);
        return ignoreShutdown ? timeout : AbortSignal.any([this.shutdown.signal, timeout]);
    }

    private async request<T>(
        pathname: string,
        payload: unknown,
        options: { timeoutMs?: number; ignoreShutdown?: boolean } = {},
    ): Promise<T> {
        const url = new URL(pathname.replace(/^\//, ''), this.centerUrl);
        const response = await this.transport(url, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${this.options.config.token}`,
                'content-type': 'application/json',
                ...(pathname === '/node-api/v1/register' && this.options.config.pauseAdmission
                    ? { 'x-dsh-review-admission': 'paused' }
                    : {}),
            },
            body: JSON.stringify(payload),
            signal: this.transportSignal(options.timeoutMs ?? 10_000, options.ignoreShutdown),
        });
        if (!response.ok) {
            if (response.status === 401 || response.status === 409) this.registered = false;
            const result = (await response.json().catch(() => null)) as {
                error?: { code?: unknown; message?: string };
            } | null;
            if (pathname === '/node-api/v1/register') {
                const code = result?.error?.code;
                const field =
                    response.status === 422
                        ? registrationFields.find(
                              (item) => `无效协议字段：${item}` === result?.error?.message,
                          )
                        : undefined;
                const rejection =
                    response.status === 409 &&
                    typeof code === 'string' &&
                    Object.hasOwn(registrationFailures, code)
                        ? (code as keyof typeof registrationFailures)
                        : undefined;
                throw new NodeRegistrationError(response.status, rejection, field);
            }
            const message = result?.error?.message;
            throw new ManagedHttpError(
                response.status,
                typeof message === 'string' && this.options.config.token
                    ? message.replaceAll(this.options.config.token, '[已隐藏]')
                    : `中央通信失败（${response.status}）`,
            );
        }
        return (await response.json()) as T;
    }

    async start(): Promise<void> {
        this.timer = setInterval(() => {
            void this.tick().catch((error) =>
                this.options.onError?.(error instanceof Error ? error : new Error(String(error))),
            );
        }, 2000);
        this.timer.unref?.();
        void this.tick().catch((error) =>
            this.options.onError?.(error instanceof Error ? error : new Error(String(error))),
        );
    }

    completeConfiguration(): void {
        this.options.config.pauseAdmission = false;
    }

    async tick(): Promise<void> {
        if (this.stopping) return;
        if (this.ticking) return this.ticking;
        const task = this.cycle();
        this.ticking = task;
        try {
            await task;
        } finally {
            this.ticking = null;
        }
    }

    private async refreshCapabilities(): Promise<void> {
        if (
            !this.options.workspaceIssues ||
            (this.registered && this.clock().getTime() < this.nextCapabilityCheck)
        ) {
            return;
        }
        const url = new URL('api/v1/info', this.centerUrl);
        const info = await this.transport(url, { signal: this.transportSignal(3000) })
            .then(async (response) => {
                if (!response.ok) throw new Error('无法读取中央服务器协议能力');
                const data = (await response.json()) as {
                    protocolVersion?: number;
                    registrationCapabilities?: {
                        executionConfigHash?: boolean;
                        workspaceIssues?: boolean;
                        auditSelfTest?: boolean;
                    };
                };
                if (typeof data?.protocolVersion !== 'number') {
                    throw new Error('中央服务器协议能力响应无效');
                }
                return data;
            })
            .catch((error) => {
                if (!this.capabilities) throw error;
            });
        this.nextCapabilityCheck = this.clock().getTime() + 10000;
        if (!info) return;
        if (info.protocolVersion !== PROTOCOL_VERSION) {
            this.registered = false;
            this.capabilities = undefined;
            throw new Error('中央协议版本不兼容');
        }
        this.capabilities = {
            executionConfigHash: info.registrationCapabilities?.executionConfigHash === true,
            workspaceIssues: info.registrationCapabilities?.workspaceIssues === true,
            auditSelfTest: info.registrationCapabilities?.auditSelfTest === true,
        };
    }

    private pruneRemovedProjects(projects: readonly ProjectRecord[]): void {
        const known = new Set(projects.map((p) => p.projectId));
        for (const projectId of this.lastSync.keys()) {
            if (!known.has(projectId)) this.lastSync.delete(projectId);
        }
        for (const projectId of this.snapshotErrors.keys()) {
            if (!known.has(projectId)) this.snapshotErrors.delete(projectId);
        }
    }

    private async initializeInterruptedCommands(): Promise<void> {
        const { journal } = this.options;
        await this.options.initializeWorkspaces?.();
        for (const saved of journal.interrupted()) {
            const checkpoint = journal.recoveryData(saved.command.commandId);
            if (saved.command.operation === 'audit-self-test') {
                journal.emit(
                    saved.command.commandId,
                    'result',
                    undefined,
                    (checkpoint?.result as ManagedResult | undefined) ?? {
                        outcome: {
                            status: 'ABORTED',
                            reason: 'NODE_RESTARTED',
                            step: checkpoint?.step ?? 'coordinator',
                            message: '节点在自检期间重启，请重新发起自检',
                        },
                        delivery: { state: 'not_required' },
                    },
                );
                continue;
            }
            if (checkpoint?.timeoutStopping === true) {
                journal.emit(saved.command.commandId, 'progress', [
                    '节点重启，尚无本轮主会话和进程树的停止证据，保留执行中与审查占用。',
                ]);
                continue;
            }
            const { sessionId, auditId } = checkpoint ?? {};
            journal.emit(saved.command.commandId, 'recovery_required', undefined, {
                outcome: {
                    status: 'RECOVERY_REQUIRED',
                    reason: 'NODE_RESTARTED',
                    detail: '节点中断过执行，必须核验 VCS 与工作副本，不能直接重跑',
                    ...(typeof sessionId === 'string' && typeof auditId === 'string'
                        ? { sessionId, auditId }
                        : {}),
                },
                delivery: { state: 'unknown' },
            });
        }
        this.initialized = true;
    }

    private async dispatchPolledCommands(
        poll: PollResult,
        workspaces: readonly WorkspaceRegistration[],
        unavailable: ReadonlyMap<string, string>,
    ): Promise<void> {
        const { config, journal } = this.options;
        const unconfirmed = journal
            .awaitingAcknowledgement()
            .filter(
                (command) => !poll.commands.some((value) => value.commandId === command.commandId),
            );
        for (const value of [...poll.commands, ...unconfirmed]) {
            if (this.stopping) return;
            const command = validateCommand(value);
            if (command.nodeId !== config.nodeId) throw new Error('拒绝不属于本节点的指令');
            if (this.active.has(command.commandId)) continue;
            if (this.active.size > 0) break;
            if (
                [...this.background.values()].some((task) => task.projectId === command.projectId)
            ) {
                continue;
            }
            const saved = journal.accept(command);
            if (saved.record.phase !== 'accepted') continue;
            const project = poll.projects.find((p) => p.projectId === command.projectId);
            const workspace =
                project && workspaces.find((w) => w.workspaceId === project.workspaceId);
            const valid =
                project &&
                project.nodeId === config.nodeId &&
                workspace &&
                project.bindingGeneration === command.bindingGeneration &&
                project.projectConfigRevision === command.projectConfigRevision &&
                workspace.vcsType === project.vcsType &&
                workspace.target === project.target &&
                (!command.scheduledAudit || workspace.supportsScheduledAudit) &&
                (command.operation !== 'audit-self-test' || workspace.auditSelfTest);

            let acknowledged: CommandRecord | undefined;
            try {
                const ackRes = await this.request<{ command?: CommandRecord }>(
                    `/node-api/v1/commands/${command.commandId}/ack`,
                    {
                        instanceId: this.instanceId,
                        ...(command.scheduledAudit && { supportsScheduledAuditNotes: true }),
                    },
                );
                acknowledged = ackRes.command;
            } catch (error) {
                // 中央明确返回 404/409/410 说明该未执行指令已不存在或已终止，清理 accepted 占位防止永久死锁 localBlockers。
                if (
                    error instanceof ManagedHttpError &&
                    (error.status === 404 || error.status === 409 || error.status === 410)
                ) {
                    journal.discardAccepted(command.commandId);
                    continue;
                }
                throw error;
            }

            if (acknowledged?.state === 'completed' && acknowledged.result) {
                journal.settleBeforeExecution(command.commandId, acknowledged.result);
                continue;
            }
            if (acknowledged && acknowledged.state !== 'accepted') {
                // 非 accepted 且无完整结果（如已被撤回/过期/取消），释放未执行的 accepted 占位避免死锁 localBlockers。
                journal.discardAccepted(command.commandId);
                continue;
            }
            if (!acknowledged && command.scheduledAudit) {
                journal.discardAccepted(command.commandId);
                continue;
            }
            if (this.stopping) return;
            const issue = project && unavailable.get(project.workspaceId);
            if (issue) {
                journal.emit(command.commandId, 'result', undefined, {
                    outcome: {
                        status: 'ABORTED',
                        reason: 'STATE_CONFLICT',
                        message: issue,
                        ...(command.operation === 'audit-self-test' ? { step: 'workspace' } : {}),
                    },
                    delivery: { state: 'not_required' },
                });
                continue;
            }
            if (!valid) {
                journal.emit(command.commandId, 'result', undefined, {
                    outcome: {
                        status: 'ABORTED',
                        reason: 'STATE_CONFLICT',
                        message: '节点项目绑定或执行配置不一致',
                        ...(command.operation === 'audit-self-test' ? { step: 'workspace' } : {}),
                    },
                    delivery: { state: 'not_required' },
                });
                continue;
            }
            this.launch(
                command,
                acknowledged?.cancelRequested === true ||
                    poll.cancellations.includes(command.commandId),
                project,
            );
        }
    }

    private async cycle(): Promise<void> {
        const { config, journal } = this.options;
        if (this.stopping) return;
        if (!this.initialized) {
            await this.initializeInterruptedCommands();
            if (this.stopping) return;
        }
        await this.refreshCapabilities();
        if (this.stopping) return;

        const { workspaces } = config;
        const workspaceIssues = this.options.workspaceIssues?.() ?? [];
        const unavailable = new Map(
            workspaceIssues.map((issue) => [issue.workspaceId, issue.message]),
        );
        const declaredWorkspaces = workspaces
            .filter((workspace) => !unavailable.has(workspace.workspaceId))
            .map(
                ({
                    supportsScheduledAudit: _scheduled,
                    executionConfigHash,
                    auditSelfTest,
                    ...workspace
                }) => ({
                    ...workspace,
                    ...(this.capabilities?.executionConfigHash === false
                        ? {}
                        : { executionConfigHash }),
                    ...(this.capabilities?.auditSelfTest !== false && auditSelfTest
                        ? { auditSelfTest: true }
                        : {}),
                }),
            );
        const registrationKey = JSON.stringify(declaredWorkspaces);
        if (!this.registered || this.registrationKey !== registrationKey) {
            await this.request('/node-api/v1/register', {
                protocolVersion: PROTOCOL_VERSION,
                instanceId: this.instanceId,
                pluginVersion: config.pluginVersion ?? '0.3.0',
                dshVersion: config.dshVersion ?? 'unknown',
                platform: process.platform,
                workspaces: declaredWorkspaces,
                ...(this.capabilities?.workspaceIssues ? { workspaceIssues } : {}),
            }).catch((error) => {
                throw error instanceof NodeRegistrationError ? error : new NodeRegistrationError();
            });
            this.registered = true;
            this.registrationKey = registrationKey;
        }
        if (this.stopping) return;

        // 优先冲刷既有 outbox，避免积压事件在慢轮询/快照期间饿死。
        await this.flush();
        if (this.stopping) return;

        const scheduledAuditWorkspaces =
            this.active.size || this.background.size || config.pauseAdmission
                ? []
                : workspaces
                      .filter(
                          (workspace) =>
                              workspace.supportsScheduledAudit &&
                              !unavailable.has(workspace.workspaceId),
                      )
                      .map((workspace) => workspace.workspaceId);
        const poll = await this.request<PollResult>('/node-api/v1/commands/poll', {
            instanceId: this.instanceId,
            scheduledAuditWorkspaces,
            supportsScheduledAuditNotes: true,
            ...(this.capabilities?.workspaceIssues ? { workspaceIssues } : {}),
            snapshotErrors: [...this.snapshotErrors.entries()].map(([projectId, message]) => ({
                projectId,
                message,
            })),
        });
        if (this.stopping) return;

        this.pruneRemovedProjects(poll.projects);
        const nowMs = this.clock().getTime();
        const shouldThrottleCheck = this.active.size > 0 && workspaceIssues.length === 0;
        if (
            this.options.refreshWorkspaceIssues &&
            !this.workspaceCheck &&
            (!shouldThrottleCheck || nowMs >= this.nextWorkspaceCheckAt)
        ) {
            if (shouldThrottleCheck) {
                const interval = Math.max(this.options.workspaceCheckIntervalMs ?? 30_000, 60_000);
                this.nextWorkspaceCheckAt = nowMs + interval;
            } else {
                this.nextWorkspaceCheckAt = 0;
            }
            this.workspaceCheck = this.options.refreshWorkspaceIssues(poll.projects).finally(() => {
                this.workspaceCheck = undefined;
            });
        }
        for (const commandId of poll.cancellations) this.active.get(commandId)?.controller.abort();

        await this.dispatchPolledCommands(poll, workspaces, unavailable);
        if (this.stopping) return;

        for (const id of poll.recoveries) {
            if (this.stopping) return;
            const saved = journal.get(id);
            if (!saved || this.active.size > 0 || !this.options.recover) continue;
            const project = poll.projects.find((p) => p.projectId === saved.command.projectId);
            if (!project) continue;
            if (
                [...this.background.values()].some((task) => task.projectId === project.projectId)
            ) {
                continue;
            }
            const recover = this.options.recover;
            if (!recover) continue;
            const controller = new AbortController();
            const promise = Promise.resolve()
                .then(async () => {
                    let result: ManagedResult;
                    try {
                        result = await recover(
                            saved.command,
                            saved.result,
                            project,
                            poll.recoveryOptions?.[id],
                        );
                    } catch (error) {
                        result = {
                            outcome: saved.result?.outcome ?? {
                                status: 'RECOVERY_REQUIRED',
                                reason: 'RECOVERY_EXCEPTION',
                            },
                            delivery: {
                                ...saved.result?.delivery,
                                state: 'unknown',
                                reason: error instanceof Error ? error.message : '核验失败',
                            },
                        };
                    }
                    journal.emit(id, 'result', undefined, result);
                    this.lastSync.delete(saved.command.projectId);
                    this.snapshotErrors.delete(saved.command.projectId);
                })
                .finally(() => this.active.delete(id));
            this.active.set(id, {
                projectId: project.projectId,
                operation: 'recover',
                controller,
                promise,
            });
        }

        if (this.stopping) return;
        const needsSnapshotSync = (project: ProjectRecord): boolean =>
            Boolean(this.options.snapshot) &&
            project.enabled &&
            !unavailable.has(project.workspaceId) &&
            !this.lastSync.has(project.projectId) &&
            !this.snapshotErrors.has(project.projectId);
        for (const query of poll.queries) {
            if (this.stopping) return;
            if (poll.commands.some((command) => command.projectId === query.projectId)) continue;
            if ([...this.active.values()].some((task) => task.projectId === query.projectId)) {
                continue;
            }
            const project = poll.projects.find((p) => p.projectId === query.projectId);
            if (!project) continue;
            if (needsSnapshotSync(project)) continue;
            this.track(query.projectId, `query:${query.queryId}`, async () => {
                let result: ManagedQueryResult;
                try {
                    if (unavailable.has(project.workspaceId)) {
                        throw new Error(unavailable.get(project.workspaceId));
                    }
                    result = await this.options.read(query, project, this.shutdown.signal);
                } catch (error) {
                    result = {
                        queryId: query.queryId,
                        vcsSnapshot: query.vcsSnapshot,
                        status: 'error',
                        error: error instanceof Error ? error.message : '查询失败',
                    };
                }
                if (result.status === 'ready') {
                    const bytes = Buffer.from(JSON.stringify(result.data ?? null), 'utf8');
                    if (bytes.length > 8 * 1024 * 1024) {
                        result = {
                            queryId: query.queryId,
                            vcsSnapshot: query.vcsSnapshot,
                            status: 'error',
                            error: '详情超过 8 MiB，请缩小评审范围或拆分候选',
                        };
                    } else if (bytes.length > 256 * 1024) {
                        const hash = createHash('sha256').update(bytes).digest('hex');
                        const response = await this.transport(
                            new URL(
                                `node-api/v1/artifacts/${hash}`,
                                config.centerUrl.replace(/\/?$/, '/'),
                            ),
                            {
                                method: 'PUT',
                                headers: {
                                    authorization: `Bearer ${config.token}`,
                                    'content-type': 'application/octet-stream',
                                },
                                body: bytes,
                                signal: this.transportSignal(30_000),
                            },
                        );
                        if (!response.ok) throw new Error(`详情附件上传失败（${response.status}）`);
                        result = {
                            ...result,
                            data: { type: 'central-artifact', hash, size: bytes.length },
                        };
                    }
                }
                await this.request('/node-api/v1/queries/results', {
                    instanceId: this.instanceId,
                    results: [result],
                });
            });
        }

        if (!this.stopping && this.options.snapshot) {
            for (const project of poll.projects.filter(
                (p) => p.enabled && !unavailable.has(p.workspaceId),
            )) {
                if (this.stopping) return;
                if (poll.commands.some((command) => command.projectId === project.projectId)) {
                    continue;
                }
                const projectActive = [...this.active.values()].filter(
                    (task) => task.projectId === project.projectId,
                );
                if (
                    projectActive.some(
                        (task) =>
                            task.operation !== 'audit' && task.operation !== 'audit-self-test',
                    )
                ) {
                    continue;
                }
                const minSnapshotIntervalMs = projectActive.length > 0 ? 15_000 : 10_000;
                if (
                    this.clock().getTime() - (this.lastSync.get(project.projectId) ?? 0) <
                    minSnapshotIntervalMs
                ) {
                    continue;
                }
                const snapshotLoader = this.options.snapshot;
                if (!snapshotLoader) continue;
                this.track(project.projectId, `snapshot:${project.projectId}`, async () => {
                    try {
                        const content = await snapshotLoader(project, this.shutdown.signal);
                        const snapshot: ProjectSnapshot = {
                            currentBase: null,
                            counts: {},
                            ...content,
                            projectId: project.projectId,
                            bindingGeneration: project.bindingGeneration,
                            projectConfigRevision: project.projectConfigRevision,
                            snapshotSequence: journal.nextSnapshotSequence(project.projectId),
                            collectedAt: this.clock().toISOString(),
                        };
                        await this.request('/node-api/v1/snapshots', {
                            instanceId: this.instanceId,
                            snapshot,
                        });
                        this.snapshotErrors.delete(project.projectId);
                        this.lastSync.set(project.projectId, this.clock().getTime());
                    } catch (error) {
                        if (this.shutdown.signal.aborted) return;
                        const msg = error instanceof Error ? error.message : String(error);
                        this.snapshotErrors.set(project.projectId, msg.slice(0, 400));
                        throw new Error(`项目 ${project.name} 快照同步失败：${msg}`);
                    }
                });
            }
        }
        await this.flush();
    }

    private launch(command: ManagedCommand, cancelled: boolean, project: ProjectRecord): void {
        if (this.stopping) return;
        const controller = new AbortController();
        if (cancelled) controller.abort();
        this.options.journal.markExecuting(command.commandId);
        this.options.journal.emit(command.commandId, 'progress');
        const promise = Promise.resolve()
            .then(async () => {
                let result: ManagedResult;
                try {
                    if (controller.signal.aborted) {
                        result = {
                            outcome: {
                                status: 'ABORTED',
                                reason:
                                    command.operation === 'approve' ? 'COMMIT_FAILED' : 'CANCELLED',
                                message: '执行前已取消，没有产生副作用',
                                ...(command.operation === 'audit-self-test'
                                    ? { step: 'coordinator' }
                                    : {}),
                            },
                            delivery: { state: 'not_required' },
                        };
                    } else {
                        const LOG_BATCH_MAX = 100;
                        const LOG_FLUSH_MS = 250;
                        let pendingLogs: string[] = [];
                        let logFlushTimer: ReturnType<typeof setTimeout> | null = null;
                        let finished = false;
                        const flushPendingLogs = (allowFinal = false) => {
                            if (logFlushTimer) {
                                clearTimeout(logFlushTimer);
                                logFlushTimer = null;
                            }
                            if (finished && !allowFinal) return;
                            if (pendingLogs.length === 0) return;
                            const batch = pendingLogs;
                            pendingLogs = [];
                            for (let i = 0; i < batch.length; i += LOG_BATCH_MAX) {
                                this.options.journal.emit(
                                    command.commandId,
                                    'progress',
                                    batch.slice(i, i + LOG_BATCH_MAX),
                                );
                            }
                        };
                        try {
                            result = await this.options.execute(
                                command,
                                controller.signal,
                                (line, stageMeta) => {
                                    if (finished) return;
                                    if (stageMeta) {
                                        flushPendingLogs();
                                        this.options.journal.emit(
                                            command.commandId,
                                            'progress',
                                            line ? [line] : undefined,
                                            undefined,
                                            undefined,
                                            stageMeta,
                                        );
                                        return;
                                    }
                                    if (line) {
                                        pendingLogs.push(line);
                                        if (pendingLogs.length >= LOG_BATCH_MAX) {
                                            flushPendingLogs();
                                        } else if (!logFlushTimer) {
                                            logFlushTimer = setTimeout(
                                                () => flushPendingLogs(),
                                                LOG_FLUSH_MS,
                                            );
                                            logFlushTimer.unref?.();
                                        }
                                        return;
                                    }
                                    flushPendingLogs();
                                    this.options.journal.emit(command.commandId, 'progress');
                                },
                                project,
                                async (line) => {
                                    if (finished) return;
                                    flushPendingLogs();
                                    this.options.journal.checkpoint(command.commandId, {
                                        ...this.options.journal.recoveryData(command.commandId),
                                        timeoutStopping: true,
                                    });
                                    const { sequence } = this.options.journal.emit(
                                        command.commandId,
                                        'progress',
                                        [line],
                                        undefined,
                                        true,
                                    );
                                    while (
                                        this.options.journal.hasPendingEvent(
                                            command.commandId,
                                            sequence,
                                        )
                                    ) {
                                        this.shutdown.signal.throwIfAborted();
                                        await new Promise((resolve) => setTimeout(resolve, 100));
                                    }
                                },
                                this.shutdown.signal,
                            );
                        } finally {
                            finished = true;
                            flushPendingLogs(true);
                        }
                    }
                } catch (error) {
                    if (this.shutdown.signal.aborted && error === this.shutdown.signal.reason) {
                        return;
                    }
                    result =
                        command.operation === 'audit-self-test'
                            ? {
                                  outcome: {
                                      status: 'ABORTED',
                                      reason: 'SELF_TEST_FAILED',
                                      step:
                                          this.options.journal.recoveryData(command.commandId)
                                              ?.step ?? 'workspace',
                                      message:
                                          error instanceof Error ? error.message : '自检执行器异常',
                                  },
                                  delivery: { state: 'not_required' },
                              }
                            : {
                                  outcome: {
                                      status: 'RECOVERY_REQUIRED',
                                      reason: 'EXECUTION_EXCEPTION',
                                      detail:
                                          error instanceof Error
                                              ? error.message
                                              : '执行器异常，需要核验现场',
                                  },
                                  delivery: { state: 'unknown' },
                              };
                }
                this.options.journal.emit(command.commandId, 'result', undefined, result);
                this.lastSync.delete(command.projectId);
                this.snapshotErrors.delete(command.projectId);
            })
            .finally(() => {
                this.active.delete(command.commandId);
            });
        this.active.set(command.commandId, {
            projectId: command.projectId,
            operation: command.operation,
            controller,
            promise,
        });
    }

    private track(projectId: string, key: string, task: () => Promise<void>): void {
        if (this.background.has(key) || this.stopping) return;
        const promise = Promise.resolve()
            .then(task)
            .catch((error) => {
                if (this.shutdown.signal.aborted) return;
                this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
            })
            .finally(() => {
                this.background.delete(key);
            });
        this.background.set(key, { projectId, promise });
    }

    private async flush(ignoreShutdown = false): Promise<void> {
        for (let batch = 0; batch < MAX_OUTBOX_BATCHES_PER_FLUSH; batch += 1) {
            const events = this.options.journal.pending();
            if (!events.length) return;
            const result = await this.request<{ acks: Record<string, number> }>(
                '/node-api/v1/events',
                { instanceId: this.instanceId, events },
                { ignoreShutdown },
            );
            let acked = 0;
            for (const [id, sequence] of Object.entries(result.acks)) {
                this.options.journal.acknowledge(id, sequence);
                acked += 1;
            }
            if (acked === 0 || events.length < 100) return;
        }
    }

    async drain(): Promise<void> {
        await Promise.all([
            this.workspaceCheck,
            ...[...this.active.values(), ...this.background.values()].map((value) => value.promise),
        ]);
    }

    async stop(flushPending = true): Promise<void> {
        this.stopping = true;
        this.shutdown.abort();
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        for (const value of this.active.values()) value.controller.abort();
        await this.ticking?.catch(() => undefined);
        for (const value of this.active.values()) value.controller.abort();
        await this.drain();
        if (flushPending) await this.flush(true).catch(() => undefined);
    }
}
