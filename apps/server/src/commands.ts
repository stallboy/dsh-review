import { randomUUID } from 'node:crypto';
import {
    canClearRecoveryResult,
    entityId,
    positiveInteger,
    ProtocolError,
    record,
    SCHEDULED_AUDIT_ACTOR,
    validateCommand,
    validateManagedResult,
    validateStageProgress,
    type Actor,
    type CommandRecord,
    type CommandStage,
    type CommandStageEntry,
    type JsonRecord,
    type ManagedResult,
    type NodeEvent,
    type NodeRecord,
    type ProjectRecord,
    type ProjectSnapshot,
    type ScheduledAudit,
    type TaskLogsResponse,
} from '@dsh-review/protocol';
import { digest, stableJson } from './auth.js';
import {
    type CentralDatabase,
    CentralError,
    rowNum,
    rowOptStr,
    rowStr,
    type Row,
    type User,
} from './database.js';
import type { AuditSchedules } from './audit-schedule.js';

function requiresAuditNotes(command: CommandRecord): boolean {
    return Boolean(command.scheduledAudit && command.payload.note);
}

function requiresAuditAutoFix(command: CommandRecord): boolean {
    return command.operation === 'audit' && command.payload.autoFix === true;
}

function commandFromRow(row: Row): CommandRecord {
    const resultRaw = rowOptStr(row, 'result');
    const stageRaw = rowOptStr(row, 'stage');
    const stagesRaw = rowOptStr(row, 'stages');
    return {
        ...(JSON.parse(rowStr(row, 'envelope')) as CommandRecord),
        state: rowStr(row, 'state') as CommandRecord['state'],
        cancelRequested: Boolean(row.cancel_requested),
        updatedAt: rowStr(row, 'updated_at'),
        ...(stageRaw ? { stage: stageRaw as CommandStage } : {}),
        ...(stagesRaw ? { stages: JSON.parse(stagesRaw) as CommandStageEntry[] } : {}),
        ...(resultRaw ? { result: JSON.parse(resultRaw) as ManagedResult } : {}),
    };
}

function supportsSelfTestOnNode(node: NodeRecord, project: ProjectRecord): boolean {
    return node.workspaces.some(
        (workspace) => workspace.workspaceId === project.workspaceId && workspace.auditSelfTest,
    );
}

function supportsAuditAutoFixOnNode(node: NodeRecord, project: ProjectRecord): boolean {
    return node.workspaces.some(
        (workspace) =>
            workspace.workspaceId === project.workspaceId &&
            workspace.supportsAuditAutoFix === true,
    );
}

export class Commands {
    constructor(
        private readonly database: CentralDatabase,
        private readonly schedules: AuditSchedules,
    ) {}

    get(commandId: string): CommandRecord {
        const row = this.database.sql
            .prepare('SELECT * FROM commands WHERE command_id=?')
            .get(commandId) as Row | undefined;
        if (!row) throw new CentralError(404, 'not_found', '任务不存在');
        return commandFromRow(row);
    }

    list(projectId?: string): CommandRecord[] {
        const rows = projectId
            ? (this.database.sql
                  .prepare(
                      'SELECT * FROM commands WHERE project_id=? ORDER BY created_at DESC LIMIT 200',
                  )
                  .all(projectId) as Row[])
            : (this.database.sql
                  .prepare('SELECT * FROM commands ORDER BY created_at DESC LIMIT 200')
                  .all() as Row[]);
        return rows.map(commandFromRow);
    }

    private finishUnsupportedSelfTest(commandId: string): CommandRecord {
        const result: ManagedResult = {
            outcome: {
                status: 'ABORTED',
                reason: 'STATE_CONFLICT',
                step: 'workspace',
                message: '执行节点已不支持审查流程自检',
            },
            delivery: { state: 'not_required' },
        };
        this.database.sql
            .prepare(
                "UPDATE commands SET state='completed',result=?,updated_at=? WHERE command_id=?",
            )
            .run(JSON.stringify(result), this.database.now(), commandId);
        return this.get(commandId);
    }

