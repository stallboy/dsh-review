import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
    entityId,
    PROTOCOL_VERSION,
    textValue,
    type NodeRecord,
    type NodeRegistration,
    type PendingCommandSummary,
    type ProjectRecord,
} from '@dsh-review/protocol';
import { digest, passwordHash, passwordMatches, passwordMatchesAsync, secret } from './auth.js';

export class CentralError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly details?: unknown,
    ) {
        super(message);
    }
}

export interface User {
    userId: string;
    username: string;
    reviewIdentity: string;
}

export type Row = Record<string, unknown>;

export function rowStr(row: Row, key: string): string {
    return String(row[key] ?? '');
}

export function rowOptStr(row: Row, key: string): string | null {
    const value = row[key];
    return typeof value === 'string' ? value : null;
}

export function rowNum(row: Row, key: string): number {
    return Number(row[key] ?? 0);
}

const SCHEMA_VERSION = 2;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const NODE_ONLINE_TTL_MS = 30_000;

const withoutAcknowledgedAuditTimeout = `NOT EXISTS (
    SELECT 1 FROM events WHERE events.command_id=commands.command_id AND events.sequence<=commands.last_event
    AND json_extract(events.payload,'$.event.auditTimeoutStopping')=1)`;

export class CentralDatabase {
    readonly sql: DatabaseSync;
    readonly clock: () => Date;
    readonly centralId: string;
    private closed = false;
    private savepointDepth = 0;

    constructor(
        readonly dataDir: string,
        clock: () => Date = () => new Date(),
    ) {
        this.clock = clock;
        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        this.sql = new DatabaseSync(path.join(dataDir, 'central.sqlite'));
        this.sql.exec(`
            PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS users (user_id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
                review_identity TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users,
                csrf TEXT NOT NULL, expires_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS nodes (node_id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
                enabled INTEGER NOT NULL DEFAULT 1, registration TEXT, instance_id TEXT, last_seen_at TEXT,
                admission_paused INTEGER NOT NULL DEFAULT 0, workspace_issues TEXT NOT NULL DEFAULT '{}',
                supports_scheduled_audit_notes INTEGER);
            CREATE TABLE IF NOT EXISTS projects (project_id TEXT PRIMARY KEY, name TEXT NOT NULL,
                node_id TEXT NOT NULL REFERENCES nodes, workspace_id TEXT NOT NULL, binding_generation INTEGER NOT NULL DEFAULT 1,
                config_revision INTEGER NOT NULL DEFAULT 1, vcs_type TEXT NOT NULL, target TEXT NOT NULL,
                execution_config_hash TEXT, enabled INTEGER NOT NULL DEFAULT 1, UNIQUE(node_id,workspace_id));
            CREATE TABLE IF NOT EXISTS commands (command_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects,
                node_id TEXT NOT NULL REFERENCES nodes, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
                envelope TEXT NOT NULL, state TEXT NOT NULL, cancel_requested INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL, result TEXT,
                last_event INTEGER NOT NULL DEFAULT 0, logs_total INTEGER NOT NULL DEFAULT 0,
                recovery_requested INTEGER NOT NULL DEFAULT 0, stage TEXT, stages TEXT, UNIQUE(project_id,idempotency_key));
            CREATE TABLE IF NOT EXISTS audit_plans (project_id TEXT NOT NULL REFERENCES projects, plan_id TEXT NOT NULL,
                name TEXT NOT NULL, enabled INTEGER NOT NULL, start_time TEXT NOT NULL, time_zone TEXT NOT NULL,
                recurrence TEXT NOT NULL, note TEXT NOT NULL, audit_mode TEXT NOT NULL DEFAULT 'economy', auto_fix INTEGER NOT NULL DEFAULT 0, effective_at TEXT NOT NULL,
                review_identity TEXT NOT NULL, last_missed_at TEXT, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (project_id,plan_id));
            CREATE TABLE IF NOT EXISTS audit_plan_creations (project_id TEXT NOT NULL REFERENCES projects,
                request_key TEXT NOT NULL, request_hash TEXT NOT NULL, plan_id TEXT NOT NULL, PRIMARY KEY (project_id,request_key));
            CREATE TABLE IF NOT EXISTS events (command_id TEXT NOT NULL REFERENCES commands, sequence INTEGER NOT NULL,
                payload TEXT NOT NULL, PRIMARY KEY(command_id,sequence));
            CREATE TABLE IF NOT EXISTS logs (command_id TEXT NOT NULL REFERENCES commands, offset INTEGER NOT NULL,
                line TEXT NOT NULL, PRIMARY KEY(command_id,offset));
            CREATE TABLE IF NOT EXISTS snapshots (project_id TEXT PRIMARY KEY REFERENCES projects,
                binding_generation INTEGER NOT NULL, sequence INTEGER NOT NULL, vcs_snapshot TEXT NOT NULL, payload TEXT NOT NULL,
                received_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS queries (query_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects,
                cache_key TEXT NOT NULL UNIQUE, envelope TEXT NOT NULL, state TEXT NOT NULL, result TEXT);
            CREATE TABLE IF NOT EXISTS artifacts (hash TEXT PRIMARY KEY, size INTEGER NOT NULL);
        `);
        this.migrateSchema();
        this.sql
            .prepare("INSERT OR IGNORE INTO metadata(key,value) VALUES ('central_id',?)")
            .run(randomUUID());
        this.centralId = rowStr(
            this.sql.prepare("SELECT value FROM metadata WHERE key='central_id'").get() as Row,
            'value',
        );
    }

