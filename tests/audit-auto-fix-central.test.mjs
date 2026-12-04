import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCentralApp } from '../apps/server/dist/app.js';
import { PROTOCOL_VERSION } from '../packages/protocol/dist/index.js';

async function setupCentral(t, initialClock = '2026-12-04T09:00:00.000Z') {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'central-autofix-'));
    let nowIso = initialClock;
    const app = await createCentralApp({
        dataDir,
        clock: () => new Date(nowIso),
    });
    t.after(async () => {
        await app.close();
        await rm(dataDir, { recursive: true, force: true });
    });

    app.database.createUser({
        username: 'tester',
        password: 'a-long-test-password',
        reviewIdentity: 'tester',
    });
    const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: 'tester', password: 'a-long-test-password' },
    });
    assert.equal(login.statusCode, 200, login.body);
    const cookie = login.headers['set-cookie'];
    const csrf = login.json().csrfToken;
    const headers = { cookie, 'x-csrf-token': csrf };
    return {
        app,
        headers,
        setClock: (iso) => {
            nowIso = iso;
        },
    };
}

async function createAndRegisterNode(app, headers, { supportsAuditAutoFix, workspaceId = 'ws-1' }) {
    const created = await app.inject({
        method: 'POST',
        url: '/api/v1/nodes',
        headers,
        payload: { name: `node-${workspaceId}` },
    });
    assert.equal(created.statusCode, 201, created.body);
    const { nodeId, token } = created.json();
    const nodeHeaders = { authorization: `Bearer ${token}` };
    const reg = await app.inject({
        method: 'POST',
        url: '/node-api/v1/register',
        headers: nodeHeaders,
        payload: {
            protocolVersion: PROTOCOL_VERSION,
            instanceId: `inst-${workspaceId}`,
            pluginVersion: '0.3.0',
            dshVersion: '1.0.0',
            platform: 'win32',
            workspaces: [
                {
                    workspaceId,
                    label: 'Demo',
                    vcsType: 'git',
                    target: 'main',
                    executionConfigHash: 'a'.repeat(64),
                    auditSelfTest: true,
                    ...(supportsAuditAutoFix ? { supportsAuditAutoFix: true } : {}),
                },
            ],
        },
    });
    assert.equal(reg.statusCode, 200, reg.body);
    assert.equal(reg.json().registrationCapabilities?.auditAutoFix, true);

    const bound = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers,
        payload: { name: `proj-${workspaceId}`, nodeId, workspaceId },
    });
    assert.equal(bound.statusCode, 201, bound.body);
    const project = bound.json().project;
    return { nodeId, nodeHeaders, instanceId: `inst-${workspaceId}`, project };
}

test('Central: 能力握手、ProjectView.supportsAuditAutoFix 与手动 audit autoFix 409 拦截', async (t) => {
    const { app, headers } = await setupCentral(t);

    const info = await app.inject('/api/v1/info');
    assert.equal(info.statusCode, 200);
    assert.equal(info.json().registrationCapabilities.auditAutoFix, true);

    // 1. 不支持 autoFix 的旧节点
    const legacy = await createAndRegisterNode(app, headers, {
        supportsAuditAutoFix: false,
        workspaceId: 'ws-old',
    });
    const hb = await app.inject({
        method: 'POST',
        url: '/node-api/v1/heartbeat',
        headers: legacy.nodeHeaders,
        payload: { instanceId: legacy.instanceId },
    });
    assert.equal(hb.statusCode, 200);
    assert.equal(hb.json().registrationCapabilities?.auditAutoFix, true);

    const oldDetail = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${legacy.project.projectId}`,
        headers,
    });
    assert.equal(oldDetail.statusCode, 200);
    assert.equal(oldDetail.json().supportsAuditAutoFix, false);

    // 手动触发 autoFix: true 被 409 拦截
    const rejected = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${legacy.project.projectId}/commands`,
        headers,
        payload: {
            idempotencyKey: 'audit-old-autofix',
            operation: 'audit',
            payload: { targetPath: '.', note: '', autoFix: true },
        },
    });
    assert.equal(rejected.statusCode, 409, rejected.body);

    // 2. 支持 autoFix 的新节点
    const modern = await createAndRegisterNode(app, headers, {
        supportsAuditAutoFix: true,
        workspaceId: 'ws-new',
    });
    const newDetail = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${modern.project.projectId}`,
        headers,
    });
    assert.equal(newDetail.statusCode, 200);
    assert.equal(newDetail.json().supportsAuditAutoFix, true);

    const accepted = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${modern.project.projectId}/commands`,
        headers,
        payload: {
            idempotencyKey: 'audit-new-autofix',
            operation: 'audit',
            payload: { targetPath: '.', note: '', autoFix: true },
        },
    });
    assert.equal(accepted.statusCode, 202, accepted.body);
    assert.equal(accepted.json().command.payload.autoFix, true);
});