    create(projectId: string, input: JsonRecord, user: User, selfTest = false): CommandRecord {
        if (input.operation === 'audit-self-test' && !selfTest) {
            throw new ProtocolError('bad_request', '无效协议字段：operation');
        }
        const key = entityId(input.idempotencyKey, 'idempotencyKey');
        if ('scheduledAudit' in input) {
            throw new CentralError(422, 'bad_request', '定时审查标识由中央生成');
        }
        const requestHash = digest(
            stableJson({
                operation: input.operation,
                payload: input.payload,
                guard: input.guard,
                actor: user.userId,
            }),
        );
        const db = this.database;
        return db.transaction(() => {
            const project = db.getProject(projectId);
            const now = db.now();
            this.schedules.expire(now);
            const existing = db.sql
                .prepare('SELECT * FROM commands WHERE project_id=? AND idempotency_key=?')
                .get(projectId, key) as Row | undefined;
            if (existing) {
                if (rowStr(existing, 'request_hash') !== requestHash) {
                    throw new CentralError(409, 'idempotency_conflict', '同一幂等键已用于不同操作');
                }
                return commandFromRow(existing);
            }
            const allowFinalizeOnRecoveryAudit =
                input.operation === 'audit-finalize' &&
                this.schedules.canFinalizeDuringRecoveryAudit(projectId);
            if (
                this.schedules.blocksManual(
                    projectId,
                    input.operation === 'recovery-clear' || allowFinalizeOnRecoveryAudit,
                )
            ) {
                throw new CentralError(409, 'project_busy', '项目有未决操作');
            }
            const node = db.getNode(project.nodeId);
            if (!project.enabled || !node.online || !node.compatible) {
                throw new CentralError(503, 'node_unavailable', '执行节点离线、停用或协议不兼容');
            }
            const payload = record(input.payload, 'payload');
            const issues = db.workspaceIssues(node.nodeId);
            const issueMessage = Object.hasOwn(issues, project.workspaceId)
                ? issues[project.workspaceId]
                : undefined;
            if (issueMessage !== undefined) {
                throw new CentralError(503, 'workspace_unavailable', issueMessage);
            }
            if (input.operation === 'audit-self-test' && !supportsSelfTestOnNode(node, project)) {
                throw new CentralError(409, 'conflict', '节点尚未声明审查流程自检能力');
            }
            if (
                input.operation === 'audit' &&
                payload.autoFix === true &&
                !supportsAuditAutoFixOnNode(node, project)
            ) {
                throw new CentralError(
                    409,
                    'conflict',
                    '执行节点尚未声明支持审查后置自动修复（supportsAuditAutoFix），请升级节点后再启用',
                );
            }
            if (
                (input.operation === 'comments' || input.operation === 'comments-batch') &&
                payload.autoFix === true
            ) {
                throw new CentralError(
                    422,
                    'bad_request',
                    'comments/comments-batch 不支持 autoFix，请先提交评论，再单独发起 ai-fix',
                );
            }
            if (
                input.operation === 'takeover' &&
                'owner' in payload &&
                payload.owner !== undefined
            ) {
                if (typeof payload.owner !== 'string' || !payload.owner.trim()) {
                    throw new CentralError(
                        422,
                        'bad_request',
                        '转派目标负责人 owner 必须是非空字符串',
                    );
                }
                const targetOwner = payload.owner.trim();
                if (!db.hasReviewIdentity(targetOwner)) {
                    throw new CentralError(
                        422,
                        'bad_request',
                        `转派目标负责人 ${targetOwner} 不是有效的评审用户`,
                    );
                }
            }
            this.schedules.yieldToManual(projectId, now);
            return this.insert(
                project,
                key,
                input,
                { userId: user.userId, reviewIdentity: user.reviewIdentity },
                requestHash,
            );
        });
    }

    private insert(
        project: ProjectRecord,
        key: string,
        input: JsonRecord,
        actor: Actor,
        requestHash: string,
        scheduledAudit?: ScheduledAudit,
    ): CommandRecord {
        const db = this.database;
        const createdAt = db.now();
        const command = validateCommand({
            commandId: randomUUID(),
            requestHash,
            projectId: project.projectId,
            nodeId: project.nodeId,
            bindingGeneration: project.bindingGeneration,
            projectConfigRevision: project.projectConfigRevision,
            operation: input.operation,
            payload: input.payload,
            actor,
            ...(input.guard !== undefined ? { guard: input.guard } : {}),
            ...(scheduledAudit ? { scheduledAudit } : {}),
            createdAt,
        });
        db.sql
            .prepare(`INSERT INTO commands(command_id,project_id,node_id,idempotency_key,request_hash,envelope,state,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?)`)
            .run(
                command.commandId,
                project.projectId,
                project.nodeId,
                key,
                requestHash,
                JSON.stringify(command),
                'queued',
                createdAt,
                createdAt,
            );
        if (scheduledAudit) this.schedules.invalidateExpireCache();
        return this.get(command.commandId);
    }