    /** PRAGMA user_version 驱动的幂等事务迁移：兼容 user_version=0 老库探测升级，并补齐二级索引。 */
    private migrateSchema(): void {
        const versionRow = this.sql.prepare('PRAGMA user_version').get() as Row | undefined;
        const currentVersion = versionRow ? rowNum(versionRow, 'user_version') : 0;
        if (currentVersion >= SCHEMA_VERSION) return;

        this.transaction(() => {
            if (currentVersion < 1) {
                const columns = new Set(
                    (this.sql.prepare('PRAGMA table_info(commands)').all() as Row[]).map((col) =>
                        rowStr(col, 'name'),
                    ),
                );
                if (!columns.has('stage'))
                    this.sql.exec('ALTER TABLE commands ADD COLUMN stage TEXT');
                if (!columns.has('stages'))
                    this.sql.exec('ALTER TABLE commands ADD COLUMN stages TEXT');

                const nodeColumns = new Set(
                    (this.sql.prepare('PRAGMA table_info(nodes)').all() as Row[]).map((col) =>
                        rowStr(col, 'name'),
                    ),
                );
                if (!nodeColumns.has('supports_scheduled_audit_notes')) {
                    this.sql.exec(
                        'ALTER TABLE nodes ADD COLUMN supports_scheduled_audit_notes INTEGER',
                    );
                }

                const planColumns = new Set(
                    (this.sql.prepare('PRAGMA table_info(audit_plans)').all() as Row[]).map((col) =>
                        rowStr(col, 'name'),
                    ),
                );
                if (!planColumns.has('audit_mode')) {
                    this.sql.exec(
                        "ALTER TABLE audit_plans ADD COLUMN audit_mode TEXT NOT NULL DEFAULT 'economy'",
                    );
                }

                const indexRow = this.sql
                    .prepare(
                        "SELECT sql FROM sqlite_master WHERE type='index' AND name='one_project_writer'",
                    )
                    .get() as Row | undefined;
                const indexSql = indexRow ? rowStr(indexRow, 'sql') : '';
                if (
                    indexRow &&
                    (!indexSql.includes('recovery-clear') || !indexSql.includes('audit-finalize'))
                ) {
                    this.sql.exec('DROP INDEX IF EXISTS one_project_writer');
                }

                const clearIndexRow = this.sql
                    .prepare(
                        "SELECT sql FROM sqlite_master WHERE type='index' AND name='one_project_recovery_clear'",
                    )
                    .get() as Row | undefined;
                const clearIndexSql = clearIndexRow ? rowStr(clearIndexRow, 'sql') : '';
                if (
                    clearIndexRow &&
                    (!clearIndexSql.includes('recovery_required') ||
                        !clearIndexSql.includes('audit-finalize'))
                ) {
                    this.sql.exec('DROP INDEX IF EXISTS one_project_recovery_clear');
                }

                this.sql.exec(`
                    CREATE UNIQUE INDEX IF NOT EXISTS one_project_writer
                        ON commands(project_id)
                        WHERE state!='completed' AND json_extract(envelope,'$.operation') NOT IN ('recovery-clear','audit-finalize');
                    CREATE UNIQUE INDEX IF NOT EXISTS one_project_recovery_clear
                        ON commands(project_id)
                        WHERE state NOT IN ('completed','recovery_required') AND json_extract(envelope,'$.operation') IN ('recovery-clear','audit-finalize');
                    CREATE INDEX IF NOT EXISTS idx_commands_node_state
                        ON commands(node_id, state, created_at);
                    CREATE INDEX IF NOT EXISTS idx_commands_project_created
                        ON commands(project_id, created_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_commands_created
                        ON commands(created_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_queries_project_state
                        ON queries(project_id, state);
                    CREATE INDEX IF NOT EXISTS idx_sessions_expires
                        ON sessions(expires_at);
                `);
            }
            if (currentVersion < 2) {
                const planColumns = new Set(
                    (this.sql.prepare('PRAGMA table_info(audit_plans)').all() as Row[]).map((col) =>
                        rowStr(col, 'name'),
                    ),
                );
                if (!planColumns.has('auto_fix')) {
                    this.sql.exec(
                        'ALTER TABLE audit_plans ADD COLUMN auto_fix INTEGER NOT NULL DEFAULT 0',
                    );
                }
            }
            this.sql.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        });
    }

