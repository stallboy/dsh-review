import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCentralApp } from '../apps/server/dist/app.js';
import { AuditSchedules } from '../apps/server/dist/audit-schedule.js';
import { Commands } from '../apps/server/dist/commands.js';
import { CentralDatabase } from '../apps/server/dist/database.js';
import { PROTOCOL_VERSION } from '../packages/protocol/dist/index.js';

test('M6 老库 user_version=0 幂等迁移至 user_version=2，补齐缺失列与 5 个二级索引且保留历史数据', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'central-legacy-migrate-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // 模拟历史老库（user_version=0）：缺 commands.stage/stages、nodes.supports_scheduled_audit_notes、audit_plans.audit_mode 与旧版 one_project_writer 索引。
    const legacy = new DatabaseSync(path.join(dir, 'central.sqlite'));
    legacy.exec(`
        PRAGMA foreign_keys=ON;
        CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE users (user_id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
            review_identity TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash TEXT NOT NULL);
        CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users,
            csrf TEXT NOT NULL, expires_at TEXT NOT NULL);
        CREATE TABLE nodes (node_id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
            enabled INTEGER NOT NULL DEFAULT 1, registration TEXT, instance_id TEXT, last_seen_at TEXT,
            admission_paused INTEGER NOT NULL DEFAULT 0, workspace_issues TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE projects (project_id TEXT PRIMARY KEY, name TEXT NOT NULL,
            node_id TEXT NOT NULL REFERENCES nodes, workspace_id TEXT NOT NULL, binding_generation INTEGER NOT NULL DEFAULT 1,
            config_revision INTEGER NOT NULL DEFAULT 1, vcs_type TEXT NOT NULL, target TEXT NOT NULL,
            execution_config_hash TEXT, enabled INTEGER NOT NULL DEFAULT 1, UNIQUE(node_id,workspace_id));
        CREATE TABLE commands (command_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects,
            node_id TEXT NOT NULL REFERENCES nodes, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
            envelope TEXT NOT NULL, state TEXT NOT NULL, cancel_requested INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, result TEXT,
            last_event INTEGER NOT NULL DEFAULT 0, logs_total INTEGER NOT NULL DEFAULT 0,
            recovery_requested INTEGER NOT NULL DEFAULT 0, UNIQUE(project_id,idempotency_key));
        CREATE TABLE audit_plans (project_id TEXT NOT NULL REFERENCES projects, plan_id TEXT NOT NULL,
            name TEXT NOT NULL, enabled INTEGER NOT NULL, start_time TEXT NOT NULL, time_zone TEXT NOT NULL,
            recurrence TEXT NOT NULL, note TEXT NOT NULL, effective_at TEXT NOT NULL,
            review_identity TEXT NOT NULL, last_missed_at TEXT, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (project_id,plan_id));
        CREATE TABLE audit_plan_creations (project_id TEXT NOT NULL REFERENCES projects,
            request_key TEXT NOT NULL, request_hash TEXT NOT NULL, plan_id TEXT NOT NULL, PRIMARY KEY (project_id,request_key));
        CREATE TABLE events (command_id TEXT NOT NULL REFERENCES commands, sequence INTEGER NOT NULL,
            payload TEXT NOT NULL, PRIMARY KEY(command_id,sequence));
        CREATE TABLE logs (command_id TEXT NOT NULL REFERENCES commands, offset INTEGER NOT NULL,
            line TEXT NOT NULL, PRIMARY KEY(command_id,offset));
        CREATE TABLE snapshots (project_id TEXT PRIMARY KEY REFERENCES projects,
            binding_generation INTEGER NOT NULL, sequence INTEGER NOT NULL, vcs_snapshot TEXT NOT NULL, payload TEXT NOT NULL,
            received_at TEXT NOT NULL);
        CREATE TABLE queries (query_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects,
            cache_key TEXT NOT NULL UNIQUE, envelope TEXT NOT NULL, state TEXT NOT NULL, result TEXT);
        CREATE TABLE artifacts (hash TEXT PRIMARY KEY, size INTEGER NOT NULL);
        CREATE UNIQUE INDEX one_project_writer ON commands(project_id) WHERE state!='completed';
        INSERT INTO metadata VALUES ('central_id', 'legacy-central-001');
        INSERT INTO nodes(node_id,name,token_hash) VALUES ('node-1','legacy-node','hash-1');
        INSERT INTO projects(project_id,name,node_id,workspace_id,vcs_type,target)
            VALUES ('proj-1','legacy-proj','node-1','ws-1','git','main');
        INSERT INTO audit_plans(project_id,plan_id,name,enabled,start_time,time_zone,recurrence,note,effective_at,review_identity)
            VALUES ('proj-1','plan-1','每日巡检',1,'09:00','UTC','{"kind":"daily"}','','2026-01-01T00:00:00.000Z','tester');
    `);
    legacy.close();

    const db = new CentralDatabase(dir);
    try {
        assert.equal(db.centralId, 'legacy-central-001');
        const version = db.sql.prepare('PRAGMA user_version').get();
        assert.equal(Number(version.user_version), 2);

        const commandCols = new Set(
            db.sql
                .prepare('PRAGMA table_info(commands)')
                .all()
                .map((c) => String(c.name)),
        );
        assert.ok(commandCols.has('stage'));
        assert.ok(commandCols.has('stages'));

        const nodeCols = new Set(
            db.sql
                .prepare('PRAGMA table_info(nodes)')
                .all()
                .map((c) => String(c.name)),
        );
        assert.ok(nodeCols.has('supports_scheduled_audit_notes'));

        const planCols = new Set(
            db.sql
                .prepare('PRAGMA table_info(audit_plans)')
                .all()
                .map((c) => String(c.name)),
        );
        assert.ok(planCols.has('audit_mode'));
        assert.ok(planCols.has('auto_fix'));

        const indexes = new Set(
            db.sql
                .prepare("SELECT name FROM sqlite_master WHERE type='index'")
                .all()
                .map((row) => String(row.name)),
        );
        for (const expectedIndex of [
            'one_project_writer',
            'one_project_recovery_clear',
            'idx_commands_node_state',
            'idx_commands_project_created',
            'idx_commands_created',
            'idx_queries_project_state',
            'idx_sessions_expires',
        ]) {
            assert.ok(indexes.has(expectedIndex), `缺少预期索引：${expectedIndex}`);
        }

        const writerSql = String(
            db.sql
                .prepare(
                    "SELECT sql FROM sqlite_master WHERE type='index' AND name='one_project_writer'",
                )
                .get().sql,
        );
        assert.ok(writerSql.includes('recovery-clear'));
        assert.ok(writerSql.includes('audit-finalize'));

        assert.equal(db.listProjects().length, 1);
        assert.equal(db.getProject('proj-1').name, 'legacy-proj');
        const planRow = db.sql
            .prepare("SELECT audit_mode, auto_fix FROM audit_plans WHERE plan_id='plan-1'")
            .get();
        assert.equal(planRow.audit_mode, 'economy');
        assert.equal(Number(planRow.auto_fix), 0);
    } finally {
        db.close();
    }

    // 幂等重开
    const reopened = new CentralDatabase(dir);
    try {
        assert.equal(reopened.centralId, 'legacy-central-001');
        assert.equal(Number(reopened.sql.prepare('PRAGMA user_version').get().user_version), 2);
    } finally {
        reopened.close();
    }
});