    poll(
        nodeId: string,
        scheduledAuditWorkspaces: ReadonlySet<string>,
        supportsScheduledAuditNotes: boolean,
    ): {
        commands: CommandRecord[];
        cancellations: string[];
        recoveries: string[];
        recoveryOptions?: Record<string, { discardUnpublishedAudit?: boolean }>;
    } {
        const db = this.database;
        return db.transaction(() => {
            const node = db.getNode(nodeId);
            if (!node.compatible) return { commands: [], cancellations: [], recoveries: [] };
            db.setNodeScheduledAuditNotesSupport(nodeId, supportsScheduledAuditNotes);
            this.schedules.expire();
            const issues = db.workspaceIssues(nodeId);
            const nodeProjects = db.listProjects(nodeId);
            const projectById = new Map(
                nodeProjects.map((project) => [project.projectId, project]),
            );
            const projectOf = (projectId: string): ProjectRecord =>
                projectById.get(projectId) ?? db.getProject(projectId);
            const unavailable = (command: CommandRecord): boolean =>
                Object.hasOwn(issues, projectOf(command.projectId).workspaceId);

            const all = (
                db.sql
                    .prepare(
                        "SELECT * FROM commands WHERE node_id=? AND state!='completed' ORDER BY created_at",
                    )
                    .all(nodeId) as Row[]
            ).map(commandFromRow);

            // recovery_required 严格按项目隔离，绝不连坐同节点其他正常项目的手动写与定时审查；节点级串行仅约束活跃执行态。
            const recoveryProjects = new Set(
                all.filter((c) => c.state === 'recovery_required').map((c) => c.projectId),
            );
            const auditOnlyRecoveryProjects = new Set(
                [...recoveryProjects].filter((projectId) =>
                    all
                        .filter((c) => c.projectId === projectId && c.state === 'recovery_required')
                        .every((c) => c.operation === 'audit'),
                ),
            );
            const busyProjects = new Set(all.map((c) => c.projectId));
            const autoFixWorkspaces = new Set(
                node.workspaces
                    .filter((workspace) => workspace.supportsAuditAutoFix === true)
                    .map((workspace) => workspace.workspaceId),
            );
            const canDispatchScheduled = (command: CommandRecord): boolean =>
                !command.scheduledAudit ||
                (scheduledAuditWorkspaces.has(projectOf(command.projectId).workspaceId) &&
                    (supportsScheduledAuditNotes || !requiresAuditNotes(command)) &&
                    (!requiresAuditAutoFix(command) ||
                        autoFixWorkspaces.has(projectOf(command.projectId).workspaceId)));

            const relevant = all.filter((command) => {
                if (command.state === 'recovery_required') return false;
                if (command.state !== 'queued' && command.state !== 'dispatched') {
                    return command.state === 'accepted' || command.state === 'executing';
                }
                if (unavailable(command) && command.operation === 'audit-self-test') return false;
                if (!supportsScheduledAuditNotes && requiresAuditNotes(command)) {
                    this.schedules.skipUnsupportedNotes(command.commandId);
                    return false;
                }
                if (
                    command.scheduledAudit &&
                    requiresAuditAutoFix(command) &&
                    !autoFixWorkspaces.has(projectOf(command.projectId).workspaceId)
                ) {
                    this.schedules.skipUnsupportedAutoFix(command.commandId);
                    return false;
                }
                if (
                    command.operation === 'audit-self-test' &&
                    !supportsSelfTestOnNode(node, projectOf(command.projectId))
                ) {
                    this.finishUnsupportedSelfTest(command.commandId);
                    return false;
                }
                if (
                    recoveryProjects.has(command.projectId) &&
                    command.operation !== 'recovery-clear' &&
                    !(
                        command.operation === 'audit-finalize' &&
                        auditOnlyRecoveryProjects.has(command.projectId)
                    )
                ) {
                    return false;
                }
                // AC-CENTRAL-02 / AC-CENTRAL-SCHEDULE-01：工作区尚未声明支持定时审查时，暂不可派发的未受理定时指令不得阻塞同节点其他健康项目的到期定时派发。
                if (!canDispatchScheduled(command)) return false;
                return !unavailable(command);
            });

            if (!relevant.length && node.online) {
                const projectByWorkspace = new Map(
                    nodeProjects.map((project) => [project.workspaceId, project]),
                );
                const ready = new Set(
                    [...scheduledAuditWorkspaces].filter((workspaceId) => {
                        if (Object.hasOwn(issues, workspaceId)) return false;
                        const bound = projectByWorkspace.get(workspaceId);
                        return !bound || !busyProjects.has(bound.projectId);
                    }),
                );
                const due = this.schedules.due(
                    nodeId,
                    ready,
                    supportsScheduledAuditNotes,
                    autoFixWorkspaces,
                )[0];
                if (due) {
                    const { key, ...schedule } = due.slot;
                    const input = {
                        operation: 'audit',
                        payload: {
                            targetPath: '.',
                            note: due.note,
                            auditMode: due.auditMode,
                            ...(due.autoFix ? { autoFix: true } : {}),
                        },
                    };
                    const actor = {
                        userId: SCHEDULED_AUDIT_ACTOR,
                        reviewIdentity: due.reviewIdentity,
                    };
                    relevant.push(
                        this.insert(
                            due.project,
                            key,
                            input,
                            actor,
                            digest(stableJson({ ...input, actor, schedule })),
                            schedule,
                        ),
                    );
                }
            }

            const running = all.some((c) => c.state === 'accepted' || c.state === 'executing');
            const dispatchable = relevant.filter(canDispatchScheduled);
            const accepted = dispatchable.filter((c) => c.state === 'accepted');
            const waiting = dispatchable.filter(
                (c) => c.state === 'queued' || c.state === 'dispatched',
            );
            const next = waiting.find((c) => !c.scheduledAudit) ?? waiting[0];
            const commands = accepted.length ? accepted : !running && next ? [next] : [];
            const updateDispatched = db.sql.prepare(
                "UPDATE commands SET state='dispatched',updated_at=? WHERE command_id=?",
            );
            for (const command of commands) {
                if (command.state === 'accepted') continue;
                updateDispatched.run(db.now(), command.commandId);
                command.state = 'dispatched';
            }

            const recoveries = db.sql
                .prepare(
                    "SELECT command_id, recovery_requested FROM commands WHERE node_id=? AND state='recovery_required' AND recovery_requested>=1",
                )
                .all(nodeId) as Row[];
            const recoveryOptions: Record<string, { discardUnpublishedAudit?: boolean }> = {};
            for (const row of recoveries) {
                if (rowNum(row, 'recovery_requested') === 2) {
                    recoveryOptions[rowStr(row, 'command_id')] = { discardUnpublishedAudit: true };
                }
            }
            return {
                commands,
                cancellations: all.filter((c) => c.cancelRequested).map((c) => c.commandId),
                recoveries: recoveries.map((row) => rowStr(row, 'command_id')),
                ...(Object.keys(recoveryOptions).length > 0 ? { recoveryOptions } : {}),
            };
        });
    }

