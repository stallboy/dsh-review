import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rename as fsRename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { AuditSchedules } from '../apps/server/dist/audit-schedule.js';
import { CentralDatabase } from '../apps/server/dist/database.js';
import { filterQueryParams, Snapshots } from '../apps/server/dist/snapshots.js';
import { LocalCentralProcess } from '../packages/dsh-plugin/dist/connection/local-process.js';
import { bindProject, registerNode, setupCentral } from './central-helpers.mjs';

function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} 超时（>${ms}ms）`)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

test('P2-10 回归 (AC-PLUGIN-CENTRAL-02): spawn 触发 error 时同步收口 exited，避免 start()/stop() 永久挂起', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'p2-10-local-proc-'));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));
    const entryFile = path.join(tmpDir, 'owned.js');
    await writeFile(entryFile, 'export {};\n', 'utf8');

    let exitCalls = 0;
    const missingBinary = path.join(tmpDir, 'nonexistent-node-binary-p2-10');
    const proc = new LocalCentralProcess(
        pathToFileURL(entryFile),
        () => {
            exitCalls += 1;
        },
        (_cmd, args, options) => spawn(missingBinary, args, options),
    );

    const startInput = {
        dataDir: path.join(tmpDir, 'data'),
        reviewIdentity: '审核者甲',
        password: 'a-long-test-password',
    };

    await assert.rejects(
        withTimeout(proc.start(startInput), 3000, '第一次 start()'),
        /无法启动本机中央进程/,
    );
    assert.equal(proc.running, false);
    assert.equal(exitCalls, 1);

    await withTimeout(proc.stop(), 1000, 'stop() 应立即返回');

    // 验证状态已彻底释放，后续重试不会误报“本机中央已经启动”或死锁队列
    await assert.rejects(
        withTimeout(proc.start(startInput), 3000, '第二次 start()'),
        /无法启动本机中央进程/,
    );
    assert.equal(proc.running, false);
    assert.equal(exitCalls, 2);
});

test('P2-12 回归 (AC-CENTRAL-02 / AC-CENTRAL-SCHEDULE-01): 未声明定时审查能力的未受理指令不阻塞同节点其他健康项目到期派发', async (t) => {
    let now = new Date('2026-11-17T17:59:00Z');
    const { app, headers } = await setupCentral(t, { clock: () => now });
    const node = await registerNode(app, 'node-p2-12', 'ws-a');

    // 同一节点同时登记两个工作区 ws-a 与 ws-b
    const registerBoth = await app.inject({
        method: 'POST',
        url: '/node-api/v1/register',
        headers: node.headers,
        payload: {
            protocolVersion: 1,
            instanceId: node.instanceId,
            pluginVersion: '0.3.0',
            dshVersion: '0.2.1',
            platform: 'linux',
            workspaces: [
                {
                    workspaceId: 'ws-a',
                    label: '工作区A',
                    vcsType: 'git',
                    target: 'main',
                    auditSelfTest: true,
                },
                {
                    workspaceId: 'ws-b',
                    label: '工作区B',
                    vcsType: 'git',
                    target: 'main',
                    auditSelfTest: true,
                },
            ],
        },
    });
    assert.equal(registerBoth.statusCode, 200, registerBoth.body);

    const projectA = await bindProject(app, headers, { ...node, workspaceId: 'ws-a' }, '项目A');
    const projectB = await bindProject(app, headers, { ...node, workspaceId: 'ws-b' }, '项目B');

    const createPlan = async (projectId, name, startTime) => {
        const res = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${projectId}/audit-plans`,
            headers,
            payload: {
                name,
                enabled: true,
                startTime,
                timeZone: 'Asia/Shanghai',
                recurrence: { kind: 'daily' },
                note: '',
            },
        });
        assert.equal(res.statusCode, 201, res.body);
        return res.json().auditPlan;
    };

    await createPlan(projectA.projectId, '项目A 02:00 计划', '02:00');
    await createPlan(projectB.projectId, '项目B 02:01 计划', '02:01');
    await createPlan(projectB.projectId, '项目B 02:02 计划', '02:02');

    const poll = async (scheduledAuditWorkspaces) => {
        const res = await app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                scheduledAuditWorkspaces,
                supportsScheduledAuditNotes: true,
            },
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json().commands;
    };

    // 1) 18:00Z：项目 A 到期，派发但尚未受理（保持 dispatched）
    now = new Date('2026-11-17T18:00:00Z');
    const firstPoll = await poll(['ws-a', 'ws-b']);
    assert.equal(firstPoll.length, 1);
    const cmdA = firstPoll[0];
    assert.equal(cmdA.projectId, projectA.projectId);
    assert.equal(cmdA.state, 'dispatched');

    // 2) 18:01Z：ws-a 暂未声明支持定时审查，仅 ws-b 具备能力；不得因 cmdA 阻断项目 B 到期派发
    now = new Date('2026-11-17T18:01:00Z');
    const secondPoll = await poll(['ws-b']);
    assert.equal(secondPoll.length, 1, '健康项目 B 的到期定时审查不应被 ws-a 未受理指令饿死');
    const cmdB = secondPoll[0];
    assert.equal(cmdB.projectId, projectB.projectId);
    assert.ok(cmdB.scheduledAudit);

    // cmdA 仍保留在 dispatched 等待期，未被提前错误取消
    const cmdADetail = (
        await app.inject({ url: `/api/v1/commands/${cmdA.commandId}`, headers })
    ).json().command;
    assert.equal(cmdADetail.state, 'dispatched');

    // 3) 受理并完成 cmdB 后，ws-a 恢复能力即可正常继续派发 cmdA
    const ackB = await app.inject({
        method: 'POST',
        url: `/node-api/v1/commands/${cmdB.commandId}/ack`,
        headers: node.headers,
        payload: { instanceId: node.instanceId, supportsScheduledAuditNotes: true },
    });
    assert.equal(ackB.statusCode, 200, ackB.body);
    assert.equal(ackB.json().command.state, 'accepted');

    const finishB = await app.inject({
        method: 'POST',
        url: '/node-api/v1/events',
        headers: node.headers,
        payload: {
            instanceId: node.instanceId,
            events: [
                {
                    commandId: cmdB.commandId,
                    sequence: 1,
                    type: 'result',
                    result: {
                        outcome: { status: 'COMMITTED', commitRevision: 'rev-b-1' },
                        delivery: { state: 'delivered', commitRevision: 'rev-b-1' },
                    },
                },
            ],
        },
    });
    assert.equal(finishB.statusCode, 200, finishB.body);

    const resumePoll = await poll(['ws-a', 'ws-b']);
    assert.equal(resumePoll.length, 1);
    assert.equal(resumePoll[0].commandId, cmdA.commandId);

    // 4) 若 cmdA 已进入 accepted（活跃执行态），节点级串行仍必须生效，即使后续轮询不含 ws-a 也不并发派发项目 B 02:02 计划
    const ackA = await app.inject({
        method: 'POST',
        url: `/node-api/v1/commands/${cmdA.commandId}/ack`,
        headers: node.headers,
        payload: { instanceId: node.instanceId, supportsScheduledAuditNotes: true },
    });
    assert.equal(ackA.statusCode, 200, ackA.body);
    assert.equal(ackA.json().command.state, 'accepted');

    now = new Date('2026-11-17T18:02:00Z');
    const whileRunning = await poll(['ws-b']);
    assert.deepEqual(whileRunning, []);
});

