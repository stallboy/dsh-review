/**
 * 托管节点本地持久化执行日志（SQLite WAL）：
 * - 安全事务封装：仅在 `BEGIN IMMEDIATE` 成功后执行受保护 `ROLLBACK`，绝不掩盖原始异常；
 * - 提供 `discardAccepted()` 支持在中央 `/ack` 拒绝/撤回未执行指令时即时清理 `accepted` 记录，防止永久锁死 `localBlockers`。
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
    canClearRecoveryResult,
    validateCommand,
    type ApprovalStage,
    type ApprovalStageEntry,
    type ManagedCommand,
    type ManagedResult,
    type NodeEvent,
    type PendingCommandSummary,
} from '@dsh-review/protocol';

export interface JournalCommand {
    command: ManagedCommand;
    phase: 'accepted' | 'executing' | 'completed' | 'recovery_required';
    result?: ManagedResult;
}

export interface UnconfirmedEvents {
    commandId: string;
    projectId?: string;
    operation?: string;
    count: number;
    first: number;
    last: number;
}

export class ManagedJournal {
    private readonly database: DatabaseSync;
    private closed = false;

    constructor(filename: string) {
        mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
        this.database = new DatabaseSync(filename);
        this.database.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
            CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL,
                envelope TEXT NOT NULL, phase TEXT NOT NULL, sequence INTEGER NOT NULL DEFAULT 0, result TEXT);
            CREATE TABLE IF NOT EXISTS outbox (command_id TEXT NOT NULL, sequence INTEGER NOT NULL,
                event TEXT NOT NULL, PRIMARY KEY(command_id,sequence));
            CREATE TABLE IF NOT EXISTS snapshots (project_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS checkpoints (command_id TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS workspaces (workspace_id TEXT PRIMARY KEY, identity TEXT NOT NULL);
        `);
    }

    private transaction<T>(task: () => T): T {
        let begun = false;
        this.database.exec('BEGIN IMMEDIATE');
        begun = true;
        try {
            const value = task();
            this.database.exec('COMMIT');
            begun = false;
            return value;
        } catch (error) {
            if (begun) {
                try {
                    this.database.exec('ROLLBACK');
                } catch {
                    // 回滚本身失败时不覆盖原始异常。
                }
            }
            throw error;
        }
    }

    get(commandId: string): JournalCommand | null {
        const row = this.database
            .prepare('SELECT envelope,phase,result FROM commands WHERE id=?')
            .get(commandId);
        return row
            ? {
                  command: JSON.parse(String(row.envelope)),
                  phase: String(row.phase) as JournalCommand['phase'],
                  ...(row.result ? { result: JSON.parse(String(row.result)) } : {}),
              }
            : null;
    }

    accept(value: ManagedCommand): { fresh: boolean; record: JournalCommand } {
        const command = validateCommand(value);
        return this.transaction(() => {
            const previous = this.get(command.commandId);
            if (previous) {
                if (previous.command.requestHash !== command.requestHash) {
                    throw new Error('同一指令标识的内容摘要冲突');
                }
                return { fresh: false, record: previous };
            }
            this.database
                .prepare(
                    "INSERT INTO commands(id,request_hash,envelope,phase) VALUES (?,?,?,'accepted')",
                )
                .run(command.commandId, command.requestHash, JSON.stringify(command));
            const created = this.get(command.commandId);
            if (!created) throw new Error('指令写入本地日志后无法读回');
            return { fresh: true, record: created };
        });
    }

    markExecuting(commandId: string): void {
        const result = this.database
            .prepare("UPDATE commands SET phase='executing' WHERE id=? AND phase='accepted'")
            .run(commandId);
        if (result.changes !== 1) throw new Error('指令尚未受理或已经执行，拒绝重复启动');
    }

    awaitingAcknowledgement(): ManagedCommand[] {
        return this.database
            .prepare("SELECT envelope FROM commands WHERE phase='accepted'")
            .all()
            .map((row) => validateCommand(JSON.parse(String(row.envelope))))
            .filter((command) => command.scheduledAudit || command.operation === 'audit-self-test');
    }

    settleBeforeExecution(commandId: string, result: ManagedResult): void {
        this.database
            .prepare(
                "UPDATE commands SET phase='completed',result=? WHERE id=? AND phase='accepted'",
            )
            .run(JSON.stringify(result), commandId);
    }

    /** 中央 `/ack` 明确拒收或撤回尚未进入执行态的指令时移除残留 `accepted` 占位，防止永久死锁 `localBlockers`。 */
    discardAccepted(commandId: string): void {
        this.transaction(() => {
            const row = this.database
                .prepare("SELECT sequence FROM commands WHERE id=? AND phase='accepted'")
                .get(commandId);
            if (!row || Number(row.sequence) !== 0) return;
            this.database
                .prepare("DELETE FROM commands WHERE id=? AND phase='accepted'")
                .run(commandId);
            this.database.prepare('DELETE FROM checkpoints WHERE command_id=?').run(commandId);
        });
    }

    interrupted(): JournalCommand[] {
        return this.database
            .prepare("SELECT id FROM commands WHERE phase='executing'")
            .all()
            .flatMap((row) => {
                const record = this.get(String(row.id));
                return record ? [record] : [];
            });
    }

    emit(
        commandId: string,
        type: NodeEvent['type'],
        logs?: string[],
        result?: ManagedResult,
        auditTimeoutStopping?: true,
        stageMeta?: { stage?: ApprovalStage; stages?: ApprovalStageEntry[] },
    ): NodeEvent {
        return this.transaction(() => {
            const row = this.database
                .prepare('SELECT sequence FROM commands WHERE id=?')
                .get(commandId);
            if (!row) throw new Error('不能为未知指令写入事件');
            const sequence = Number(row.sequence) + 1;
            const event: NodeEvent = {
                commandId,
                sequence,
                type,
                ...(logs?.length ? { logs: logs.map((line) => line.slice(0, 4000)) } : {}),
                ...(stageMeta?.stage ? { stage: stageMeta.stage } : {}),
                ...(stageMeta?.stages?.length ? { stages: stageMeta.stages } : {}),
                ...(auditTimeoutStopping ? { auditTimeoutStopping } : {}),
                ...(result ? { result } : {}),
            };
            if (result) {
                const pending =
                    result.outcome.status === 'RECOVERY_REQUIRED' ||
                    ['pending', 'conflict', 'unknown'].includes(result.delivery.state);
                this.database
                    .prepare('UPDATE commands SET sequence=?,phase=?,result=? WHERE id=?')
                    .run(
                        sequence,
                        pending ? 'recovery_required' : 'completed',
                        JSON.stringify(result),
                        commandId,
                    );
            } else {
                this.database
                    .prepare('UPDATE commands SET sequence=? WHERE id=?')
                    .run(sequence, commandId);
            }
            this.database
                .prepare('INSERT INTO outbox VALUES (?,?,?)')
                .run(commandId, sequence, JSON.stringify(event));
            return event;
        });
    }

    pending(): NodeEvent[] {
        return this.database
            .prepare('SELECT event FROM outbox ORDER BY command_id,sequence LIMIT 100')
            .all()
            .map((row) => JSON.parse(String(row.event)));
    }

    hasPendingEvent(commandId: string, sequence: number): boolean {
        return (
            this.database
                .prepare('SELECT 1 FROM outbox WHERE command_id=? AND sequence=?')
                .get(commandId, sequence) !== undefined
        );
    }

    acknowledge(commandId: string, sequence: number): void {
        if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('事件确认序号无效');
        this.database
            .prepare('DELETE FROM outbox WHERE command_id=? AND sequence<=?')
            .run(commandId, sequence);
    }

    nextSnapshotSequence(projectId: string): number {
        return this.transaction(() => {
            const row = this.database
                .prepare('SELECT sequence FROM snapshots WHERE project_id=?')
                .get(projectId);
            const next = Number(row?.sequence ?? 0) + 1;
            this.database
                .prepare('INSERT OR REPLACE INTO snapshots VALUES (?,?)')
                .run(projectId, next);
            return next;
        });
    }

    checkpoint(commandId: string, data: Record<string, unknown>): void {
        this.database
            .prepare('INSERT OR REPLACE INTO checkpoints VALUES (?,?)')
            .run(commandId, JSON.stringify(data));
    }

    recoveryData(commandId: string): Record<string, unknown> | null {
        const row = this.database
            .prepare('SELECT data FROM checkpoints WHERE command_id=?')
            .get(commandId);
        return row ? JSON.parse(String(row.data)) : null;
    }

    bindWorkspace(workspaceId: string, identity: string): void {
        const saved = this.database
            .prepare('SELECT identity FROM workspaces WHERE workspace_id=?')
            .get(workspaceId);
        if (saved && saved.identity !== identity) {
            throw new Error('同一 workspaceId 不能指向不同工作副本或目标');
        }
        this.database
            .prepare('INSERT OR IGNORE INTO workspaces VALUES (?,?)')
            .run(workspaceId, identity);
    }

    close(): void {
        if (!this.closed) {
            this.database.close();
            this.closed = true;
        }
    }

    /** recovery-clear 核验通过后同步收束节点日志中同项目可安全清除的 recovery_required 记录，避免残留永久 localBlockers。 */
    settleProjectRecoveryCleared(projectId: string, exceptCommandId: string): number {
        return this.transaction(() => {
            const rows = this.database
                .prepare(
                    "SELECT id, result FROM commands WHERE phase='recovery_required' AND json_extract(envelope,'$.projectId')=? AND id!=?",
                )
                .all(projectId, exceptCommandId);
            let settled = 0;
            for (const row of rows) {
                const prevResult =
                    typeof row.result === 'string' && row.result
                        ? (JSON.parse(row.result) as ManagedResult)
                        : undefined;
                if (!canClearRecoveryResult(prevResult)) continue;
                this.database
                    .prepare("UPDATE commands SET phase='completed' WHERE id=?")
                    .run(String(row.id));
                settled += 1;
            }
            return settled;
        });
    }

    /** audit-finalize 成功落地提交后，同步收束同项目原处于 recovery_required 的中断 audit 指令。 */
    settleProjectAuditFinalized(projectId: string, exceptCommandId: string): number {
        return this.transaction(() => {
            const res = this.database
                .prepare(
                    "UPDATE commands SET phase='completed' WHERE phase='recovery_required' AND json_extract(envelope,'$.projectId')=? AND json_extract(envelope,'$.operation')='audit' AND id!=?",
                )
                .run(projectId, exceptCommandId);
            return Number(res.changes ?? 0);
        });
    }

    hasUnsettled(): boolean {
        return Boolean(
            this.database
                .prepare("SELECT 1 FROM commands WHERE phase!='completed' LIMIT 1")
                .get() || this.database.prepare('SELECT 1 FROM outbox LIMIT 1').get(),
        );
    }

    unsettled(): { commands: PendingCommandSummary[]; events: UnconfirmedEvents[] } {
        const commands = this.database
            .prepare(`SELECT id, phase, json_extract(envelope,'$.projectId') AS projectId,
            json_extract(envelope,'$.operation') AS operation,
            COALESCE(json_extract(result,'$.outcome.detail'),json_extract(result,'$.outcome.message'),json_extract(result,'$.delivery.reason')) AS detail
            FROM commands WHERE phase!='completed' ORDER BY id`)
            .all()
            .map((row) => ({
                commandId: String(row.id),
                projectId: String(row.projectId),
                operation: String(row.operation),
                state: row.phase as PendingCommandSummary['state'],
                ...(typeof row.detail === 'string' ? { detail: row.detail.slice(0, 600) } : {}),
            }));
        const events = this.database
            .prepare(`SELECT o.command_id, COUNT(*) AS count, MIN(o.sequence) AS first, MAX(o.sequence) AS last,
            json_extract(c.envelope,'$.projectId') AS projectId, json_extract(c.envelope,'$.operation') AS operation
            FROM outbox o LEFT JOIN commands c ON c.id=o.command_id GROUP BY o.command_id ORDER BY o.command_id`)
            .all()
            .map((row) => ({
                commandId: String(row.command_id),
                count: Number(row.count),
                first: Number(row.first),
                last: Number(row.last),
                ...(typeof row.projectId === 'string' ? { projectId: row.projectId } : {}),
                ...(typeof row.operation === 'string' ? { operation: row.operation } : {}),
            }));
        return { commands, events };
    }
}
