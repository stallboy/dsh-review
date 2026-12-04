import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { describe } from 'node:test';
import { testConcurrency } from './helpers.mjs';
import {
    buildLineCommentAnchor,
    canClearRecoveryResult,
    commentsForDiffLine,
    evaluateHumanDecisions,
    getFindingActionPermissions,
    isFindingReasonRequired,
    parseUnifiedDiff,
    partitionFileInlineComments,
    PROTOCOL_VERSION,
    removedFileInlineComments,
} from '../packages/protocol/dist/index.js';
import { createCentralApp } from '../apps/server/dist/app.js';
import { CentralDatabase } from '../apps/server/dist/database.js';
import { CentralGateway, CENTRAL_PREFIX } from '../packages/dsh-plugin/dist/connection/gateway.js';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { ManagedDelivery } from '../packages/dsh-plugin/dist/managed/managed-delivery.js';
import { ManagedJournal } from '../packages/dsh-plugin/dist/managed/managed-journal.js';
import { ManagedOperations } from '../packages/dsh-plugin/dist/managed/managed-operations.js';

function tmpDir(t, prefix = 'dsh-phase4-') {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    t.after(() => {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {}
    });
    return dir;
}

async function setupCentralTwoProjects(t, opts = {}) {
    let now = Date.parse('2026-11-18T00:00:00Z');
    const clock = () => new Date(now);
    const dataDir = tmpDir(t);
    const app = await createCentralApp({
        dataDir,
        clock,
        secureCookies: opts.secureCookies ?? false,
    });
    t.after(() => app.close());

    app.database.createUser({
        username: 'alice',
        password: 'password-123456',
        reviewIdentity: 'Alice',
    });
    const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: 'alice', password: 'password-123456' },
    });
    assert.equal(login.statusCode, 200);
    const cookie = login.headers['set-cookie'].toString().split(';')[0];
    const csrf = login.json().csrfToken;
    const userHeaders = { cookie, 'x-csrf-token': csrf };

    const nodeCreated = await app.inject({
        method: 'POST',
        url: '/api/v1/nodes',
        headers: userHeaders,
        payload: { name: 'node-1' },
    });
    const { nodeId, token } = nodeCreated.json();
    const nodeHeaders = { authorization: `Bearer ${token}` };
    const instanceId = 'inst-phase4-1';
    const reg = await app.inject({
        method: 'POST',
        url: '/node-api/v1/register',
        headers: nodeHeaders,
        payload: {
            protocolVersion: PROTOCOL_VERSION,
            instanceId,
            pluginVersion: '0.3.0',
            dshVersion: '1.0.0',
            platform: process.platform,
            workspaces: [
                {
                    workspaceId: 'ws-a',
                    label: 'Project A',
                    vcsType: 'git',
                    target: 'main',
                    executionConfigHash: 'a'.repeat(64),
                    auditSelfTest: true,
                },
                {
                    workspaceId: 'ws-b',
                    label: 'Project B',
                    vcsType: 'git',
                    target: 'main',
                    executionConfigHash: 'b'.repeat(64),
                    auditSelfTest: true,
                },
            ],
        },
    });
    assert.equal(reg.statusCode, 200, reg.body);

    const projA = (
        await app.inject({
            method: 'POST',
            url: '/api/v1/projects',
            headers: userHeaders,
            payload: { name: 'Project A', nodeId, workspaceId: 'ws-a' },
        })
    ).json().project;
    const projB = (
        await app.inject({
            method: 'POST',
            url: '/api/v1/projects',
            headers: userHeaders,
            payload: { name: 'Project B', nodeId, workspaceId: 'ws-b' },
        })
    ).json().project;

    const publishSnap = async (project, seq = 1, extra = {}) => {
        const res = await app.inject({
            method: 'POST',
            url: '/node-api/v1/snapshots',
            headers: nodeHeaders,
            payload: {
                instanceId,
                snapshot: {
                    projectId: project.projectId,
                    bindingGeneration: project.bindingGeneration,
                    projectConfigRevision: project.projectConfigRevision,
                    snapshotSequence: seq,
                    vcsSnapshot: `snap-${project.workspaceId}-${seq}`,
                    collectedAt: clock().toISOString(),
                    currentBase: 'abc1234',
                    counts: {},
                    queue: [],
                    audits: [],
                    findings: [],
                    errors: [],
                    ...extra,
                },
            },
        });
        assert.equal(res.statusCode, 200, res.body);
    };
    await publishSnap(projA, 1);
    await publishSnap(projB, 1);

    return {
        app,
        dataDir,
        clock,
        setTime: (iso) => {
            now = Date.parse(iso);
        },
        userHeaders,
        nodeHeaders,
        instanceId,
        nodeId,
        projA,
        projB,
        publishSnap,
    };
}