    acknowledge(
        nodeId: string,
        commandId: string,
        supportsScheduledAuditNotes: boolean,
    ): CommandRecord {
        const db = this.database;
        return db.transaction(() => {
            const now = db.now();
            this.schedules.expire(now);
            const command = this.get(commandId);
            this.authorize(
                nodeId,
                command,
                !(
                    command.state === 'completed' &&
                    (command.scheduledAudit || command.operation === 'audit-self-test')
                ),
            );
            if (!supportsScheduledAuditNotes && requiresAuditNotes(command)) {
                if (command.state === 'accepted') {
                    throw new CentralError(
                        409,
                        'audit_notes_unsupported',
                        '此任务已受理，请使用支持定时审查要求的节点继续处理',
                    );
                }
                if (command.state === 'queued' || command.state === 'dispatched') {
                    this.schedules.skipUnsupportedNotes(commandId);
                    return this.get(commandId);
                }
            }
            if (command.scheduledAudit && requiresAuditAutoFix(command)) {
                const nodeForAutoFix = db.getNode(nodeId);
                const projectForAutoFix = db.getProject(command.projectId);
                if (!supportsAuditAutoFixOnNode(nodeForAutoFix, projectForAutoFix)) {
                    if (command.state === 'accepted') {
                        throw new CentralError(
                            409,
                            'audit_auto_fix_unsupported',
                            '此任务已受理，请使用支持审查后置自动修复的节点继续处理',
                        );
                    }
                    if (command.state === 'queued' || command.state === 'dispatched') {
                        this.schedules.skipUnsupportedAutoFix(commandId);
                        return this.get(commandId);
                    }
                }
            }
            if (command.state === 'queued' || command.state === 'dispatched') {
                const node = db.getNode(nodeId);
                if (!node.compatible) {
                    throw new CentralError(
                        409,
                        'protocol_incompatible',
                        '节点协议不兼容，不能受理写指令',
                    );
                }
                const issues = db.workspaceIssues(nodeId);
                const project = db.getProject(command.projectId);
                if (Object.hasOwn(issues, project.workspaceId)) return command;
                if (
                    command.operation === 'audit-self-test' &&
                    !supportsSelfTestOnNode(node, project)
                ) {
                    return this.finishUnsupportedSelfTest(commandId);
                }
                // 节点级串行二次核验：若同节点已有其他活跃执行指令，拒绝迟到 ack 抢入并发执行。
                if (
                    db.sql
                        .prepare(
                            "SELECT 1 FROM commands WHERE node_id=? AND command_id!=? AND state IN ('accepted','executing') LIMIT 1",
                        )
                        .get(nodeId, commandId)
                ) {
                    return command;
                }
                if (
                    command.scheduledAudit &&
                    db.sql
                        .prepare(`SELECT projects.workspace_id,commands.state,commands.project_id FROM commands JOIN projects USING(project_id)
                        WHERE commands.node_id=? AND commands.state!='completed'
                        AND json_extract(envelope,'$.scheduledAudit') IS NULL`)
                        .all(nodeId)
                        .some((raw) => {
                            const row = raw as Row;
                            const state = rowStr(row, 'state');
                            // 其他项目的 recovery_required 不抢占健康项目的定时审查；仅本项目的 recovery_required 或节点上活跃手动任务会阻止受理。
                            if (state === 'recovery_required') {
                                return rowStr(row, 'project_id') === command.projectId;
                            }
                            return (
                                state === 'accepted' ||
                                state === 'executing' ||
                                !Object.hasOwn(issues, rowStr(row, 'workspace_id'))
                            );
                        })
                ) {
                    return command;
                }
                db.sql
                    .prepare(
                        "UPDATE commands SET state='accepted',updated_at=? WHERE command_id=? AND state IN ('queued','dispatched')",
                    )
                    .run(now, commandId);
            }
            return this.get(commandId);
        });
    }