test('P2-14a 回归 (AC-CENTRAL-05): 按 QueryKind 白名单过滤缓存键参数，并在写入与快照推进时淘汰过期及多余 retired 查询', async (t) => {
    // 1) 白名单过滤单测覆盖全部 5 种 QueryKind
    assert.deepEqual(
        filterQueryParams('candidate', {
            id: '2026-11/fix',
            optionId: 'opt-1',
            patchId: '2',
            foo: 'bar',
            name: 'ignored',
        }),
        { id: '2026-11/fix', optionId: 'opt-1', patchId: '2' },
    );
    assert.deepEqual(
        filterQueryParams('patch', { id: '2026-11/fix', name: '001.patch', from: '1', noise: 'x' }),
        { id: '2026-11/fix', name: '001.patch' },
    );
    assert.deepEqual(
        filterQueryParams('diff', {
            id: '2026-11/fix',
            from: '1',
            to: '2',
            optionId: 'opt-a',
            patchId: '2',
            extra: 'drop',
        }),
        { id: '2026-11/fix', from: '1', to: '2', optionId: 'opt-a', patchId: '2' },
    );
    assert.deepEqual(
        filterQueryParams('audit', { id: '20261116-001', optionId: 'drop', noise: '1' }),
        { id: '20261116-001' },
    );
    assert.deepEqual(filterQueryParams('reviewers', { id: 'drop', any: 'value' }), {});
    assert.deepEqual(
        filterQueryParams('findings', {
            scope: 'src',
            statuses: 'open',
            paused: 'false',
            verification: 'in_progress',
            resolution: 'approved',
            owner: '审核者甲',
            text: 'auth',
            findingId: 'F-1',
            extra: 'drop',
        }),
        {
            scope: 'src',
            statuses: 'open',
            paused: 'false',
            verification: 'in_progress',
            resolution: 'approved',
            owner: '审核者甲',
            text: 'auth',
            findingId: 'F-1',
        },
    );

    // 2) HTTP 与 SQLite 端到端验证：无关参数复用同一缓存键、retired 受上限约束、快照/配置推进淘汰旧记录
    const { app, headers } = await setupCentral(t);
    const node = await registerNode(app, 'node-p2-14a', 'ws-14a', {
        auditSelfTest: true,
        executionConfigHash: 'a'.repeat(64),
    });
    const project = await bindProject(app, headers, node, '缓存测试项目');

    const publish = (sequence, vcsSnapshot, projectConfigRevision = 1) =>
        app.inject({
            method: 'POST',
            url: '/node-api/v1/snapshots',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                snapshot: {
                    projectId: project.projectId,
                    bindingGeneration: 1,
                    projectConfigRevision,
                    snapshotSequence: sequence,
                    vcsSnapshot,
                    collectedAt: '2026-11-16T06:00:00.000Z',
                    queue: [],
                    findings: [],
                    audits: [],
                    errors: [],
                },
            },
        });
    const report = (result) =>
        app.inject({
            method: 'POST',
            url: '/node-api/v1/queries/results',
            headers: node.headers,
            payload: { instanceId: node.instanceId, results: [result] },
        });
    const countQueries = (state) =>
        state
            ? Number(
                  app.database.sql
                      .prepare(
                          'SELECT COUNT(*) AS count FROM queries WHERE project_id=? AND state=?',
                      )
                      .get(project.projectId, state).count,
              )
            : Number(
                  app.database.sql
                      .prepare('SELECT COUNT(*) AS count FROM queries WHERE project_id=?')
                      .get(project.projectId).count,
              );

    assert.equal((await publish(1, 'snap-1')).statusCode, 200);

    // 携带不同无关参数的同一 candidate 查询必须命中同一 pending query 且下发给节点时已剥离无关参数
    const q1 = await app.inject({
        url: `/api/v1/projects/${project.projectId}/candidate?id=2026-11/fix&foo=1&utm=abc`,
        headers,
    });
    const q2 = await app.inject({
        url: `/api/v1/projects/${project.projectId}/candidate?id=2026-11/fix&bar=2&noise=xyz`,
        headers,
    });
    assert.equal(q1.statusCode, 202);
    assert.equal(q2.statusCode, 202);
    assert.equal(q2.json().queryId, q1.json().queryId);

    const polled = await app.inject({
        method: 'POST',
        url: '/node-api/v1/commands/poll',
        headers: node.headers,
        payload: { instanceId: node.instanceId },
    });
    assert.equal(polled.statusCode, 200);
    assert.deepEqual(polled.json().queries[0].params, { id: '2026-11/fix' });

    assert.equal(
        (
            await report({
                queryId: q1.json().queryId,
                vcsSnapshot: 'snap-1',
                status: 'ready',
                data: { title: '命中白名单缓存' },
            })
        ).statusCode,
        200,
    );
    const cachedHit = await app.inject({
        url: `/api/v1/projects/${project.projectId}/candidate?id=2026-11/fix&unrelated=999`,
        headers,
    });
    assert.equal(cachedHit.statusCode, 200);
    assert.equal(cachedHit.json().data.title, '命中白名单缓存');

    // reviewers 端点无关参数全部忽略并复用同一查询记录
    const rev1 = await app.inject({
        url: `/api/v1/projects/${project.projectId}/reviewers?id=should-ignore&x=1`,
        headers,
    });
    const rev2 = await app.inject({
        url: `/api/v1/projects/${project.projectId}/reviewers?y=2`,
        headers,
    });
    assert.equal(rev1.statusCode, 202);
    assert.equal(rev2.statusCode, 202);
    assert.equal(rev2.json().queryId, rev1.json().queryId);

    // 同一快照下多次失败重试：retired 记录数量受上限约束，不会无限膨胀，且刚退休查询的迟到回报仍返回 200
    let lastRetiredId = '';
    const flakyUrl = `/api/v1/projects/${project.projectId}/candidate?id=2026-11/flaky`;
    for (let i = 0; i < 24; i++) {
        const pending = await app.inject({ url: flakyUrl, headers });
        assert.equal(pending.statusCode, 202);
        const currentId = pending.json().queryId;
        assert.equal(
            (
                await report({
                    queryId: currentId,
                    vcsSnapshot: 'snap-1',
                    status: 'error',
                    error: `temp-${i}`,
                })
            ).statusCode,
            200,
        );
        lastRetiredId = currentId;
    }
    const finalRetry = await app.inject({ url: flakyUrl, headers });
    assert.equal(finalRetry.statusCode, 202);
    assert.ok(
        countQueries('retired') <= 16,
        `retired 数量应受上限约束，实际=${countQueries('retired')}`,
    );
    assert.equal(
        (
            await report({
                queryId: lastRetiredId,
                vcsSnapshot: 'snap-1',
                status: 'error',
                error: 'late-duplicate',
            })
        ).statusCode,
        200,
    );

    // 3) 同 vcsSnapshot 推进序号时清理所有 retired，但保留当前版本 ready 缓存
    assert.equal((await publish(2, 'snap-1')).statusCode, 200);
    assert.equal(countQueries('retired'), 0);
    const stillCached = await app.inject({
        url: `/api/v1/projects/${project.projectId}/candidate?id=2026-11/fix`,
        headers,
    });
    assert.equal(stillCached.statusCode, 200);

    // 4) vcsSnapshot 推进至 snap-2 时淘汰全部 snap-1 查询记录
    assert.equal((await publish(3, 'snap-2')).statusCode, 200);
    assert.equal(countQueries(), 0);

    // 5) projectConfigRevision 推进时即使 vcsSnapshot 不变也淘汰旧配置查询记录
    const qSnap2 = await app.inject({
        url: `/api/v1/projects/${project.projectId}/candidate?id=2026-11/fix`,
        headers,
    });
    assert.equal(qSnap2.statusCode, 202);
    assert.equal(
        (
            await report({
                queryId: qSnap2.json().queryId,
                vcsSnapshot: 'snap-2',
                status: 'ready',
                data: { title: 'rev-1' },
            })
        ).statusCode,
        200,
    );
    assert.equal(countQueries(), 1);

    const reregister = await app.inject({
        method: 'POST',
        url: '/node-api/v1/register',
        headers: node.headers,
        payload: {
            protocolVersion: 1,
            instanceId: node.instanceId,
            pluginVersion: '0.3.0',
            dshVersion: '0.2.1',
            platform: 'linux',
            workspaces: [
                {
                    workspaceId: node.workspaceId,
                    label: node.workspaceId,
                    vcsType: 'git',
                    target: 'main',
                    auditSelfTest: true,
                    executionConfigHash: 'b'.repeat(64),
                },
            ],
        },
    });
    assert.equal(reregister.statusCode, 200, reregister.body);
    assert.equal(app.database.getProject(project.projectId).projectConfigRevision, 2);
    assert.equal((await publish(4, 'snap-2', 2)).statusCode, 200);
    assert.equal(countQueries(), 0);
});