test('Central: 定时审查计划支持 autoFix，旧节点自动跳过不降级，新节点透传 autoFix: true', async (t) => {
    const { app, headers, setClock } = await setupCentral(t, '2026-12-04T08:50:00.000Z');
    const legacy = await createAndRegisterNode(app, headers, {
        supportsAuditAutoFix: false,
        workspaceId: 'ws-sched-old',
    });
    const modern = await createAndRegisterNode(app, headers, {
        supportsAuditAutoFix: true,
        workspaceId: 'ws-sched-new',
    });

    for (const target of [legacy, modern]) {
        const res = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${target.project.projectId}/audit-plans`,
            headers,
            payload: {
                name: '每日自动修',
                enabled: true,
                startTime: '09:00',
                timeZone: 'UTC',
                recurrence: { kind: 'daily' },
                note: '',
                auditMode: 'economy',
                autoFix: true,
            },
        });
        assert.equal(res.statusCode, 201, res.body);
        assert.equal(res.json().auditPlan.autoFix, true);
        assert.equal(
            Boolean(res.json().auditPlan.autoFixUnsupported),
            target === legacy,
        );
    }

    // 推进时钟至 09:05，旧节点 poll 不应派发（绝不降级成 autoFix: false），新节点应派发 autoFix: true
    setClock('2026-12-04T09:05:00.000Z');
    const oldPoll = await app.inject({
        method: 'POST',
        url: '/node-api/v1/commands/poll',
        headers: legacy.nodeHeaders,
        payload: {
            instanceId: legacy.instanceId,
            scheduledAuditWorkspaces: ['ws-sched-old'],
            supportsScheduledAuditNotes: true,
        },
    });
    assert.equal(oldPoll.statusCode, 200, oldPoll.body);
    assert.equal(oldPoll.json().commands.length, 0);

    const oldView = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${legacy.project.projectId}`,
        headers,
    });
    assert.equal(oldView.json().auditPlans[0].autoFixUnsupported, true);
    assert.match(oldView.json().auditPlans[0].lastRun?.reason ?? '', /SCHEDULE_AUTO_FIX_UNSUPPORTED/);

    const newPoll = await app.inject({
        method: 'POST',
        url: '/node-api/v1/commands/poll',
        headers: modern.nodeHeaders,
        payload: {
            instanceId: modern.instanceId,
            scheduledAuditWorkspaces: ['ws-sched-new'],
            supportsScheduledAuditNotes: true,
        },
    });
    assert.equal(newPoll.statusCode, 200, newPoll.body);
    assert.equal(newPoll.json().commands.length, 1);
    assert.equal(newPoll.json().commands[0].operation, 'audit');
    assert.equal(newPoll.json().commands[0].payload.autoFix, true);
});