    cancel(commandId: string): CommandRecord {
        return this.database.transaction(() => {
            const command = this.get(commandId);
            if (command.state !== 'completed') {
                this.database.sql
                    .prepare(
                        "UPDATE commands SET cancel_requested=1,updated_at=? WHERE command_id=? AND state!='completed'",
                    )
                    .run(this.database.now(), commandId);
            }
            return this.get(commandId);
        });
    }

    requestRecovery(
        commandId: string,
        confirmStopped: unknown,
        discardUnpublishedAudit = false,
    ): CommandRecord {
        return this.database.transaction(() => {
            const command = this.get(commandId);
            if (confirmStopped !== true || command.state !== 'recovery_required') {
                throw new CentralError(
                    409,
                    'recovery_confirmation_required',
                    '仅在确认执行器已停止后请求核验恢复',
                );
            }
            if (discardUnpublishedAudit && command.operation !== 'audit') {
                throw new CentralError(
                    422,
                    'bad_request',
                    'discardUnpublishedAudit 仅适用于处于 recovery_required 态的 audit 指令',
                );
            }
            if (discardUnpublishedAudit) {
                const snapRow = this.database.sql
                    .prepare('SELECT payload FROM snapshots WHERE project_id=?')
                    .get(command.projectId) as Row | undefined;
                if (snapRow) {
                    const snap = JSON.parse(rowStr(snapRow, 'payload')) as ProjectSnapshot;
                    if (snap.auditLease?.phase && snap.auditLease.phase !== 'auditing') {
                        throw new CentralError(
                            409,
                            'conflict',
                            '阶段一审查已提交并进入自动修复阶段，禁止清理审查目录；请执行收尾（audit-finalize）',
                        );
                    }
                }
            }
            const flag = discardUnpublishedAudit ? 2 : 1;
            const updated = this.database.sql
                .prepare(
                    "UPDATE commands SET recovery_requested=?,updated_at=? WHERE command_id=? AND state='recovery_required'",
                )
                .run(flag, this.database.now(), commandId);
            if (!updated.changes) {
                throw new CentralError(
                    409,
                    'recovery_confirmation_required',
                    '仅在确认执行器已停止后请求核验恢复',
                );
            }
            return this.get(commandId);
        });
    }

