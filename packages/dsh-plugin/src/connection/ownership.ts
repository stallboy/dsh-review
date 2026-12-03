/**
 * 中央连接所有权锁与切换阻塞校验：
 * 持有数据目录排他 SQLite 连接锁（兼容旧版 connection.lock 进程探测），
 * 并汇总本机未决执行日志与中央未决指令以阻止不安全的切换/停止/删除。
 */

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PendingCommandSummary, ProjectRecord } from '@dsh-review/protocol';
import type { ManagedHandle } from '../managed/managed-config.js';
import { ManagedJournal, type UnconfirmedEvents } from '../managed/managed-journal.js';
import type { NodeRegistrationError } from '../managed/managed-node.js';
import { readJson } from './config.js';

export interface NodeStatus {
    centralId: string;
    nodeId: string;
    instanceId: string;
    activeInstance: boolean;
    online: boolean;
    projects: ProjectRecord[];
    pending: number;
    pendingCommands?: PendingCommandSummary[];
}

export type RegistrationCompatibility = 'supported' | 'unknown' | 'incompatible';

export interface CentralCheck {
    centralId: string;
    protocolVersion: number;
    registrationCompatibility: RegistrationCompatibility;
}

export interface ConnectionBlocker {
    commandId: string;
    projectId?: string;
    project?: string;
    operation?: string;
    state?: PendingCommandSummary['state'];
    detail?: string;
    events?: Pick<UnconfirmedEvents, 'count' | 'first' | 'last'>;
}

export interface ConnectionIssue {
    stage: 'address' | 'server' | 'credentials' | 'registration' | 'startup';
    code: string;
    detail?: string;
    blockers?: ConnectionBlocker[];
    registrationCompatibility?: RegistrationCompatibility;
}

export class ConnectionIssueError extends Error implements ConnectionIssue {
    constructor(
        readonly stage: ConnectionIssue['stage'],
        readonly code: string,
        message: string,
        readonly detail?: string,
        readonly registrationCompatibility?: RegistrationCompatibility,
        readonly blockers?: ConnectionBlocker[],
    ) {
        super(message);
    }
}

export class CentralRequestError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly code?: string,
    ) {
        super(message);
    }
}

export class CentralOfflineError extends ConnectionIssueError {
    constructor() {
        super('server', 'server_unavailable', '无法读取中央服务器信息');
    }
}

const offlineCodes = new Set([
    'ECONNREFUSED',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT',
]);

export function isCentralOffline(error: unknown): boolean {
    if (error instanceof CentralOfflineError) return true;
    if (!(error instanceof Error)) return false;
    const cause = error.cause as { code?: string } | undefined;
    return error.name === 'TimeoutError' || offlineCodes.has(cause?.code ?? '');
}

export function registrationIssue(error: NodeRegistrationError): ConnectionIssueError {
    const message =
        error.code === 'workspace_rejected'
            ? '中央服务器拒绝了工作副本信息'
            : error.code === 'registration_field_invalid'
              ? '中央服务器拒绝了节点注册信息'
              : error.message;
    const detail = error.protocolField
        ? `HTTP ${error.status} · ${error.message}`
        : error.status
          ? `HTTP ${error.status}`
          : undefined;
    return new ConnectionIssueError('registration', error.code, message, detail);
}

export class ConnectionOwnershipLock {
    private locked = false;
    private ownership: DatabaseSync | null = null;

    constructor(private readonly directory: string) {}

    get isLocked(): boolean {
        return this.locked;
    }

    async acquire(): Promise<void> {
        if (this.locked) return;
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        let ownership: DatabaseSync | undefined;
        try {
            ownership = new DatabaseSync(path.join(this.directory, 'connection-owner.sqlite'));
            ownership.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
            const previous = await readJson<{ pid: number }>(
                path.join(this.directory, 'connection.lock'),
            );
            if (previous) {
                if (!Number.isSafeInteger(previous.pid) || previous.pid <= 0)
                    throw new Error('旧中央连接锁损坏，请核对旧插件进程');
                let active = true;
                try {
                    process.kill(previous.pid, 0);
                } catch (probe) {
                    if ((probe as NodeJS.ErrnoException).code === 'ESRCH') active = false;
                }
                if (active) throw new Error('此 DSH 数据目录已有活动中央连接，请先停止旧插件实例');
            }
            this.ownership = ownership;
            this.locked = true;
        } catch (error) {
            ownership?.close();
            if ((Number((error as { errcode?: number }).errcode) & 255) === 5)
                throw new Error('此 DSH 数据目录已有活动中央连接，请先停止旧插件实例');
            throw error;
        }
    }

    async release(): Promise<void> {
        if (!this.locked) return;
        this.locked = false;
        const ownership = this.ownership;
        this.ownership = null;
        ownership?.close();
    }
}

export function collectLocalBlockers(
    directory: string,
    centralId: string,
    activeNode: ManagedHandle | undefined,
    projects: ReadonlyArray<{ projectId?: string; label?: string }>,
): ConnectionIssueError | undefined {
    const journalFile = path.join(directory, 'connections', centralId, 'journal.sqlite');
    const journal =
        !activeNode && existsSync(journalFile) ? new ManagedJournal(journalFile) : undefined;
    try {
        const unsettled = (activeNode ?? journal)?.unsettled();
        if (!unsettled) return;
        const blockers = new Map<string, ConnectionBlocker>();
        for (const command of unsettled.commands) blockers.set(command.commandId, command);
        for (const { commandId, projectId, operation, ...events } of unsettled.events) {
            blockers.set(commandId, {
                commandId,
                projectId,
                operation,
                ...blockers.get(commandId),
                events,
            });
        }
        if (blockers.size) {
            const details = [...blockers.values()].slice(0, 30).map((blocker) => ({
                ...blocker,
                project: projects.find((project) => project.projectId === blocker.projectId)?.label,
            }));
            return new ConnectionIssueError(
                'startup',
                'connection_busy',
                `本机节点有 ${blockers.size} 条未决任务或待确认回报`,
                undefined,
                undefined,
                details,
            );
        }
    } finally {
        journal?.close();
    }
}

export function mergePendingIssue(
    status: NodeStatus,
    local?: ConnectionIssueError,
): ConnectionIssueError | undefined {
    if (!status.pending) return local;
    const blockers = new Map<string, ConnectionBlocker>();
    if (Array.isArray(status.pendingCommands)) {
        for (const command of status.pendingCommands.slice(0, 30)) {
            blockers.set(command.commandId, {
                ...command,
                project: status.projects.find((project) => project.projectId === command.projectId)
                    ?.name,
            });
        }
    }
    for (const blocker of local?.blockers ?? []) {
        const previous = blockers.get(blocker.commandId);
        blockers.set(blocker.commandId, {
            ...previous,
            ...blocker,
            detail: blocker.detail ?? previous?.detail,
            project: blocker.project ?? previous?.project,
        });
    }
    const centralMessage = `原中央有 ${status.pending} 条未决任务`;
    return new ConnectionIssueError(
        'startup',
        'connection_busy',
        local ? `${local.message}。 ${centralMessage}` : centralMessage,
        undefined,
        undefined,
        [...blockers.values()],
    );
}