test('Central: 事件按 operation 校验 AuditStage、阶段二拒绝 discardUnpublishedAudit 及 queue?resolution 过滤', async (t) => {
    const { app, headers } = await setupCentral(t);
    const modern = await createAndRegisterNode(app, headers, {
        supportsAuditAutoFix: true,
        workspaceId: 'ws-ops',
    });

    // 1. 发起 audit 指令并上报 AuditStage（接受）与 ApprovalStage（拒绝）
    const created = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${modern.project.projectId}/commands`,
        headers,
        payload: {
            idempotencyKey: 'audit-stage-check',
            operation: 'audit',
            payload: { targetPath: '.', note: '', autoFix: true },
        },
    });
    const cmdId = created.json().command.commandId;
    await app.inject({
        method: 'POST',
        url: `/node-api/v1/commands/${cmdId}/ack`,
        headers: modern.nodeHeaders,
        payload: { instanceId: modern.instanceId },
    });

    const okEvent = await app.inject({
        method: 'POST',
        url: '/node-api/v1/events',
        headers: modern.nodeHeaders,
        payload: {
            instanceId: modern.instanceId,
            events: [
                {
                    commandId: cmdId,
                    sequence: 1,
                    type: 'progress',
                    stage: 'auto_fix_apply',
                    stages: [
                        { stage: 'audit_review', status: 'completed' },
                        { stage: 'auto_fix_apply', status: 'running' },
                    ],
                },
            ],
        },
    });
    assert.equal(okEvent.statusCode, 200, okEvent.body);

    const badEvent = await app.inject({
        method: 'POST',
        url: '/node-api/v1/events',
        headers: modern.nodeHeaders,
        payload: {
            instanceId: modern.instanceId,
            events: [
                {
                    commandId: cmdId,
                    sequence: 2,
                    type: 'progress',
                    stage: 'gate_checks',
                },
            ],
        },
    });
    assert.equal(badEvent.statusCode, 422, badEvent.body);

    // 2. 进入 recovery_required 且快照处于阶段二 auto_fixing 时，discardUnpublishedAudit 必须返回 409
    await app.inject({
        method: 'POST',
        url: '/node-api/v1/events',
        headers: modern.nodeHeaders,
        payload: {
            instanceId: modern.instanceId,
            events: [
                {
                    commandId: cmdId,
                    sequence: 2,
                    type: 'recovery_required',
                    result: {
                        outcome: {
                            status: 'RECOVERY_REQUIRED',
                            reason: 'RESTORE_INCOMPLETE',
                            detail: 'stage2 interrupted',
                        },
                        delivery: { state: 'unknown' },
                    },
                },
            ],
        },
    });

    const pubSnap = await app.inject({
        method: 'POST',
        url: '/node-api/v1/snapshots',
        headers: modern.nodeHeaders,
        payload: {
            instanceId: modern.instanceId,
            snapshot: {
                projectId: modern.project.projectId,
                bindingGeneration: modern.project.bindingGeneration,
                projectConfigRevision: modern.project.projectConfigRevision,
                snapshotSequence: 1,
                vcsSnapshot: 'git:rev1',
                collectedAt: '2026-12-04T09:00:00.000Z',
                currentBase: 'rev1',
                counts: { open: 1, closed: 1 },
                queue: [
                    {
                        id: '2026-12/auto-1',
                        title: 'Auto Fixed Issue',
                        owner: 'tester',
                        status: 'closed',
                        resolution: 'auto_fixed',
                        health: 'ok',
                        tags: [],
                        targetFiles: ['src/a.js'],
                        createdAt: '2026-12-04T09:00:00.000Z',
                    },
                    {
                        id: '2026-12/open-1',
                        title: 'Open Issue',
                        owner: 'tester',
                        status: 'open',
                        health: 'ok',
                        tags: [],
                        targetFiles: ['src/b.js'],
                        createdAt: '2026-12-04T09:00:00.000Z',
                    },
                ],
                findings: [],
                audits: [],
                errors: [],
                auditLease: {
                    auditId: '20261204-090000-repo',
                    state: 'releasable',
                    trigger: 'manual',
                    createdAt: '2026-12-04T09:00:00.000Z',
                    owner: 'tester',
                    baseRevision: 'rev1',
                    targetPath: '',
                    autoFix: true,
                    phase: 'auto_fixing',
                },
            },
        },
    });
    assert.equal(pubSnap.statusCode, 200, pubSnap.body);

    const discardRejected = await app.inject({
        method: 'POST',
        url: `/api/v1/commands/${cmdId}/recover`,
        headers,
        payload: { confirmStopped: true, discardUnpublishedAudit: true },
    });
    assert.equal(discardRejected.statusCode, 409, discardRejected.body);

    // 3. GET /queue?resolution=auto_fixed 精准过滤且保留全量 counts
    const queueRes = await app.inject({
        method: 'GET',
        url: `/api/v1/projects/${modern.project.projectId}/queue?resolution=auto_fixed`,
        headers,
    });
    assert.equal(queueRes.statusCode, 200, queueRes.body);
    assert.deepEqual(
        queueRes.json().items.map((item) => item.id),
        ['2026-12/auto-1'],
    );
    assert.equal(queueRes.json().counts.open, 1);
    assert.equal(queueRes.json().counts.closed, 1);
});