    private authorize(nodeId: string, command: CommandRecord, verifyBinding = true): void {
        if (command.nodeId !== nodeId) throw new CentralError(403, 'forbidden', '任务不属于该节点');
        if (!verifyBinding) return;
        const project = this.database.assertNodeProject(nodeId, command.projectId);
        if (
            project.bindingGeneration !== command.bindingGeneration ||
            project.projectConfigRevision !== command.projectConfigRevision
        ) {
            throw new CentralError(409, 'binding_mismatch', '任务绑定或配置已变化');
        }
    }

    event(nodeId: string, value: unknown): { commandId: string; acknowledged: number } {
        const event = record(value, 'event');
        const commandId = entityId(event.commandId, 'commandId');
        const sequence = positiveInteger(event.sequence, 'sequence');
        if (!['accepted', 'progress', 'result', 'recovery_required'].includes(String(event.type))) {
            throw new CentralError(422, 'bad_request', '事件类型无效');
        }
        if (
            event.logs !== undefined &&
            (!Array.isArray(event.logs) ||
                event.logs.length > 400 ||
                event.logs.some((line) => typeof line !== 'string' || line.length > 4000))
        ) {
            throw new CentralError(422, 'bad_request', '日志批次无效');
        }
        const db = this.database;
        return db.transaction(() => {
            const command = this.get(commandId);
            this.authorize(nodeId, command);
            validateStageProgress(event, command.operation);
            if (event.type === 'result') {
                if (event.result === undefined) {
                    throw new CentralError(422, 'bad_request', 'result 事件必须提供 result');
                }
                validateManagedResult(command.operation, event.result);
            } else if (event.type === 'recovery_required') {
                // 节点重启恢复握手会通过 recovery_required 事件携带 NODE_RESTARTED 诊断结果，但严禁借此夹带非 RECOVERY_REQUIRED 终态。
                if (event.result !== undefined) {
                    const validated = validateManagedResult(command.operation, event.result);
                    if (validated.outcome.status !== 'RECOVERY_REQUIRED') {
                        throw new CentralError(
                            422,
                            'bad_request',
                            'recovery_required 事件携带的 result 状态必须为 RECOVERY_REQUIRED',
                        );
                    }
                }
            } else if (event.result !== undefined) {
                throw new CentralError(
                    422,
                    'bad_request',
                    `${String(event.type)} 事件不允许携带 result`,
                );
            }
            if (
                event.auditTimeoutStopping !== undefined &&
                (event.auditTimeoutStopping !== true ||
                    event.type !== 'progress' ||
                    event.result !== undefined ||
                    !Array.isArray(event.logs) ||
                    !event.logs.length ||
                    command.operation !== 'audit' ||
                    command.scheduledAudit)
            ) {
                throw new CentralError(422, 'bad_request', '审查超时停止标记无效');
            }
            const current = db.sql
                .prepare('SELECT last_event FROM commands WHERE command_id=?')
                .get(commandId) as Row;
            const lastEvent = rowNum(current, 'last_event');
            const hash = digest(stableJson(event));
            const previous = db.sql
                .prepare('SELECT payload FROM events WHERE command_id=? AND sequence=?')
                .get(commandId, sequence) as Row | undefined;
            if (
                previous &&
                (JSON.parse(rowStr(previous, 'payload')) as { hash: string }).hash !== hash
            ) {
                throw new CentralError(409, 'event_conflict', '相同事件序号内容不一致');
            }
            if (sequence > lastEvent + 256) {
                throw new CentralError(409, 'event_gap', '事件缺口过大，请按确认序号重传');
            }
            if (!previous) {
                db.sql
                    .prepare('INSERT INTO events VALUES (?,?,?)')
                    .run(commandId, sequence, JSON.stringify({ hash, event }));
            }
            let next = lastEvent + 1;
            const selectEvent = db.sql.prepare(
                'SELECT payload FROM events WHERE command_id=? AND sequence=?',
            );
            const updateEvent = db.sql.prepare(
                'UPDATE events SET payload=? WHERE command_id=? AND sequence=?',
            );
            const updateLastEvent = db.sql.prepare(
                'UPDATE commands SET last_event=? WHERE command_id=?',
            );
            while (true) {
                const row = selectEvent.get(commandId, next) as Row | undefined;
                if (!row) break;
                const saved = JSON.parse(rowStr(row, 'payload')) as {
                    hash: string;
                    event: NodeEvent;
                };
                this.applyEvent(commandId, saved.event);
                delete saved.event.logs;
                updateEvent.run(JSON.stringify(saved), commandId, next);
                updateLastEvent.run(next, commandId);
                next++;
            }
            return { commandId, acknowledged: next - 1 };
        });
    }