test('M6 SAVEPOINT 嵌套事务支持内层回滚而不破坏外层提交', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'central-savepoint-'));
    const db = new CentralDatabase(dir);
    t.after(async () => {
        db.close();
        await rm(dir, { recursive: true, force: true });
    });

    db.transaction(() => {
        db.sql.prepare("INSERT INTO metadata VALUES ('outer_key', 'ok')").run();
        assert.throws(() => {
            db.transaction(() => {
                db.sql.prepare("INSERT INTO metadata VALUES ('inner_key', 'rollback')").run();
                throw new Error('inner boom');
            });
        }, /inner boom/);
    });

    assert.equal(
        db.sql.prepare("SELECT value FROM metadata WHERE key='outer_key'").get()?.value,
        'ok',
    );
    assert.equal(
        db.sql.prepare("SELECT value FROM metadata WHERE key='inner_key'").get(),
        undefined,
    );
});

test('M6 定时计划当日改期撤回保留 lastRun（AC-CENTRAL-SCHEDULE-06）且允许当日新时间槽重新派发', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'central-reschedule-'));
    let now = new Date('2026-06-01T08:00:00.000Z');
    const db = new CentralDatabase(dir, () => now);
    t.after(async () => {
        db.close();
        await rm(dir, { recursive: true, force: true });
    });
    const schedules = new AuditSchedules(db);
    const commands = new Commands(db, schedules);

    const user = db.createUser({
        username: 'alice',
        password: 'password-123456',
        reviewIdentity: 'alice',
    });
    const { nodeId } = db.createNode('node-a');
    db.registerNode(nodeId, {
        protocolVersion: PROTOCOL_VERSION,
        instanceId: 'inst-1',
        pluginVersion: '0.3.0',
        dshVersion: '1.0.0',
        platform: 'win32',
        workspaces: [{ workspaceId: 'ws-1', label: 'repo', vcsType: 'git', target: 'main' }],
    });
    const project = db.bindProject({ name: 'repo', nodeId, workspaceId: 'ws-1' });

    const created = schedules.createPlan(
        project,
        {
            name: '早间巡检',
            enabled: true,
            startTime: '09:00',
            timeZone: 'UTC',
            recurrence: { kind: 'daily' },
            note: '',
            auditMode: 'economy',
        },
        user,
        undefined,
    );

    // 09:05 触发第一次定时派发（未受理，处于 dispatched 态）
    now = new Date('2026-06-01T09:05:00.000Z');
    db.touchNode(nodeId, 'inst-1');
    const firstPoll = commands.poll(nodeId, new Set(['ws-1']), true);
    assert.equal(firstPoll.commands.length, 1);
    const firstCmdId = firstPoll.commands[0].commandId;

    // 09:10 将计划改期到同一天 10:00
    now = new Date('2026-06-01T09:10:00.000Z');
    const updated = schedules.updatePlan(
        project,
        created.planId,
        {
            expectedVersion: created.version,
            name: '早间巡检',
            enabled: true,
            startTime: '10:00',
            timeZone: 'UTC',
            recurrence: { kind: 'daily' },
            note: '',
            auditMode: 'economy',
        },
        user,
    );
    // AC-CENTRAL-SCHEDULE-06：改期后 lastRun 仍指向被撤回的 skipped 任务
    assert.equal(updated.lastRun?.commandId, firstCmdId);
    assert.equal(updated.lastRun?.state, 'skipped');
    assert.equal(updated.nextRunAt, '2026-06-01T10:00:00.000Z');

    // 10:05 同一天的新时间槽必须能顺利派发，不被当日原幂等键阻塞
    now = new Date('2026-06-01T10:05:00.000Z');
    db.touchNode(nodeId, 'inst-1');
    const secondPoll = commands.poll(nodeId, new Set(['ws-1']), true);
    assert.equal(secondPoll.commands.length, 1);
    assert.notEqual(secondPoll.commands[0].commandId, firstCmdId);
});