    now(): string {
        return this.clock().toISOString();
    }

    /** 支持 SAVEPOINT 嵌套的安全事务封装：仅在事务已成功开启后回滚，绝不吞掉原始异常（如 SQLITE_BUSY）。 */
    transaction<T>(task: () => T): T {
        const depth = this.savepointDepth;
        const savepoint = `sp_${depth}`;
        let begun = false;
        if (depth === 0) {
            this.sql.exec('BEGIN IMMEDIATE');
            begun = true;
        } else {
            this.sql.exec(`SAVEPOINT ${savepoint}`);
            begun = true;
        }
        this.savepointDepth = depth + 1;
        try {
            const result = task();
            if (depth === 0) {
                this.sql.exec('COMMIT');
            } else {
                this.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
            }
            return result;
        } catch (error) {
            if (begun) {
                try {
                    if (depth === 0) {
                        this.sql.exec('ROLLBACK');
                    } else {
                        this.sql.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
                        this.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
                    }
                } catch {
                    // 回滚失败时不覆盖触发回滚的原始异常。
                }
            }
            throw error;
        } finally {
            this.savepointDepth = depth;
        }
    }

    createUser(input: { username: string; password: string; reviewIdentity: string }): User {
        textValue(input.username, 'username', 80);
        textValue(input.reviewIdentity, 'reviewIdentity', 160);
        if (
            typeof input.password !== 'string' ||
            input.password.length < 12 ||
            input.password.length > 256
        ) {
            throw new CentralError(422, 'bad_request', '密码长度须为 12 至 256 个字符');
        }
        const { salt, hash } = passwordHash(input.password);
        const user = {
            userId: randomUUID(),
            username: input.username,
            reviewIdentity: input.reviewIdentity,
        };
        this.sql
            .prepare('INSERT INTO users VALUES (?,?,?,?,?)')
            .run(user.userId, user.username, user.reviewIdentity, salt, hash);
        return user;
    }

    private readUserAuthRow(username: string): {
        row: Row | undefined;
        salt: string;
        hash: string;
    } {
        const row = this.sql.prepare('SELECT * FROM users WHERE username=?').get(username) as
            | Row
            | undefined;
        return {
            row,
            salt: row ? rowStr(row, 'salt') : 'missing-user',
            hash: row ? rowStr(row, 'password_hash') : '00'.repeat(64),
        };
    }

    private userFromRow(row: Row): User {
        return {
            userId: rowStr(row, 'user_id'),
            username: rowStr(row, 'username'),
            reviewIdentity: rowStr(row, 'review_identity'),
        };
    }