    private applyEvent(commandId: string, event: NodeEvent): void {
        const db = this.database;
        const command = this.get(commandId);
        if (event.logs?.length) {
            const row = db.sql
                .prepare('SELECT logs_total FROM commands WHERE command_id=?')
                .get(commandId) as Row;
            let total = rowNum(row, 'logs_total');
            const insertLog = db.sql.prepare('INSERT INTO logs VALUES (?,?,?)');
            for (const line of event.logs) {
                insertLog.run(commandId, total++, line);
            }
            db.sql
                .prepare('UPDATE commands SET logs_total=? WHERE command_id=?')
                .run(total, commandId);
            db.sql
                .prepare('DELETE FROM logs WHERE command_id=? AND offset<?')
                .run(commandId, Math.max(0, total - 4000));
        }
        // 终态任务的阶段投影、结果与状态不可被迟到进度回写；日志与事件序号确认已在上方与调用方保留。
        if (command.state === 'completed') return;
        const updateStage = () => {
            if (event.stage === undefined && event.stages === undefined) return;
            db.sql
                .prepare(
                    'UPDATE commands SET stage=COALESCE(?,stage),stages=COALESCE(?,stages),updated_at=? WHERE command_id=?',
                )
                .run(
                    event.stage ?? null,
                    event.stages ? JSON.stringify(event.stages) : null,
                    db.now(),
                    commandId,
                );
        };
        if (event.result) {
            const existingResult = command.result;
            const before = existingResult?.outcome.commitRevision;
            if (before && event.result.outcome.commitRevision !== before) {
                throw new CentralError(409, 'commit_mismatch', '不能用另一提交替换原执行结果');
            }
            const proven =
                existingResult !== undefined &&
                (existingResult.outcome.status === 'COMMITTED' ||
                    (Boolean(before) && existingResult.outcome.status !== 'RECOVERY_REQUIRED'));
            if (proven && stableJson(existingResult.outcome) !== stableJson(event.result.outcome)) {
                throw new CentralError(
                    409,
                    'outcome_mismatch',
                    '已确认的业务提交结果不可被恢复回报覆盖',
                );
            }
            if (
                proven &&
                existingResult.delivery.state !== 'not_required' &&
                event.result.delivery.state === 'not_required'
            ) {
                throw new CentralError(
                    409,
                    'delivery_mismatch',
                    '已提交内容的远端交付义务不能被清除',
                );
            }
            updateStage();
            const unresolved =
                event.result.outcome.status === 'RECOVERY_REQUIRED' ||
                ['pending', 'conflict', 'unknown'].includes(event.result.delivery.state);
            db.sql
                .prepare(
                    'UPDATE commands SET state=?,result=?,updated_at=?,recovery_requested=0 WHERE command_id=?',
                )
                .run(
                    unresolved ? 'recovery_required' : 'completed',
                    JSON.stringify(event.result),
                    db.now(),
                    commandId,
                );
            // recovery-clear 经节点核验工作区干净并解除恢复阻塞后，仅收束有明确结果且无未完成/未证实远端交付提交的原 recovery_required 指令。
            if (
                command.operation === 'recovery-clear' &&
                !unresolved &&
                event.result.outcome.status === 'SUCCEEDED' &&
                event.result.outcome.cleared === true
            ) {
                const stuck = db.sql
                    .prepare(
                        "SELECT command_id,result FROM commands WHERE project_id=? AND state='recovery_required' AND command_id!=?",
                    )
                    .all(command.projectId, commandId) as Row[];
                const completeStmt = db.sql.prepare(
                    "UPDATE commands SET state='completed',updated_at=?,recovery_requested=0 WHERE command_id=?",
                );
                for (const item of stuck) {
                    const prevRaw = rowOptStr(item, 'result');
                    const prevResult = prevRaw ? (JSON.parse(prevRaw) as ManagedResult) : undefined;
                    if (!canClearRecoveryResult(prevResult)) continue;
                    completeStmt.run(db.now(), rowStr(item, 'command_id'));
                }
            }
            // audit-finalize 成功落地提交并完成远端交付后，同步收束同项目原处于 recovery_required 的中断 audit 指令。
            if (
                command.operation === 'audit-finalize' &&
                !unresolved &&
                (event.result.outcome.status === 'COMMITTED' ||
                    (event.result.outcome.status === 'VALIDATION_FAILED' &&
                        Boolean(event.result.outcome.commitRevision)))
            ) {
                const stuckAudits = db.sql
                    .prepare(
                        "SELECT command_id, envelope FROM commands WHERE project_id=? AND state='recovery_required' AND command_id!=?",
                    )
                    .all(command.projectId, commandId) as Row[];
                const completeStmt = db.sql.prepare(
                    "UPDATE commands SET state='completed',updated_at=?,recovery_requested=0 WHERE command_id=?",
                );
                for (const item of stuckAudits) {
                    const env = JSON.parse(rowStr(item, 'envelope')) as { operation?: unknown };
                    if (env.operation !== 'audit') continue;
                    completeStmt.run(db.now(), rowStr(item, 'command_id'));
                }
            }
        } else {
            if (command.state === 'recovery_required') {
                // 恢复态下普通迟到进度不得回退已落盘的阶段投影，仅远端交付重试（deliver 阶段）允许推进阶段显示。
                const isDeliverStageUpdate =
                    event.stage === 'deliver' ||
                    (event.stage === undefined &&
                        Boolean(event.stages?.some((entry) => entry.stage === 'deliver')));
                if (isDeliverStageUpdate) updateStage();
                return;
            }
            updateStage();
            // 非 result 事件状态单调保护：已进入 executing 的任务不得被迟到 accepted 事件回退。
            const nextState =
                event.type === 'recovery_required'
                    ? 'recovery_required'
                    : event.type === 'accepted'
                      ? command.state === 'executing'
                          ? 'executing'
                          : 'accepted'
                      : 'executing';
            db.sql
                .prepare('UPDATE commands SET state=?,updated_at=? WHERE command_id=?')
                .run(nextState, db.now(), commandId);
        }
    }

    /** 增量日志偏移口径与插件 /jobs/:id 保持完全一致。 */
    logs(commandId: string, since = 0): TaskLogsResponse {
        this.get(commandId);
        if (!Number.isSafeInteger(since) || since < 0) {
            throw new CentralError(422, 'bad_request', '日志偏移无效');
        }
        const row = this.database.sql
            .prepare('SELECT logs_total FROM commands WHERE command_id=?')
            .get(commandId) as Row;
        const end = rowNum(row, 'logs_total');
        const start = Math.max(0, end - 4000);
        const reset = since < start || since > end;
        const lines = this.database.sql
            .prepare('SELECT line FROM logs WHERE command_id=? AND offset>=? ORDER BY offset')
            .all(commandId, reset ? start : since) as Row[];
        return {
            log: lines.map((item) => rowStr(item, 'line')),
            logOffset: end,
            totalLogLines: end,
            earliestLogOffset: start,
            logResetRequired: reset,
        };
    }
}