test('P2-14b 回归 (AC-CENTRAL-05): putArtifact 已存在幂等跳过、EPERM/EBUSY 退避重试、失败清理 .tmp 与并发落盘复用', async (t) => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'p2-14b-artifacts-'));
    const database = new CentralDatabase(dataDir);
    const schedules = new AuditSchedules(database);
    t.after(async () => {
        database.close();
        await rm(dataDir, { recursive: true, force: true });
    });

    const artifactsDir = path.join(dataDir, 'artifacts');

    // 1) 瞬时 EBUSY / EPERM 重试后成功落盘且不残留 .tmp
    const bytes1 = Buffer.from('p2-14b-transient-retry-payload');
    const hash1 = sha256(bytes1);
    let renameCalls = 0;
    const retrySnapshots = new Snapshots(database, schedules, {
        rename: async (from, to) => {
            renameCalls += 1;
            if (renameCalls === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
            if (renameCalls === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' });
            return fsRename(from, to);
        },
    });
    await retrySnapshots.putArtifact(hash1, bytes1);
    assert.equal(renameCalls, 3);
    assert.deepEqual(await retrySnapshots.artifact(hash1), bytes1);
    assert.deepEqual(await readdir(artifactsDir), [hash1]);

    // 2) 目标文件已完整存在时幂等跳过磁盘重写，同时补齐 SQLite 索引记录
    database.sql.prepare('DELETE FROM artifacts WHERE hash=?').run(hash1);
    let writeCalls = 0;
    let skipRenameCalls = 0;
    const idempotentSnapshots = new Snapshots(database, schedules, {
        writeFile: async (...args) => {
            writeCalls += 1;
            return writeFile(...args);
        },
        rename: async (from, to) => {
            skipRenameCalls += 1;
            return fsRename(from, to);
        },
    });
    await idempotentSnapshots.putArtifact(hash1, bytes1);
    assert.equal(writeCalls, 0);
    assert.equal(skipRenameCalls, 0);
    assert.deepEqual(await idempotentSnapshots.artifact(hash1), bytes1);

    // 3) 永久性 rename 失败时必须清理 .tmp 且不得污染 artifacts 表
    const bytes2 = Buffer.from('p2-14b-permanent-fail-payload');
    const hash2 = sha256(bytes2);
    const failSnapshots = new Snapshots(database, schedules, {
        rename: async () => {
            throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        },
    });
    await assert.rejects(failSnapshots.putArtifact(hash2, bytes2), { code: 'EACCES' });
    const afterFailFiles = await readdir(artifactsDir);
    assert.equal(
        afterFailFiles.some((name) => name.endsWith('.tmp')),
        false,
        `rename 失败后不得残留 .tmp：${afterFailFiles.join(', ')}`,
    );
    assert.equal(afterFailFiles.includes(hash2), false);
    assert.equal(
        database.sql.prepare('SELECT 1 FROM artifacts WHERE hash=?').get(hash2),
        undefined,
    );

    // 4) 并发写导致 rename 遇 EPERM 但目标文件已由另一写者完整落盘时，安全复用目标并清理本轮 .tmp
    const bytes3 = Buffer.from('p2-14b-concurrent-winner-payload');
    const hash3 = sha256(bytes3);
    const concurrentSnapshots = new Snapshots(database, schedules, {
        rename: async (_from, to) => {
            await writeFile(String(to), bytes3, { mode: 0o600 });
            throw Object.assign(new Error('locked by concurrent writer'), { code: 'EPERM' });
        },
    });
    await concurrentSnapshots.putArtifact(hash3, bytes3);
    assert.deepEqual(await concurrentSnapshots.artifact(hash3), bytes3);
    const afterConcurrentFiles = await readdir(artifactsDir);
    assert.equal(
        afterConcurrentFiles.some((name) => name.endsWith('.tmp')),
        false,
        `并发复用后不得残留 .tmp：${afterConcurrentFiles.join(', ')}`,
    );
});