describe('phase4-central-ui', { concurrency: testConcurrency(4) }, () => {
    test('Phase 4.1: recovery_required 严格按项目隔离，不阻塞同节点健康兄弟项目的手动写与定时审查（poll + acknowledge）', async (t) => {
        const ctx = await setupCentralTwoProjects(t);

        // Project A 进入 recovery_required
        const cmdARes = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: ctx.userHeaders,
            payload: { operation: 'sync', payload: {}, idempotencyKey: 'key-a-1' },
        });
        assert.equal(cmdARes.statusCode, 202, cmdARes.body);
        const cmdA = cmdARes.json().command;

        const poll1 = await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                scheduledAuditWorkspaces: ['ws-a', 'ws-b'],
                supportsScheduledAuditNotes: true,
            },
        });
        assert.equal(poll1.json().commands[0].commandId, cmdA.commandId);
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${cmdA.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        const ev = await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: cmdA.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: {
                                status: 'RECOVERY_REQUIRED',
                                reason: 'COMMIT_OUTCOME_UNKNOWN',
                                detail: '需核验',
                            },
                            delivery: { state: 'unknown' },
                        },
                    },
                ],
            },
        });
        assert.equal(ev.statusCode, 200, ev.body);

        // Project A 自身的常规写指令被阻塞（409 project_busy）
        const blockedA = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: ctx.userHeaders,
            payload: { operation: 'sync', payload: {}, idempotencyKey: 'key-a-2' },
        });
        assert.equal(blockedA.statusCode, 409);

        // 健康兄弟 Project B 的手动写指令可正常入队、派发、受理与完成
        const cmdBRes = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projB.projectId}/commands`,
            headers: ctx.userHeaders,
            payload: { operation: 'sync', payload: {}, idempotencyKey: 'key-b-1' },
        });
        assert.equal(cmdBRes.statusCode, 202, cmdBRes.body);
        const cmdB = cmdBRes.json().command;
        const pollB = await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                scheduledAuditWorkspaces: ['ws-a', 'ws-b'],
                supportsScheduledAuditNotes: true,
            },
        });
        assert.equal(pollB.json().commands.length, 1);
        assert.equal(pollB.json().commands[0].commandId, cmdB.commandId);
        const ackB = await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${cmdB.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        assert.equal(ackB.json().command.state, 'accepted');
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: cmdB.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'SUCCEEDED' },
                            delivery: { state: 'not_required' },
                        },
                    },
                ],
            },
        });

        // 为健康兄弟 Project B 创建定时审查计划并在到期窗口验证 poll + acknowledge 不受 Project A recovery_required 连坐
        const planRes = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projB.projectId}/audit-plans`,
            headers: ctx.userHeaders,
            payload: {
                name: 'B定时',
                enabled: true,
                startTime: '08:00',
                timeZone: 'Asia/Shanghai',
                recurrence: { kind: 'daily' },
                note: '',
            },
        });
        assert.equal(planRes.statusCode, 201, planRes.body);
        ctx.setTime('2026-11-18T00:05:00Z'); // Asia/Shanghai 08:05
        const pollSched = await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                scheduledAuditWorkspaces: ['ws-a', 'ws-b'],
                supportsScheduledAuditNotes: true,
            },
        });
        assert.equal(
            pollSched.json().commands.length,
            1,
            'Project A recovery_required 不得阻断 Project B 定时审查派发',
        );
        const schedCmd = pollSched.json().commands[0];
        assert.equal(schedCmd.projectId, ctx.projB.projectId);
        assert.ok(schedCmd.scheduledAudit);

        const ackSched = await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${schedCmd.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId, supportsScheduledAuditNotes: true },
        });
        assert.equal(
            ackSched.json().command.state,
            'accepted',
            'acknowledge() 不得因兄弟项目 recovery_required 拒绝受理定时审查',
        );
    });

    test('Phase 4.1: SQLite 唯一索引幂等迁移与 recovery-clear 入队及安全收束原 recovery_required 指令', async (t) => {
        // 1) 构造旧版唯一索引库，验证 CentralDatabase 自动幂等迁移
        const migDir = tmpDir(t, 'dsh-mig-');
        const legacyDb = new DatabaseSync(path.join(migDir, 'central.sqlite'));
        legacyDb.exec(`
    CREATE TABLE commands (command_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, node_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, envelope TEXT NOT NULL, state TEXT NOT NULL,
      cancel_requested INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      result TEXT, last_event INTEGER NOT NULL DEFAULT 0, logs_total INTEGER NOT NULL DEFAULT 0,
      recovery_requested INTEGER NOT NULL DEFAULT 0);
    CREATE UNIQUE INDEX one_project_writer ON commands(project_id) WHERE state!='completed';
  `);
        legacyDb.close();
        const migrated = new CentralDatabase(migDir);
        t.after(() => migrated.close());
        const idx = migrated.sql
            .prepare(
                "SELECT sql FROM sqlite_master WHERE type='index' AND name='one_project_writer'",
            )
            .get();
        assert.match(String(idx.sql), /recovery-clear/);
        const idxClear = migrated.sql
            .prepare(
                "SELECT sql FROM sqlite_master WHERE type='index' AND name='one_project_recovery_clear'",
            )
            .get();
        assert.ok(idxClear);

        // 2) recovery_required 项目可入队单条 recovery-clear，核验成功后收束原指令并恢复可写
        const ctx = await setupCentralTwoProjects(t);
        const c1 = (
            await ctx.app.inject({
                method: 'POST',
                url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
                headers: ctx.userHeaders,
                payload: { operation: 'sync', payload: {}, idempotencyKey: 'rc-1' },
            })
        ).json().command;
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${c1.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: c1.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: {
                                status: 'RECOVERY_REQUIRED',
                                reason: 'COMMIT_OUTCOME_UNKNOWN',
                            },
                            delivery: { state: 'unknown' },
                        },
                    },
                ],
            },
        });

        const clearRes = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: ctx.userHeaders,
            payload: {
                operation: 'recovery-clear',
                payload: { confirmWorkspaceChecked: true },
                idempotencyKey: 'rc-clear-1',
            },
        });
        assert.equal(clearRes.statusCode, 202, clearRes.body);
        const clearCmd = clearRes.json().command;

        // 并发第二条 recovery-clear 必须被拒（409）
        const clearDup = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: ctx.userHeaders,
            payload: {
                operation: 'recovery-clear',
                payload: { confirmWorkspaceChecked: true },
                idempotencyKey: 'rc-clear-2',
            },
        });
        assert.equal(clearDup.statusCode, 409);

        const pollClear = await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        assert.equal(pollClear.json().commands[0]?.commandId, clearCmd.commandId);
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${clearCmd.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: clearCmd.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'SUCCEEDED', cleared: true },
                            delivery: { state: 'not_required' },
                        },
                    },
                ],
            },
        });

        const c1After = (
            await ctx.app.inject({
                url: `/api/v1/commands/${c1.commandId}`,
                headers: ctx.userHeaders,
            })
        ).json().command;
        assert.equal(c1After.state, 'completed');

        const nextSync = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: ctx.userHeaders,
            payload: { operation: 'sync', payload: {}, idempotencyKey: 'rc-after-clear' },
        });
        assert.equal(nextSync.statusCode, 202, '解除恢复阻塞后项目应立即恢复可写');

        // 3) 带有 pending 远端交付义务的原指令不得被 recovery-clear 静默清除
        const cPending = (
            await ctx.app.inject({
                method: 'POST',
                url: `/api/v1/projects/${ctx.projB.projectId}/commands`,
                headers: ctx.userHeaders,
                payload: {
                    operation: 'approve',
                    payload: { id: '2026-11/sample', optionId: 'opt-1', patchId: 1 },
                    guard: {
                        expectedRevision: 1,
                        expectedOwner: 'Alice',
                        expectedUpdatedAt: '2026-11-18T00:00:00Z',
                    },
                    idempotencyKey: 'rc-pending-1',
                },
            })
        ).json().command;
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${cPending.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: cPending.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'COMMITTED', commitRevision: 'a'.repeat(40) },
                            delivery: { state: 'pending', commitRevision: 'a'.repeat(40) },
                        },
                    },
                ],
            },
        });
        const clearB = (
            await ctx.app.inject({
                method: 'POST',
                url: `/api/v1/projects/${ctx.projB.projectId}/commands`,
                headers: ctx.userHeaders,
                payload: {
                    operation: 'recovery-clear',
                    payload: { confirmWorkspaceChecked: true },
                    idempotencyKey: 'rc-clear-b',
                },
            })
        ).json().command;
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${clearB.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: clearB.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'SUCCEEDED', cleared: true },
                            delivery: { state: 'not_required' },
                        },
                    },
                ],
            },
        });
        const pendingAfter = (
            await ctx.app.inject({
                url: `/api/v1/commands/${cPending.commandId}`,
                headers: ctx.userHeaders,
            })
        ).json().command;
        assert.equal(
            pendingAfter.state,
            'recovery_required',
            '带未完成远端推送义务的记录不可被 recovery-clear 清除',
        );
    });

    test('Phase 4.1: Idempotency-Key 头校验、安全 Cookie/CSRF、auditLease 透传、stage/stages 与 SCHEDULE_NOTES_UNSUPPORTED', async (t) => {
        const ctx = await setupCentralTwoProjects(t, { secureCookies: true });

        // /health 使用 PROTOCOL_VERSION
        const health = await ctx.app.inject({ url: '/health' });
        assert.equal(health.json().protocolVersion, PROTOCOL_VERSION);

        // CSRF 长度不等与内容不等均被拒绝
        const badCsrf = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: { ...ctx.userHeaders, 'x-csrf-token': 'short' },
            payload: { operation: 'sync', payload: {}, idempotencyKey: 'csrf-1' },
        });
        assert.equal(badCsrf.statusCode, 403);

        // Idempotency-Key 头与 body 不一致返回 422
        const mismatch = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: { ...ctx.userHeaders, 'idempotency-key': 'header-key-1' },
            payload: { operation: 'sync', payload: {}, idempotencyKey: 'body-key-2' },
        });
        assert.equal(mismatch.statusCode, 422);
        assert.equal(mismatch.json().error.code, 'bad_request');

        // Idempotency-Key 头与 body 一致放行并支持进度事件 stage/stages 持久化
        const matched = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: { ...ctx.userHeaders, 'idempotency-key': 'matched-key-1' },
            payload: {
                operation: 'approve',
                payload: { id: '2026-11/sample', optionId: 'opt-1', patchId: 1 },
                guard: {
                    expectedRevision: 1,
                    expectedOwner: 'Alice',
                    expectedUpdatedAt: '2026-11-18T00:00:00Z',
                },
                idempotencyKey: 'matched-key-1',
            },
        });
        assert.equal(matched.statusCode, 202, matched.body);
        const cmdId = matched.json().command.commandId;
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${cmdId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        const stageEv = await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: cmdId,
                        sequence: 1,
                        type: 'progress',
                        logs: ['执行门禁…'],
                        stage: 'gate_checks',
                        stages: [
                            { stage: 'workspace_check', status: 'completed' },
                            { stage: 'sync', status: 'skipped' },
                            { stage: 'apply', status: 'completed' },
                            { stage: 'agent_assist', status: 'skipped' },
                            { stage: 'gate_checks', status: 'running' },
                            { stage: 'commit', status: 'pending' },
                        ],
                    },
                ],
            },
        });
        assert.equal(stageEv.statusCode, 200, stageEv.body);
        const cmdView = (
            await ctx.app.inject({ url: `/api/v1/commands/${cmdId}`, headers: ctx.userHeaders })
        ).json().command;
        assert.equal(cmdView.stage, 'gate_checks');
        assert.equal(cmdView.stages.length, 6);

        // 快照 auditLease 透传到 /queue
        await ctx.publishSnap(ctx.projA, 2, {
            auditLease: {
                auditId: 'audit-20261118-01',
                state: 'releasable',
                trigger: 'manual',
                createdAt: '2026-11-18T00:00:00Z',
                owner: 'Alice',
                baseRevision: 'abc1234',
                targetPath: '.',
            },
        });
        const queueRes = (
            await ctx.app.inject({
                url: `/api/v1/projects/${ctx.projA.projectId}/queue`,
                headers: ctx.userHeaders,
            })
        ).json();
        assert.equal(queueRes.auditLease?.auditId, 'audit-20261118-01');
        assert.equal(queueRes.auditLease?.state, 'releasable');

        // 定时计划含 note 且节点未声明 supportsScheduledAuditNotes 时直接落盘 SCHEDULE_NOTES_UNSUPPORTED 诊断，且不阻断兄弟普通计划
        await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projB.projectId}/audit-plans`,
            headers: ctx.userHeaders,
            payload: {
                name: '带要求计划',
                enabled: true,
                startTime: '08:00',
                timeZone: 'Asia/Shanghai',
                recurrence: { kind: 'daily' },
                note: '重点查权限',
            },
        });
        await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projB.projectId}/audit-plans`,
            headers: ctx.userHeaders,
            payload: {
                name: '普通计划',
                enabled: true,
                startTime: '08:00',
                timeZone: 'Asia/Shanghai',
                recurrence: { kind: 'daily' },
                note: '',
            },
        });
        // 先完成 cmdId 以便释放节点占用
        const approveDone = await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: cmdId,
                        sequence: 2,
                        type: 'result',
                        result: {
                            outcome: { status: 'COMMITTED', commitRevision: 'a'.repeat(40) },
                            delivery: { state: 'delivered', commitRevision: 'a'.repeat(40) },
                        },
                    },
                ],
            },
        });
        assert.equal(approveDone.statusCode, 200, approveDone.body);
        ctx.setTime('2026-11-18T00:05:00Z');
        const pollNoNotes = await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                scheduledAuditWorkspaces: ['ws-b'],
                supportsScheduledAuditNotes: false,
            },
        });
        assert.equal(pollNoNotes.json().commands.length, 1);
        assert.equal(pollNoNotes.json().commands[0].payload.note, '');
        const projBDetail = (
            await ctx.app.inject({
                url: `/api/v1/projects/${ctx.projB.projectId}`,
                headers: ctx.userHeaders,
            })
        ).json();
        const notedPlan = projBDetail.auditPlans.find((p) => p.name === '带要求计划');
        assert.equal(notedPlan.lastRun?.state, 'waiting');
        assert.match(String(notedPlan.lastRun?.reason ?? ''), /SCHEDULE_NOTES_UNSUPPORTED/);
        // 窗口过期后呈现 skipped + SCHEDULE_NOTES_UNSUPPORTED 诊断
        ctx.setTime('2026-11-18T00:35:00Z');
        const projBExpired = (
            await ctx.app.inject({
                url: `/api/v1/projects/${ctx.projB.projectId}`,
                headers: ctx.userHeaders,
            })
        ).json();
        const notedExpired = projBExpired.auditPlans.find((p) => p.name === '带要求计划');
        assert.equal(notedExpired.lastRun?.state, 'skipped');
        assert.match(String(notedExpired.lastRun?.reason ?? ''), /SCHEDULE_NOTES_UNSUPPORTED/);

        // secureCookies 模式下登出 Cookie 包含 ; Secure
        const logout = await ctx.app.inject({
            method: 'POST',
            url: '/api/v1/auth/logout',
            headers: ctx.userHeaders,
        });
        assert.equal(logout.statusCode, 200);
        assert.match(String(logout.headers['set-cookie']), /;\s*Secure/i);
    });

    test('Phase 4.1: CentralGateway 透传 Idempotency-Key 头，ManagedDelivery 优先解析跟踪远端', async (t) => {
        // 1) CentralGateway 透传 idempotency-key
        let seenKey = '';
        const upstream = http.createServer((req, res) => {
            seenKey = String(req.headers['idempotency-key'] ?? '');
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
        });
        await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
        t.after(() => upstream.close());
        const port = upstream.address().port;

        const gateway = new CentralGateway('test-gw');
        gateway.connect(`http://127.0.0.1:${port}/`, 'central-1');
        const gwServer = http.createServer((req, res) => {
            void gateway.handle(req, res);
        });
        await new Promise((resolve) => gwServer.listen(0, '127.0.0.1', resolve));
        t.after(() => gwServer.close());
        const gwPort = gwServer.address().port;

        const res = await fetch(
            `http://127.0.0.1:${gwPort}${CENTRAL_PREFIX}/api/v1/projects/p1/commands`,
            {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'idempotency-key': 'gw-idem-123' },
                body: JSON.stringify({}),
            },
        );
        assert.equal(res.status, 200);
        assert.equal(seenKey, 'gw-idem-123');

        // 2) ManagedDelivery 解析非 origin 跟踪远端
        const base = tmpDir(t, 'dsh-remote-');
        const bareDir = path.join(base, 'upstream.git');
        const workDir = path.join(base, 'work');
        execFileSync('git', ['init', '--bare', bareDir]);
        execFileSync('git', ['init', '-b', 'main', workDir]);
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workDir });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workDir });
        execFileSync('git', ['remote', 'add', 'upstream', bareDir], { cwd: workDir });
        writeFileSync(path.join(workDir, 'a.txt'), 'v1\n');
        execFileSync('git', ['add', 'a.txt'], { cwd: workDir });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: workDir });
        execFileSync('git', ['push', '-u', 'upstream', 'main'], { cwd: workDir });
        writeFileSync(path.join(workDir, 'a.txt'), 'v2\n');
        execFileSync('git', ['add', 'a.txt'], { cwd: workDir });
        execFileSync('git', ['commit', '-m', 'second'], { cwd: workDir });
        const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: workDir,
            encoding: 'utf8',
        }).trim();

        const delivery = new ManagedDelivery({ root: workDir, type: 'git', target: 'main' });
        const outcome = await delivery.deliver(sha);
        assert.equal(outcome.state, 'delivered');
        assert.equal(outcome.commitRevision, sha);
    });

    test('Phase 4.2: protocol/ui-logic 共享动作判定、人工判断覆盖与上下文行 LEFT 评论 / 重定位回退', () => {
        // 动作判定与理由必填
        const permsOpen = getFindingActionPermissions(
            {
                status: 'open',
                pause: null,
                verification: null,
                hasFailedAttempt: true,
                allOptionsBanned: true,
                options: [
                    {
                        optionId: 'o1',
                        title: 't',
                        tradeoff: 'x',
                        confidence: 0.9,
                        patchId: 1,
                        banned: true,
                        gateChecks: [],
                    },
                ],
            },
            true,
        );
        assert.equal(permsOpen.canResumeReview, false, '未暂停的 open 问题无恢复审核按钮');
        assert.equal(permsOpen.canAcceptAsIs, true);
        const permsAwaiting = getFindingActionPermissions(
            {
                status: 'human_takeover',
                pause: null,
                verification: 'awaiting',
            },
            true,
        );
        assert.equal(permsAwaiting.canWithdrawCompletion, true);
        assert.equal(permsAwaiting.canExternalCompleted, false);
        assert.equal(permsAwaiting.canAddRepairHint, false);
        assert.equal(permsAwaiting.canResumeReview, false);
        assert.equal(isFindingReasonRequired('human_takeover', 'human_takeover', 'awaiting'), true);
        assert.equal(isFindingReasonRequired('human_takeover', 'open', null), false);

        // human_decisions 覆盖校验
        const cov = evaluateHumanDecisions([{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }], ['d1'], {
            d2: '  已确认边界行为  ',
            d3: '   ',
        });
        assert.equal(cov.allCovered, false);
        assert.equal(cov.confirmedCount, 1);
        assert.equal(cov.waivedCount, 1);
        assert.deepEqual(cov.waivedDecisions, [{ id: 'd2', reason: '已确认边界行为' }]);

        // 上下文行 LEFT 评论 + 跨补丁重定位 + 重定位失败回退 + 同侧 before/after 锚点
        const diffText = [
            'diff --git a/src/a.ts b/src/a.ts',
            '--- a/src/a.ts',
            '+++ b/src/a.ts',
            '@@ -1,4 +1,4 @@',
            ' const alpha = 1;',
            '-const beta = 2;',
            '+const beta = 3;',
            ' const gamma = 4;',
            ' const delta = 5;',
        ].join('\n');
        const [file] = parseUnifiedDiff(diffText);
        const comments = [
            {
                id: 'c-left-ctx',
                file: 'src/a.ts',
                line: 1,
                side: 'LEFT',
                content: '基线上下文评论',
            },
            {
                id: 'c-right-ctx',
                file: 'src/a.ts',
                line: 1,
                side: 'RIGHT',
                content: '右侧上下文评论',
            },
            {
                id: 'c-reloc',
                file: 'src/a.ts',
                line: 99,
                side: 'RIGHT',
                content: '漂移评论',
                anchor: { snippet: 'const gamma = 4;', before: 'const beta = 3;' },
            },
            {
                id: 'c-lost',
                file: 'src/a.ts',
                line: 200,
                side: 'RIGHT',
                content: '原行已消失',
                anchor: { snippet: 'does_not_exist()' },
            },
        ];
        const partition = partitionFileInlineComments(file, comments);
        const ctxLine = file.lines.find((l) => l.kind === 'context' && l.oldNo === 1);
        const onCtx = commentsForDiffLine(partition, ctxLine.oldNo, ctxLine.newNo);
        assert.deepEqual(onCtx.map((c) => c.id).sort(), ['c-left-ctx', 'c-right-ctx']);
        assert.ok(partition.relocatedIds.has('c-reloc'));
        assert.deepEqual(
            partition.unmatched.map((c) => c.id),
            ['c-lost'],
        );

        const delIdx = file.lines.findIndex((l) => l.kind === 'del');
        const delAnchor = buildLineCommentAnchor(file.lines, delIdx, 'LEFT');
        assert.deepEqual(delAnchor, {
            snippet: 'const beta = 2;',
            before: 'const alpha = 1;',
            after: 'const gamma = 4;',
        });
        const addIdx = file.lines.findIndex((l) => l.kind === 'add');
        const addAnchor = buildLineCommentAnchor(file.lines, addIdx, 'RIGHT');
        assert.deepEqual(addAnchor, {
            snippet: 'const beta = 3;',
            before: 'const alpha = 1;',
            after: 'const gamma = 4;',
        });

        // 被新补丁移除文件的行内评论仍由 removedFileInlineComments 捕获
        const removed = removedFileInlineComments(
            [file],
            [
                ...comments,
                {
                    id: 'c-removed-file',
                    file: 'src/deleted.ts',
                    line: 10,
                    side: 'RIGHT',
                    content: '旧文件评论',
                },
            ],
        );
        assert.deepEqual(
            removed.map((c) => c.id),
            ['c-removed-file'],
        );

        // canClearRecoveryResult 严格拦截 NULL 结果、pending/conflict 及带 commitRevision 的 unknown 交付
        assert.equal(canClearRecoveryResult(null), false);
        assert.equal(canClearRecoveryResult(undefined), false);
        assert.equal(
            canClearRecoveryResult({
                outcome: { status: 'COMMITTED' },
                delivery: { state: 'unknown', commitRevision: 'a'.repeat(40) },
            }),
            false,
        );
        assert.equal(
            canClearRecoveryResult({
                outcome: { status: 'RECOVERY_REQUIRED', commitRevision: 'a'.repeat(40) },
                delivery: { state: 'unknown' },
            }),
            false,
        );
        assert.equal(
            canClearRecoveryResult({
                outcome: { status: 'RECOVERY_REQUIRED' },
                delivery: { state: 'unknown' },
            }),
            true,
        );
    });

    test('Phase 4 复核加固: recovery-clear 严禁误清 unknown+commitRevision/崩溃NULL、节点日志同步收束、自中断不死锁、GET /patch?id=&name= 端到端', async (t) => {
        const ctx = await setupCentralTwoProjects(t);

        // 1) delivery.state === 'unknown' 且携带 commitRevision 的原记录不得被 recovery-clear 清除
        const cUnknownCommit = (
            await ctx.app.inject({
                method: 'POST',
                url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
                headers: ctx.userHeaders,
                payload: {
                    operation: 'approve',
                    payload: { id: '2026-11/sample', optionId: 'opt-1', patchId: 1 },
                    guard: {
                        expectedRevision: 1,
                        expectedOwner: 'Alice',
                        expectedUpdatedAt: '2026-11-18T00:00:00Z',
                    },
                    idempotencyKey: 'p0-unknown-commit',
                },
            })
        ).json().command;
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${cUnknownCommit.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: cUnknownCommit.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'COMMITTED', commitRevision: 'c'.repeat(40) },
                            delivery: {
                                state: 'unknown',
                                commitRevision: 'c'.repeat(40),
                                reason: '推送后无法证明远端结果',
                            },
                        },
                    },
                ],
            },
        });

        // 2) recovery-clear 自身执行中断进入 recovery_required 后，允许再次入队 recovery-clear 不死锁
        const clearInterrupted = (
            await ctx.app.inject({
                method: 'POST',
                url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
                headers: ctx.userHeaders,
                payload: {
                    operation: 'recovery-clear',
                    payload: { confirmWorkspaceChecked: true },
                    idempotencyKey: 'p1-clear-interrupted',
                },
            })
        ).json().command;
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${clearInterrupted.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: clearInterrupted.commandId,
                        sequence: 1,
                        type: 'recovery_required',
                        result: {
                            outcome: { status: 'RECOVERY_REQUIRED', reason: 'NODE_RESTARTED' },
                            delivery: { state: 'unknown' },
                        },
                    },
                ],
            },
        });
        const clearRetryRes = await ctx.app.inject({
            method: 'POST',
            url: `/api/v1/projects/${ctx.projA.projectId}/commands`,
            headers: ctx.userHeaders,
            payload: {
                operation: 'recovery-clear',
                payload: { confirmWorkspaceChecked: true },
                idempotencyKey: 'p1-clear-retry',
            },
        });
        assert.equal(
            clearRetryRes.statusCode,
            202,
            'recovery-clear 自身进入 recovery_required 后不应被唯一索引永久死锁',
        );
        const clearRetry = clearRetryRes.json().command;
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${clearRetry.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: ctx.instanceId,
                events: [
                    {
                        commandId: clearRetry.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'SUCCEEDED', cleared: true },
                            delivery: { state: 'not_required' },
                        },
                    },
                ],
            },
        });
        // 原带 commitRevision 的 unknown 交付记录必须保持 recovery_required；而无 commit 的中断 recovery-clear 已被收束
        const unknownCommitAfter = (
            await ctx.app.inject({
                url: `/api/v1/commands/${cUnknownCommit.commandId}`,
                headers: ctx.userHeaders,
            })
        ).json().command;
        assert.equal(
            unknownCommitAfter.state,
            'recovery_required',
            '带 commitRevision 的 unknown 交付不得被 recovery-clear 静默清除',
        );
        const interruptedClearAfter = (
            await ctx.app.inject({
                url: `/api/v1/commands/${clearInterrupted.commandId}`,
                headers: ctx.userHeaders,
            })
        ).json().command;
        assert.equal(interruptedClearAfter.state, 'completed');

        // 3) 节点崩溃导致 result = NULL 的 recovery_required 不得被 recovery-clear 清除
        const cCrash = (
            await ctx.app.inject({
                method: 'POST',
                url: `/api/v1/projects/${ctx.projB.projectId}/commands`,
                headers: ctx.userHeaders,
                payload: { operation: 'sync', payload: {}, idempotencyKey: 'p0-crash-null' },
            })
        ).json().command;
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${cCrash.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/disconnect',
            headers: ctx.nodeHeaders,
            payload: { instanceId: ctx.instanceId },
        });
        // 重新注册新实例恢复在线
        const inst2 = 'inst-phase4-2';
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/register',
            headers: ctx.nodeHeaders,
            payload: {
                protocolVersion: PROTOCOL_VERSION,
                instanceId: inst2,
                pluginVersion: '0.3.0',
                dshVersion: '1.0.0',
                platform: process.platform,
                workspaces: [
                    {
                        workspaceId: 'ws-a',
                        label: 'Project A',
                        vcsType: 'git',
                        target: 'main',
                        executionConfigHash: 'a'.repeat(64),
                        auditSelfTest: true,
                    },
                    {
                        workspaceId: 'ws-b',
                        label: 'Project B',
                        vcsType: 'git',
                        target: 'main',
                        executionConfigHash: 'b'.repeat(64),
                        auditSelfTest: true,
                    },
                ],
            },
        });
        const clearB = (
            await ctx.app.inject({
                method: 'POST',
                url: `/api/v1/projects/${ctx.projB.projectId}/commands`,
                headers: ctx.userHeaders,
                payload: {
                    operation: 'recovery-clear',
                    payload: { confirmWorkspaceChecked: true },
                    idempotencyKey: 'p0-clear-crash-b',
                },
            })
        ).json().command;
        await ctx.app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${clearB.commandId}/ack`,
            headers: ctx.nodeHeaders,
            payload: { instanceId: inst2 },
        });
        await ctx.app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: ctx.nodeHeaders,
            payload: {
                instanceId: inst2,
                events: [
                    {
                        commandId: clearB.commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'SUCCEEDED', cleared: true },
                            delivery: { state: 'not_required' },
                        },
                    },
                ],
            },
        });
        const crashAfter = (
            await ctx.app.inject({
                url: `/api/v1/commands/${cCrash.commandId}`,
                headers: ctx.userHeaders,
            })
        ).json().command;
        assert.equal(
            crashAfter.state,
            'recovery_required',
            'result 为 NULL 的断连中断指令不得被 recovery-clear 清除',
        );

        // 4) ManagedJournal.settleProjectRecoveryCleared 同步收束安全项并保留带 commit 的项
        const jDir = tmpDir(t, 'dsh-j-');
        const journal = new ManagedJournal(path.join(jDir, 'journal.sqlite'));
        t.after(() => journal.close());
        const baseCmd = {
            requestHash: 'a'.repeat(64),
            projectId: 'proj-1',
            nodeId: 'node-1',
            bindingGeneration: 1,
            projectConfigRevision: 1,
            operation: 'sync',
            payload: {},
            actor: { userId: 'u1', reviewIdentity: 'Alice' },
            createdAt: '2026-11-18T00:00:00Z',
        };
        journal.accept({ ...baseCmd, commandId: 'cmd-safe' });
        journal.emit('cmd-safe', 'result', undefined, {
            outcome: { status: 'RECOVERY_REQUIRED', reason: 'DIRTY' },
            delivery: { state: 'unknown' },
        });
        journal.accept({ ...baseCmd, commandId: 'cmd-commit' });
        journal.emit('cmd-commit', 'result', undefined, {
            outcome: { status: 'COMMITTED', commitRevision: 'd'.repeat(40) },
            delivery: { state: 'unknown', commitRevision: 'd'.repeat(40) },
        });
        const settled = journal.settleProjectRecoveryCleared('proj-1', 'cmd-clear');
        assert.equal(settled, 1);
        assert.equal(journal.get('cmd-safe').phase, 'completed');
        assert.equal(journal.get('cmd-commit').phase, 'recovery_required');

        // 5) ManagedOperations.recover() 安全收束中断的 recovery-clear
        const ops = new ManagedOperations({ dataDir: jDir, journal, workspaces: [] });
        const recClear = await ops.recover(
            { ...baseCmd, commandId: 'cmd-rc', operation: 'recovery-clear' },
            undefined,
            {
                projectId: 'proj-1',
                name: 'P',
                nodeId: 'node-1',
                workspaceId: 'ws-1',
                bindingGeneration: 1,
                projectConfigRevision: 1,
                vcsType: 'git',
                target: 'main',
                enabled: true,
            },
        );
        assert.equal(recClear.outcome.status, 'ABORTED');
        assert.equal(recClear.delivery.state, 'not_required');

        // 6) GET /patch?id=&name= 端到端通过真实 ReviewApi.invoke 读取不可变补丁原文
        const repoDir = tmpDir(t, 'dsh-patch-');
        execFileSync('git', ['init', '-b', 'main', repoDir]);
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
        const patchDir = path.join(repoDir, '.ai-review', '2026-11', 'sample-issue');
        execFileSync('node', [
            '-e',
            `require('node:fs').mkdirSync(${JSON.stringify(patchDir)}, { recursive: true })`,
        ]);
        const patchBody =
            'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';
        const patchSha = createHash('sha256').update(patchBody, 'utf8').digest('hex');
        writeFileSync(path.join(patchDir, '001.patch'), patchBody);
        writeFileSync(
            path.join(patchDir, 'review.md'),
            `---