    authenticateUser(username: string, password: string): User {
        if (typeof password !== 'string' || password.length > 256) {
            throw new CentralError(401, 'unauthorized', '账号或密码错误');
        }
        const { row, salt, hash } = this.readUserAuthRow(username);
        const matches = passwordMatches(password, salt, hash);
        if (!row || !matches) throw new CentralError(401, 'unauthorized', '账号或密码错误');
        return this.userFromRow(row);
    }

    /** 异步身份核验：专供 HTTP 登录路由使用，避免 scrypt 同步阻塞事件循环。 */
    async authenticateUserAsync(username: string, password: string): Promise<User> {
        if (typeof password !== 'string' || password.length > 256) {
            throw new CentralError(401, 'unauthorized', '账号或密码错误');
        }
        const { row, salt, hash } = this.readUserAuthRow(username);
        const matches = await passwordMatchesAsync(password, salt, hash);
        if (!row || !matches) throw new CentralError(401, 'unauthorized', '账号或密码错误');
        return this.userFromRow(row);
    }

    private createSessionForUser(user: User): { user: User; token: string; csrfToken: string } {
        const token = secret();
        const csrfToken = secret();
        this.transaction(() => {
            this.sql.prepare('DELETE FROM sessions WHERE expires_at<=?').run(this.now());
            this.sql
                .prepare('INSERT INTO sessions VALUES (?,?,?,?)')
                .run(
                    digest(token),
                    user.userId,
                    csrfToken,
                    new Date(this.clock().getTime() + SESSION_TTL_MS).toISOString(),
                );
        });
        return { user, token, csrfToken };
    }

    login(username: string, password: string): { user: User; token: string; csrfToken: string } {
        const user = this.authenticateUser(username, password);
        return this.createSessionForUser(user);
    }

    async loginAsync(
        username: string,
        password: string,
    ): Promise<{ user: User; token: string; csrfToken: string }> {
        const user = await this.authenticateUserAsync(username, password);
        return this.createSessionForUser(user);
    }

    session(token: string): { user: User; csrfToken: string } {
        const row = this.sql
            .prepare(`SELECT users.*,sessions.csrf FROM sessions JOIN users USING(user_id)
            WHERE token_hash=? AND expires_at>?`)
            .get(digest(token), this.now()) as Row | undefined;
        if (!row) throw new CentralError(401, 'unauthorized', '请先登录');
        return {
            user: this.userFromRow(row),
            csrfToken: rowStr(row, 'csrf'),
        };
    }