test('M6 异步登录限流（429）、非法路径编码（400）、协议相对路径（400）与重复查询参数防护', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'central-http-hardening-'));
    let now = new Date('2026-06-01T12:00:00.000Z');
    const app = await createCentralApp({ dataDir: dir, clock: () => now });
    t.after(async () => {
        await app.close();
        await rm(dir, { recursive: true, force: true });
    });

    app.database.createUser({
        username: 'bob',
        password: 'password-123456',
        reviewIdentity: 'bob',
    });

    // 非法百分号编码与 // 协议相对路径返回 400
    const badEncode = await app.inject({ method: 'GET', url: '/%E0%A4%A' });
    assert.equal(badEncode.statusCode, 400);
    const protoRelative = await app.inject({ method: 'GET', url: '//evil.example/foo' });
    assert.equal(protoRelative.statusCode, 400);

    // 正常登录与重复查询参数防护
    const okLogin = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: 'bob', password: 'password-123456' },
    });
    assert.equal(okLogin.statusCode, 200);
    const cookie = String(okLogin.headers['set-cookie']).split(';')[0];
    const tasksRes = await app.inject({
        method: 'GET',
        url: '/api/v1/tasks?projectId=proj-a&projectId=proj-b',
        headers: { cookie },
    });
    assert.equal(tasksRes.statusCode, 200);

    // 连续失败 10 次后触发 429 限流并携带 retry-after
    for (let i = 0; i < 10; i++) {
        const res = await app.inject({
            method: 'POST',
            url: '/api/v1/auth/login',
            payload: { username: 'bob', password: 'wrong-password-xx' },
        });
        assert.equal(res.statusCode, 401);
    }
    const limited = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: 'bob', password: 'password-123456' },
    });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error.code, 'rate_limited');
    assert.ok(Number(limited.headers['retry-after']) >= 1);

    // 等待退避窗口过后恢复允许登录
    now = new Date(now.getTime() + 65_000);
    const recovered = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: 'bob', password: 'password-123456' },
    });
    assert.equal(recovered.statusCode, 200);
});