schema_version: 1
finding_id: f-patch-1
title: 'core: patch test'
module: core
audit_type: bugfix
issue_kind: repair
depends_on: null
priority: P2
base_revision: head
created_at: '2026-11-18T00:00:00Z'
updated_at: '2026-11-18T00:00:00Z'
owner: Alice
tags: []
ticket: null
status: open
pause: null
verification: null
resolution: null
target_files: [a.txt]
record_revision: 1
patches:
  - id: 1
    patch: 001.patch
    option_id: opt-1
    base_revision: head
    author: ai
    sha256: '${patchSha}'
options:
  - id: opt-1
    title: fix
    tradeoff: minimal
    confidence: 0.9
    current_patch: 1
    gate_checks: ['echo ok']
observations:
  - audit_id: audit-20261118-01
    base_revision: head
    at: '2026-11-18T00:00:00Z'
    verdict: confirmed
    reason: test
    evidence:
      - path: a.txt
        line: 1
        excerpt: old
        reason: test
decisions: []
repair_attempts: []
comments: []
human_decisions: []
approval: null
approval_history: []
rejection: null
commit_message: 'core: patch test'
---

## 问题描述
test

## 根本原因
test

## 修复方案
test

## 需人工判断项
- 无

## 验证证据
test

## 版本审核记录
- v1
`,
        );
        writeFileSync(path.join(repoDir, 'a.txt'), 'old\n');
        execFileSync('git', ['add', '.'], { cwd: repoDir });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

        const api = new ReviewApi({
            settings: {
                ...DEFAULT_SETTINGS,
                repoRoot: repoDir,
                vcsType: 'git',
                baseBranch: 'main',
                owner: 'Alice',
            },
            saveSettings: async () => {},
            statePath: path.join(jDir, 'api-state.json'),
        });
        await api.init();
        const okPatch = await api.invoke({
            method: 'GET',
            path: '/patch',
            query: { id: '2026-11/sample-issue', name: '001.patch' },
        });
        assert.equal(okPatch.status, 200, JSON.stringify(okPatch.body));
        assert.equal(okPatch.body.name, '001.patch');
        assert.equal(okPatch.body.text, patchBody);
        const badPatch = await api.invoke({
            method: 'GET',
            path: '/patch',
            query: { id: '2026-11/sample-issue', patchId: '1' },
        });
        assert.equal(badPatch.status, 400);
    });
});