    logout(token: string): void {
        this.sql.prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(token));
    }

    listReviewUsers(): Array<{ reviewIdentity: string }> {
        const rows = this.sql
            .prepare('SELECT review_identity FROM users ORDER BY review_identity ASC')
            .all() as Row[];
        return rows.map((row) => ({ reviewIdentity: rowStr(row, 'review_identity') }));
    }

    hasReviewIdentity(reviewIdentity: string): boolean {
        return Boolean(
            this.sql
                .prepare('SELECT 1 FROM users WHERE review_identity=? LIMIT 1')
                .get(reviewIdentity),
        );
    }

    createNode(name: string): { nodeId: string; token: string } {
        textValue(name, 'name', 160);
        const nodeId = randomUUID();
        const token = secret();
        this.sql
            .prepare('INSERT INTO nodes(node_id,name,token_hash) VALUES (?,?,?)')
            .run(nodeId, name, digest(token));
        return { nodeId, token };
    }

    initializeOwned(input: {
        reviewIdentity: string;
        password: string;
        node?: { nodeId: string; token: string };
    }): { user: User; node: { nodeId: string; token: string } } {
        textValue(input.reviewIdentity, 'reviewIdentity', 160);
        textValue(input.password, 'password', 256);
        return this.transaction(() => {
            const existing = this.sql.prepare("SELECT * FROM users WHERE username='local'").get() as
                | Row
                | undefined;
            if (
                existing &&
                (rowStr(existing, 'review_identity') !== input.reviewIdentity ||
                    !passwordMatches(
                        input.password,
                        rowStr(existing, 'salt'),
                        rowStr(existing, 'password_hash'),
                    ))
            ) {
                throw new CentralError(401, 'identity_mismatch', '本机账号凭据或审核身份不一致');
            }
            const user = existing
                ? this.userFromRow(existing)
                : this.createUser({
                      username: 'local',
                      password: input.password,
                      reviewIdentity: input.reviewIdentity,
                  });
            if (input.node && this.nodeIdentity(input.node.token) !== input.node.nodeId) {
                throw new CentralError(401, 'identity_mismatch', '本机节点身份不一致');
            }
            return { user, node: input.node ?? this.createNode('本机插件节点') };
        });
    }

    nodeIdentity(token: string): string {
        const row = this.sql
            .prepare('SELECT node_id FROM nodes WHERE token_hash=? AND enabled=1')
            .get(digest(token)) as Row | undefined;
        if (!row) throw new CentralError(401, 'unauthorized', '节点凭据无效');
        return rowStr(row, 'node_id');
    }

    private nodeFromRow(row: Row): NodeRecord {
        const registrationRaw = rowOptStr(row, 'registration');
        const registration: NodeRegistration = registrationRaw
            ? (JSON.parse(registrationRaw) as NodeRegistration)
            : {
                  protocolVersion: 0,
                  instanceId: '',
                  pluginVersion: '',
                  dshVersion: '',
                  platform: '',
                  workspaces: [],
              };
        const lastSeenAt = rowOptStr(row, 'last_seen_at');
        return {
            ...registration,
            nodeId: rowStr(row, 'node_id'),
            name: rowStr(row, 'name'),
            enabled: Boolean(row.enabled),
            lastSeenAt,
            compatible: registration.protocolVersion === PROTOCOL_VERSION,
            online: Boolean(
                row.enabled &&
                    !row.admission_paused &&
                    lastSeenAt &&
                    this.clock().getTime() - Date.parse(lastSeenAt) <= NODE_ONLINE_TTL_MS,
            ),
        };
    }

    private projectFromRow(row: Row): ProjectRecord {
        const execHash = rowOptStr(row, 'execution_config_hash');
        return {
            projectId: rowStr(row, 'project_id'),
            name: rowStr(row, 'name'),
            nodeId: rowStr(row, 'node_id'),
            workspaceId: rowStr(row, 'workspace_id'),
            bindingGeneration: rowNum(row, 'binding_generation'),
            projectConfigRevision: rowNum(row, 'config_revision'),
            vcsType: rowStr(row, 'vcs_type') as ProjectRecord['vcsType'],
            target: rowStr(row, 'target'),
            enabled: Boolean(row.enabled),
            ...(execHash ? { executionConfigHash: execHash } : {}),
        };
    }

    getNode(nodeId: string): NodeRecord {
        const row = this.sql.prepare('SELECT * FROM nodes WHERE node_id=?').get(nodeId) as
            | Row
            | undefined;
        if (!row) throw new CentralError(404, 'not_found', '节点不存在');
        return this.nodeFromRow(row);
    }

    workspaceIssues(nodeId: string): Record<string, string> {
        const row = this.sql
            .prepare('SELECT workspace_issues FROM nodes WHERE node_id=?')
            .get(nodeId) as Row | undefined;
        return JSON.parse(row ? rowStr(row, 'workspace_issues') || '{}' : '{}') as Record<
            string,
            string
        >;
    }

    setWorkspaceIssues(nodeId: string, issues: Record<string, string>): void {
        this.sql
            .prepare('UPDATE nodes SET workspace_issues=? WHERE node_id=?')
            .run(JSON.stringify(issues), nodeId);
    }

    setNodeScheduledAuditNotesSupport(nodeId: string, supported: boolean): void {
        this.sql
            .prepare('UPDATE nodes SET supports_scheduled_audit_notes=? WHERE node_id=?')
            .run(supported ? 1 : 0, nodeId);
    }

    nodeSupportsScheduledAuditNotes(nodeId: string): boolean | null {
        const row = this.sql
            .prepare('SELECT supports_scheduled_audit_notes FROM nodes WHERE node_id=?')
            .get(nodeId) as Row | undefined;
        if (
            !row ||
            row.supports_scheduled_audit_notes === null ||
            row.supports_scheduled_audit_notes === undefined
        ) {
            return null;
        }
        return Boolean(row.supports_scheduled_audit_notes);
    }

    workspaceSupportsAuditAutoFix(nodeId: string, workspaceId: string): boolean {
        const node = this.getNode(nodeId);
        return node.workspaces.some(
            (workspace) =>
                workspace.workspaceId === workspaceId && workspace.supportsAuditAutoFix === true,
        );
    }

    listNodes(): NodeRecord[] {
        const rows = this.sql.prepare('SELECT * FROM nodes ORDER BY name,node_id').all() as Row[];
        return rows.map((row) => this.nodeFromRow(row));
    }

    isActiveNodeInstance(node: NodeRecord): boolean {
        return Boolean(
            node.enabled &&
                node.lastSeenAt &&
                this.clock().getTime() - Date.parse(node.lastSeenAt) <= NODE_ONLINE_TTL_MS,
        );
    }

    hasActiveNodeInstance(nodeId: string): boolean {
        return this.isActiveNodeInstance(this.getNode(nodeId));
    }

    registerNode(
        nodeId: string,
        registration: NodeRegistration,
        admissionPaused = false,
        workspaceIssues?: Record<string, string>,
    ): NodeRecord {
        return this.transaction(() => {
            const node = this.getNode(nodeId);
            if (this.isActiveNodeInstance(node) && node.instanceId !== registration.instanceId) {
                throw new CentralError(409, 'instance_conflict', '相同节点已有活动实例');
            }
            const now = this.now();
            for (const project of this.listProjects(nodeId)) {
                const workspace = registration.workspaces.find(
                    (value) => value.workspaceId === project.workspaceId,
                );
                if (!workspace) continue;
                if (workspace.vcsType !== project.vcsType || workspace.target !== project.target) {
                    throw new CentralError(
                        409,
                        'binding_mismatch',
                        '既有项目的工作副本目标不能变更',
                    );
                }
                if (workspace.executionConfigHash === project.executionConfigHash) continue;
                if (!workspace.executionConfigHash) {
                    throw new CentralError(
                        409,
                        'configuration_required',
                        '节点必须继续提供已登记的执行配置摘要',
                    );
                }
                if (!project.executionConfigHash) {
                    this.sql
                        .prepare(
                            "UPDATE commands SET cancel_requested=1,updated_at=? WHERE project_id=? AND state IN ('queued','dispatched')",
                        )
                        .run(now, project.projectId);
                    this.sql
                        .prepare(
                            `UPDATE commands SET state='recovery_required',updated_at=? WHERE project_id=? AND state IN ('accepted','executing') AND ${withoutAcknowledgedAuditTimeout}`,
                        )
                        .run(now, project.projectId);
                    this.sql
                        .prepare('UPDATE projects SET execution_config_hash=? WHERE project_id=?')
                        .run(workspace.executionConfigHash, project.projectId);
                    continue;
                }
                if (
                    this.sql
                        .prepare("SELECT 1 FROM commands WHERE project_id=? AND state!='completed'")
                        .get(project.projectId)
                ) {
                    throw new CentralError(409, 'project_busy', '项目有未决操作，不能更改执行配置');
                }
                this.sql
                    .prepare(
                        'UPDATE projects SET execution_config_hash=?,config_revision=config_revision+1 WHERE project_id=?',
                    )
                    .run(workspace.executionConfigHash ?? null, project.projectId);
            }
            if (workspaceIssues || node.instanceId !== registration.instanceId) {
                this.setWorkspaceIssues(nodeId, workspaceIssues ?? {});
            }
            if (node.instanceId && node.instanceId !== registration.instanceId) {
                this.sql
                    .prepare(
                        `UPDATE commands SET state='recovery_required',updated_at=? WHERE node_id=? AND state IN ('accepted','executing') AND ${withoutAcknowledgedAuditTimeout}`,
                    )
                    .run(now, nodeId);
            }
            const paused =
                node.instanceId === registration.instanceId
                    ? rowNum(
                          this.sql
                              .prepare('SELECT admission_paused FROM nodes WHERE node_id=?')
                              .get(nodeId) as Row,
                          'admission_paused',
                      )
                    : admissionPaused
                      ? 1
                      : 0;
            this.sql
                .prepare(
                    'UPDATE nodes SET registration=?,instance_id=?,last_seen_at=?,admission_paused=? WHERE node_id=?',
                )
                .run(JSON.stringify(registration), registration.instanceId, now, paused, nodeId);
            return this.getNode(nodeId);
        });
    }

    touchNode(nodeId: string, instanceId: string): NodeRecord {
        const node = this.getNode(nodeId);
        if (!node.enabled || !instanceId || node.instanceId !== instanceId) {
            throw new CentralError(409, 'instance_conflict', '节点实例已失效，请重新核验');
        }
        this.sql.prepare('UPDATE nodes SET last_seen_at=? WHERE node_id=?').run(this.now(), nodeId);
        return this.getNode(nodeId);
    }

    revokeNode(nodeId: string): void {
        this.getNode(nodeId);
        this.sql.prepare('UPDATE nodes SET enabled=0 WHERE node_id=?').run(nodeId);
    }

    pendingNodeCommands(nodeId: string): number {
        return rowNum(
            this.sql
                .prepare(
                    "SELECT COUNT(*) AS count FROM commands WHERE node_id=? AND state!='completed'",
                )
                .get(nodeId) as Row,
            'count',
        );
    }

    pendingNodeCommandDetails(nodeId: string): PendingCommandSummary[] {
        const rows = this.sql
            .prepare(`SELECT command_id, project_id, state, json_extract(envelope,'$.operation') AS operation,
            COALESCE(json_extract(result,'$.outcome.detail'),json_extract(result,'$.outcome.message'),json_extract(result,'$.delivery.reason')) AS detail
            FROM commands WHERE node_id=? AND state!='completed' ORDER BY updated_at DESC, command_id LIMIT 30`)
            .all(nodeId);
        return rows.map((row) => ({
            commandId: String(row.command_id),
            projectId: String(row.project_id),
            operation: String(row.operation),
            state: row.state as PendingCommandSummary['state'],
            ...(typeof row.detail === 'string' ? { detail: row.detail.slice(0, 600) } : {}),
        }));
    }

    quiesceNode(nodeId: string, instanceId: string): void {
        this.transaction(() => {
            const node = this.getNode(nodeId);
            if (!node.enabled || !instanceId || node.instanceId !== instanceId) {
                throw new CentralError(409, 'instance_conflict', '节点实例已失效，请重新核验');
            }
            if (this.pendingNodeCommands(nodeId)) {
                throw new CentralError(409, 'node_busy', '节点有未决操作，不能暂停接入');
            }
            this.sql.prepare('UPDATE nodes SET admission_paused=1 WHERE node_id=?').run(nodeId);
        });
    }

    activateNode(nodeId: string, instanceId: string): void {
        this.transaction(() => {
            this.touchNode(nodeId, instanceId);
            this.sql.prepare('UPDATE nodes SET admission_paused=0 WHERE node_id=?').run(nodeId);
        });
    }

    disconnectNode(nodeId: string, instanceId: string): void {
        this.transaction(() => {
            const node = this.getNode(nodeId);
            if (!node.enabled || !instanceId || node.instanceId !== instanceId) {
                throw new CentralError(409, 'instance_conflict', '节点实例已失效，请重新核验');
            }
            this.sql
                .prepare('UPDATE nodes SET last_seen_at=NULL,admission_paused=1 WHERE node_id=?')
                .run(nodeId);
            this.sql
                .prepare(
                    `UPDATE commands SET state='recovery_required',updated_at=? WHERE node_id=? AND state IN ('accepted','executing') AND ${withoutAcknowledgedAuditTimeout}`,
                )
                .run(this.now(), nodeId);
        });
    }

    getProject(projectId: string): ProjectRecord {
        entityId(projectId, 'projectId');
        const row = this.sql.prepare('SELECT * FROM projects WHERE project_id=?').get(projectId) as
            | Row
            | undefined;
        if (!row) throw new CentralError(404, 'not_found', '项目不存在');
        return this.projectFromRow(row);
    }

    findNodeProjectByWorkspace(nodeId: string, workspaceId: string): ProjectRecord | undefined {
        const row = this.sql
            .prepare('SELECT * FROM projects WHERE node_id=? AND workspace_id=?')
            .get(nodeId, workspaceId) as Row | undefined;
        return row ? this.projectFromRow(row) : undefined;
    }

    listProjects(nodeId?: string): ProjectRecord[] {
        const rows = nodeId
            ? this.sql.prepare('SELECT * FROM projects WHERE node_id=? ORDER BY name').all(nodeId)
            : this.sql.prepare('SELECT * FROM projects ORDER BY name').all();
        return (rows as Row[]).map((row) => this.projectFromRow(row));
    }

    bindProject(input: { name: string; nodeId: string; workspaceId: string }): ProjectRecord {
        textValue(input.name, 'name', 160);
        return this.transaction(() => {
            const node = this.getNode(input.nodeId);
            const workspace = node.workspaces.find((w) => w.workspaceId === input.workspaceId);
            if (!workspace || !node.enabled || !node.compatible) {
                throw new CentralError(409, 'workspace_unavailable', '节点没有可绑定的工作副本');
            }
            const id = randomUUID();
            this.sql
                .prepare(
                    'INSERT INTO projects(project_id,name,node_id,workspace_id,vcs_type,target,execution_config_hash) VALUES (?,?,?,?,?,?,?)',
                )
                .run(
                    id,
                    input.name,
                    input.nodeId,
                    input.workspaceId,
                    workspace.vcsType,
                    workspace.target,
                    workspace.executionConfigHash ?? null,
                );
            return this.getProject(id);
        });
    }

    ensureNodeProject(
        nodeId: string,
        input: {
            instanceId: string;
            workspaceId: string;
            name: string;
            enabled: boolean;
            restore?: boolean;
        },
    ): ProjectRecord {
        entityId(input.workspaceId, 'workspaceId');
        textValue(input.name, 'name', 160);
        return this.transaction(() => {
            const node = this.touchNode(nodeId, input.instanceId);
            const project = this.findNodeProjectByWorkspace(nodeId, input.workspaceId);
            if (
                !node.compatible ||
                (!node.workspaces.some(
                    (workspace) => workspace.workspaceId === input.workspaceId,
                ) &&
                    (!project || input.enabled))
            ) {
                throw new CentralError(409, 'workspace_unavailable', '节点没有可绑定的工作副本');
            }
            if (project && input.restore) return project;
            if (project && project.name === input.name && project.enabled === input.enabled) {
                return project;
            }
            if (this.pendingNodeCommands(nodeId)) {
                throw new CentralError(409, 'project_busy', '节点有未决操作，不能更改项目接入');
            }
            if (project) {
                return this.updateProject(project.projectId, {
                    name: input.name,
                    enabled: input.enabled,
                });
            }
            if (!input.enabled) {
                throw new CentralError(409, 'workspace_unavailable', '首次接入的工作副本必须启用');
            }
            return this.bindProject({ nodeId, workspaceId: input.workspaceId, name: input.name });
        });
    }

    updateProject(projectId: string, input: { name?: string; enabled?: boolean }): ProjectRecord {
        return this.transaction(() => {
            this.getProject(projectId);
            if (
                this.sql
                    .prepare("SELECT 1 FROM commands WHERE project_id=? AND state!='completed'")
                    .get(projectId)
            ) {
                throw new CentralError(409, 'project_busy', '项目有未决操作，不能更改配置');
            }
            if (input.name !== undefined) {
                this.sql
                    .prepare('UPDATE projects SET name=? WHERE project_id=?')
                    .run(textValue(input.name, 'name', 160), projectId);
            }
            if (input.enabled !== undefined) {
                this.sql
                    .prepare('UPDATE projects SET enabled=? WHERE project_id=?')
                    .run(input.enabled ? 1 : 0, projectId);
            }
            return this.getProject(projectId);
        });
    }

    assertNodeProject(nodeId: string, projectId: string): ProjectRecord {
        const project = this.getProject(projectId);
        if (project.nodeId !== nodeId) throw new CentralError(403, 'forbidden', '项目不属于该节点');
        return project;
    }

    close(): void {
        if (!this.closed) {
            this.sql.close();
            this.closed = true;
        }
    }
}
