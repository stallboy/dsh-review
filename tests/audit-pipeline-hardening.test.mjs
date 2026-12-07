import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { validateSnapshot } from '../packages/protocol/dist/index.js';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { registerAuditStageTools } from '../packages/dsh-plugin/dist/host/audit/stage-tools.js';
import {
    executeAuditCli,
    probeStageExecutors,
    toCodexStrictSchema,
} from '../packages/dsh-plugin/dist/host/audit/stage-runner.js';
import { AuditStageSession } from '../packages/dsh-plugin/dist/host/audit/stage-session.js';
import { runAuditSelfTest } from '../packages/dsh-plugin/dist/host/audit/self-test.js';
import {
    DEFAULT_SETTINGS,
    normalizeNodeExecutionSettings,
} from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { GitAdapter } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { ConnectionController } from '../packages/dsh-plugin/dist/connection/controller.js';
import { ManagedJournal } from '../packages/dsh-plugin/dist/managed/managed-journal.js';
import { ManagedNode } from '../packages/dsh-plugin/dist/managed/managed-node.js';
import { ManagedOperations } from '../packages/dsh-plugin/dist/managed/managed-operations.js';
import { createGitFixture, runCommand, testConcurrency } from './helpers.mjs';
import { bindProject, registerNode, setupCentral } from './central-helpers.mjs';

async function createSampleRepo(t) {
    const root = await createGitFixture();
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(root, '.ai-review', 'reviewers.yml'),
        'default_owner: alice\nrules: []\n',
        'utf8',
    );
    await writeFile(
        path.join(root, 'src', 'app.js'),
        [
            'export function parsePort(raw) {',
            '    return Number(raw);',
            '}',
            'export function buildUrl(host, port) {',
            ['    return `http://$', '{host}:$', '{port}`;'].join(''),
            '}',
        ].join('\n') + '\n',
        'utf8',
    );
    runCommand('git', ['add', '-A'], root);
    runCommand('git', ['commit', '-m', 'add sample app'], root);
    const baseRevision = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    return { root, baseRevision };
}

describe('audit-pipeline-hardening Batch 1', { concurrency: testConcurrency(3) }, () => {
    test('Batch 1：validateSnapshot 放行全仓审查 auditLease.targetPath="" 且拒绝控制字符', () => {
        const baseSnapshot = {
            projectId: 'proj-1',
            bindingGeneration: 1,
            projectConfigRevision: 1,
            vcsSnapshot: 'git:master:abc1234',
            snapshotSequence: 1,
            collectedAt: '2026-12-02T00:00:00.000Z',
            currentBase: 'abc1234',
            counts: {
                open: 0,
                human_takeover: 0,
                rejected: 0,
                closed: 0,
            },
            queue: [],
            audits: [],
            findings: [],
            errors: [],
            auditLease: {
                auditId: '20261202-015057-repo',
                targetPath: '',
                trigger: 'manual',
                baseRevision: 'abc1234',
                owner: 'alice',
                createdAt: '2026-12-02T00:00:00.000Z',
                state: 'active',
            },
        };
        const valid = validateSnapshot(baseSnapshot);
        assert.equal(valid.auditLease?.targetPath, '');

        assert.throws(
            () =>
                validateSnapshot({
                    ...baseSnapshot,
                    auditLease: { ...baseSnapshot.auditLease, targetPath: 'src\nfoo' },
                }),
            /auditLease\.targetPath/,
        );
    });

    test('Batch 1：中央视图暴露 recoveryCommand 且 recover 支持透传 discardUnpublishedAudit', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app, 'node-recover', 'ws-recover');
        const project = await bindProject(app, headers, node, 'recover-audit-proj');

        // 投递一条 audit 指令并上报 recovery_required
        const created = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/commands`,
            headers,
            payload: {
                operation: 'audit',
                payload: { targetPath: '.', note: '' },
                idempotencyKey: 'audit-recover-1',
            },
        });
        assert.equal(created.statusCode, 202, created.body);
        const commandId = created.json().command.commandId;

        const polled1 = await app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        assert.equal(polled1.statusCode, 200, polled1.body);
        assert.equal(polled1.json().commands.length, 1);

        const ackRes = await app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${commandId}/ack`,
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        assert.equal(ackRes.statusCode, 200, ackRes.body);

        const evRes = await app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                events: [
                    {
                        commandId,
                        sequence: 1,
                        type: 'recovery_required',
                        result: {
                            outcome: {
                                status: 'RECOVERY_REQUIRED',
                                reason: 'SYNC_STATE_UNKNOWN',
                                detail: '节点重启中断',
                                auditId: '20261202-000001-repo',
                            },
                            delivery: { state: 'not_required' },
                        },
                    },
                ],
            },
        });
        assert.equal(evRes.statusCode, 200, evRes.body);

        // 列表视图应直接携带 recoveryCommand
        const projectsRes = await app.inject({
            method: 'GET',
            url: '/api/v1/projects',
            headers,
        });
        assert.equal(projectsRes.statusCode, 200);
        const proj = projectsRes.json().projects.find((p) => p.projectId === project.projectId);
        assert.equal(proj?.recoveryCommand?.commandId, commandId);
        assert.equal(proj?.recoveryCommand?.operation, 'audit');

        // 请求带 discardUnpublishedAudit 的恢复，并在节点 poll 中原样收到
        const recRes = await app.inject({
            method: 'POST',
            url: `/api/v1/commands/${commandId}/recover`,
            headers,
            payload: { confirmStopped: true, discardUnpublishedAudit: true },
        });
        assert.equal(recRes.statusCode, 200, recRes.body);

        const polled2 = await app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        assert.equal(polled2.statusCode, 200, polled2.body);
        assert.deepEqual(polled2.json().recoveries, [commandId]);
        assert.deepEqual(polled2.json().recoveryOptions?.[commandId], {
            discardUnpublishedAudit: true,
        });
    });

    test('Batch 1：ManagedOperations.recover 仅在 discardUnpublishedAudit=true 时清理本轮未发布目录并释放租约', async (t) => {
        const { root, baseRevision } = await createSampleRepo(t);
        const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-recover-audit-'));
        const journal = new ManagedJournal(path.join(dataDir, 'journal.sqlite'));

        const branch = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
        const ops = new ManagedOperations({
            dataDir,
            journal,
            workspaces: [
                {
                    workspaceId: 'ws-1',
                    label: 'ws-1',
                    root,
                    vcsType: 'git',
                    target: branch,
                    settings: { runner: 'manual' },
                },
            ],
        });
        t.after(async () => {
            await ops.stop();
            journal.close();
            await rm(dataDir, { recursive: true, force: true });
        });

        const auditId = '20261202-015057-repo';
        // 构造未发布审查目录与持久租约（releasable，位于 ManagedOperations 使用的 ws-1-runtime.json）
        const auditDir = path.join(root, '.ai-review', 'audits', auditId);
        await mkdir(path.join(auditDir, 'evidence'), { recursive: true });
        await writeFile(path.join(auditDir, 'evidence', 'repro.txt'), 'proof\n', 'utf8');
        await mkdir(path.join(root, '.ai-review', '.tmp'), { recursive: true });
        await writeFile(path.join(root, '.ai-review', '.tmp', 'scratch.txt'), 'tmp\n', 'utf8');

        const leaseFile = path.join(dataDir, 'ws-1-runtime.json');
        await writeFile(
            leaseFile,
            JSON.stringify({
                leases: [
                    {
                        auditId,
                        root,
                        targetPath: '',
                        trigger: 'manual',
                        baseRevision,
                        owner: 'alice',
                        createdAt: new Date().toISOString(),
                        candidateIdsBefore: [],
                        state: 'releasable',
                        commandId: 'cmd-audit-1',
                    },
                ],
            }),
            'utf8',
        );
        await ops.init();

        const projectRecord = {
            projectId: 'proj-1',
            name: 'ws-1',
            nodeId: 'node-1',
            workspaceId: 'ws-1',
            bindingGeneration: 1,
            projectConfigRevision: 1,
            vcsType: 'git',
            target: branch,
            enabled: true,
        };
        const managedCommand = {
            commandId: 'cmd-audit-1',
            requestHash: 'a'.repeat(64),
            projectId: 'proj-1',
            nodeId: 'node-1',
            bindingGeneration: 1,
            projectConfigRevision: 1,
            actor: { userId: 'u1', reviewIdentity: 'alice' },
            operation: 'audit',
            payload: { targetPath: '.', note: '' },
            createdAt: new Date().toISOString(),
        };
        const previousResult = {
            outcome: {
                status: 'RECOVERY_REQUIRED',
                reason: 'SYNC_STATE_UNKNOWN',
                detail: '节点重启中断',
                auditId,
            },
            delivery: { state: 'not_required' },
        };
        journal.accept(managedCommand);
        journal.markExecuting('cmd-audit-1');
        journal.checkpoint('cmd-audit-1', {
            workspaceId: 'ws-1',
            kind: 'session',
            auditId,
            baseRevision,
            targetPath: '',
        });
        journal.emit('cmd-audit-1', 'recovery_required', ['节点重启中断'], previousResult);

        // 1. 不传 discardUnpublishedAudit 时应给出可操作引导而不擅自删除
        const noDiscard = await ops.recover(managedCommand, previousResult, projectRecord);
        assert.equal(noDiscard.outcome.status, 'RECOVERY_REQUIRED');
        assert.match(noDiscard.outcome.detail ?? '', /同时清理本轮未交付审查目录/);
        assert.equal(existsSync(auditDir), true);

        // 2. 存在其他无关 .ai-review/ 改动时，即使 discardUnpublishedAudit=true 也必须拒绝自动清理
        const otherFile = path.join(root, '.ai-review', 'unrelated.txt');
        await writeFile(otherFile, 'keep\n', 'utf8');
        const blockedByOther = await ops.recover(managedCommand, previousResult, projectRecord, {
            discardUnpublishedAudit: true,
        });
        assert.equal(blockedByOther.outcome.status, 'RECOVERY_REQUIRED');
        assert.equal(existsSync(auditDir), true);
        await rm(otherFile, { force: true });

        // 3. 仅剩本轮未发布目录时，discardUnpublishedAudit=true 安全清理并释放租约
        const recovered = await ops.recover(managedCommand, previousResult, projectRecord, {
            discardUnpublishedAudit: true,
        });
        assert.equal(recovered.outcome.status, 'ABORTED', JSON.stringify(recovered));
        assert.equal(existsSync(auditDir), false);
        assert.equal(existsSync(path.join(root, '.ai-review', '.tmp')), false);
    });
});

test('Batch 2：stageFallbackPolicy（on_failure / direct / never）、尾部错误提取、桌面子会话降级与会话级熔断', async (t) => {
    // 1. 归一化校验
    assert.equal(normalizeNodeExecutionSettings({}).stageFallbackPolicy, 'on_failure');
    assert.equal(
        normalizeNodeExecutionSettings({ stageFallbackPolicy: 'direct' }).stageFallbackPolicy,
        'direct',
    );
    assert.equal(
        normalizeNodeExecutionSettings({ stageFallbackPolicy: 'never' }).stageFallbackPolicy,
        'never',
    );
    assert.equal(
        normalizeNodeExecutionSettings({ stageFallbackPolicy: 'invalid' }).stageFallbackPolicy,
        'on_failure',
    );

    // 2. probeStageExecutors 按策略诚实探测
    const directProbe = probeStageExecutors(['codex'], 'nonexistent-dsh-xyz', {
        hasHostSubagent: true,
        fallbackPolicy: 'direct',
    });
    assert.deepEqual(directProbe.availableRunners, ['dsh-subagent']);

    const neverProbe = probeStageExecutors(['codex'], 'nonexistent-dsh-xyz', {
        hasHostSubagent: true,
        fallbackPolicy: 'never',
    });
    assert.equal(neverProbe.availableRunners.includes('dsh-subagent'), false);

    // 3. executeAuditCli：never 策略禁止降级并提取尾部真实错误（忽略前导 banner）
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-fallback-test-'));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));
    const fakeCodexScript = path.join(tmpDir, 'fake-codex.mjs');
    await writeFile(
        fakeCodexScript,
        [
            'console.error("OpenAI Codex v0.118.0 (research preview)");',
            'console.error("--------");',
            'console.error("workdir: /tmp");',
            'console.error("model: gpt-5");',
            'console.error("session id: 12345");',
            'console.error("--------");',
            'console.error("user");',
            'console.error("x".repeat(500));',
            'console.error("ERROR: 429 rate_limit_exceeded on upstream gateway");',
            'process.exit(1);',
        ].join('\n'),
        'utf8',
    );
    // 用假 dsh 测 executeAuditCli 的尾部诊断提取与 hostSubagent 降级
    const hostCalls = [];
    const hostSubagent = async (req) => {
        hostCalls.push(req.stage);
        return {
            ok: true,
            output: { leads: [], coverage: ['host-subagent-ok'], limits: [] },
        };
    };

    const prevPath = process.env.PATH;
    const emptyBin = path.join(tmpDir, 'empty-bin');
    await mkdir(emptyBin, { recursive: true });
    process.env.PATH = emptyBin;
    try {
        const neverRes = await executeAuditCli({
            stage: 'scan',
            runner: 'codex',
            cwd: tmpDir,
            prompt: 'test',
            schema: { type: 'object' },
            timeoutMs: 10_000,
            signal: new AbortController().signal,
            dshCommand: 'nonexistent-dsh-xyz',
            fallbackPolicy: 'never',
            hostSubagent,
        });
        assert.equal(neverRes.ok, false);
        assert.equal(neverRes.reason, 'unavailable');
        assert.equal(hostCalls.length, 0);

        const onFailureRes = await executeAuditCli({
            stage: 'scan',
            runner: 'codex',
            cwd: tmpDir,
            prompt: 'test',
            schema: { type: 'object' },
            timeoutMs: 10_000,
            signal: new AbortController().signal,
            dshCommand: 'nonexistent-dsh-xyz',
            fallbackPolicy: 'on_failure',
            hostSubagent,
        });
        assert.equal(onFailureRes.ok, true);
        assert.equal(onFailureRes.executorUsed, 'dsh-subagent');
        assert.equal(onFailureRes.degradedFrom, 'codex');
        assert.equal(hostCalls.length, 1);

        // 直接用假 dsh 脚本触发非零退出验证尾部错误保留（不被前 300 字符 banner 截断）
        const tailFail = await executeAuditCli({
            stage: 'scan',
            runner: 'dsh-subagent',
            cwd: tmpDir,
            prompt: 'test',
            schema: { type: 'object' },
            timeoutMs: 10_000,
            signal: new AbortController().signal,
            dshCommand: `"${process.execPath}" "${fakeCodexScript}"`,
            fallbackPolicy: 'on_failure',
        });
        assert.equal(tailFail.ok, false);
        assert.match(tailFail.diagnostic, /429 rate_limit_exceeded/);
    } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
    }

    // 4. AuditStageSession 会话级熔断：auth 不可用首次即跳闸并同次自动回退至 dsh-subagent，后续同会话直接跳过已熔断的 codex
    const { root, baseRevision } = await createSampleRepo(t);
    const runnerCalls = [];
    const session = new AuditStageSession({
        auditId: '20261202-100001-cb',
        root,
        scope: '.',
        baseRevision,
        trigger: 'manual',
        owner: 'alice',
        note: '',
        deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        vcs: new GitAdapter(root),
        store: new ReviewStore(root),
        stageExecutors: ['codex'],
        stageFallbackPolicy: 'on_failure',
        executor: async (req) => {
            runnerCalls.push(req.runner);
            if (req.runner === 'codex') {
                return {
                    ok: false,
                    reason: 'auth',
                    diagnostic: 'codex auth missing',
                    executorUsed: 'codex',
                };
            }
            return {
                ok: true,
                executorUsed: 'dsh-subagent',
                output: { leads: [], coverage: ['ok'], limits: [] },
            };
        },
    });
    const r1 = await session.runScan({ taskScope: ['.'] }, new AbortController().signal);
    assert.equal(r1.ok, true);
    assert.equal(r1.executorUsed, 'dsh-subagent');
    assert.equal(r1.degradedFrom, 'codex');
    assert.deepEqual([...session.getFailedRunners().keys()], ['codex']);

    const r2 = await session.runScan({ taskScope: ['.'] }, new AbortController().signal);
    assert.equal(r2.ok, true);
    assert.equal(r2.executorUsed, 'dsh-subagent');
    assert.deepEqual(runnerCalls, ['codex', 'dsh-subagent', 'dsh-subagent']);
});

describe('audit-pipeline-hardening Batch 2-4', { concurrency: testConcurrency(4) }, () => {
    test('Batch 2：桌面可见审查会话 handleAuditSession 将阶段关键日志实时写入跟踪 Job', async (t) => {
        const { root } = await createSampleRepo(t);
        const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-session-log-'));
        t.after(() => rm(stateDir, { recursive: true, force: true }));

        let settings = {
            ...DEFAULT_SETTINGS,
            repoRoot: root,
            owner: 'alice',
            vcsType: 'git',
            stageExecutors: [],
        };
        const api = new ReviewApi({
            settings,
            saveSettings: async (next) => {
                settings = next;
                return next;
            },
            statePath: path.join(stateDir, 'runtime-state.json'),
            leaseFile: path.join(stateDir, 'leases.json'),
            recoveryFile: path.join(stateDir, 'recovery.json'),
            createAuditSession: async ({ onCreated }) => {
                await onCreated?.('sess-log-1');
                return { sessionId: 'sess-log-1' };
            },
            auditStageExecutor: async () => ({
                ok: true,
                executorUsed: 'dsh-subagent',
                output: { leads: [], coverage: ['logged'], limits: [] },
            }),
        });
        await api.init();
        t.after(() => api.closeAudit());

        const startRes = await api.invoke({
            method: 'POST',
            path: '/audit/session',
            body: { targetPath: '.', note: '' },
        });
        assert.equal(startRes.status, 202, JSON.stringify(startRes.body));
        const { jobId, sessionId } = startRes.body;

        await api.runAuditScan(sessionId, { taskScope: ['.'] }, new AbortController().signal);

        const jobRes = await api.invoke({
            method: 'GET',
            path: `/jobs/${jobId}`,
        });
        assert.equal(jobRes.status, 200);
        const log = jobRes.body.log ?? jobRes.body.job?.log ?? [];
        assert.ok(log.some((line) => line.includes('[stage] 已启动可见审查会话 sess-log-1')));
        assert.ok(log.some((line) => line.includes('[stage] 完成 scan-1')));
    });

    test('Batch 3 & 4：对象入参、expectationIndexes 强校验、双轨 evidence/artifacts、小批量 verify、死线收缩与重启持久态收尾', async (t) => {
        const { root, baseRevision } = await createSampleRepo(t);
        const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-state-persist-'));
        t.after(() => rm(stateDir, { recursive: true, force: true }));
        const auditId = '20261202-110001-dual';
        const stateFile = path.join(stateDir, `audit-state-${auditId}.json`);

        // 预置归档取证产物
        const artifactRel = `.ai-review/audits/${auditId}/evidence/verify-proof.txt`;
        await mkdir(path.dirname(path.join(root, artifactRel)), { recursive: true });
        await writeFile(path.join(root, artifactRel), 'repro output ok\n', 'utf8');

        const session = new AuditStageSession({
            auditId,
            root,
            scope: '.',
            baseRevision,
            trigger: 'manual',
            owner: 'alice',
            note: '必须检查端口解析边界',
            deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            vcs: new GitAdapter(root),
            store: new ReviewStore(root),
            stageExecutors: [],
            stateFilePath: stateFile,
            executor: async (req) => {
                if (req.stage === 'scan') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            leads: [
                                {
                                    leadId: 'lead-port',
                                    entry: 'parsePort',
                                    path: 'src/app.js',
                                    line: 2,
                                    precondition: 'raw 为非数字',
                                    expected: '返回错误',
                                    impact: '返回 NaN 污染 URL',
                                    priorityHint: 'P1',
                                },
                                {
                                    leadId: 'lead-url',
                                    entry: 'buildUrl',
                                    path: 'src/app.js',
                                    line: 5,
                                    precondition: 'host 包含空白',
                                    expected: '校验 host',
                                    impact: '构造非法 URL',
                                    priorityHint: 'P2',
                                },
                            ],
                            coverage: ['src/app.js'],
                            limits: [],
                        },
                    };
                }
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: {
                        results: [
                            {
                                subjectId: 'lead-port',
                                verdict: 'confirmed',
                                reason: 'parsePort 未校验 NaN',
                                evidence: [
                                    {
                                        path: 'src/app.js',
                                        line: 2,
                                        excerpt: 'return Number(raw);',
                                        reason: '直接强制转换未判 NaN',
                                    },
                                    {
                                        path: artifactRel,
                                        line: 1,
                                        excerpt: 'repro output ok',
                                        reason: '误放进 evidence 的归档路径应被拒绝',
                                    },
                                ],
                                artifacts: [
                                    { path: artifactRel, summary: '端口 NaN 复现输出' },
                                    {
                                        path: `.ai-review/audits/${auditId}/evidence/missing.txt`,
                                        summary: '不存在文件',
                                    },
                                ],
                            },
                            {
                                subjectId: 'lead-url',
                                verdict: 'refuted',
                                reason: '调用方已保证 host 合法',
                                evidence: [
                                    {
                                        path: 'src/app.js',
                                        line: 5,
                                        excerpt: ['return `http://$', '{host}:$', '{port}`;'].join(
                                            '',
                                        ),
                                        reason: '仅拼接已校验入参',
                                    },
                                ],
                                artifacts: [],
                            },
                        ],
                    },
                };
            },
        });

        // 1. 注册工具测试：支持对象入参，不强制 JSON.stringify
        const tools = new Map();
        registerAuditStageTools(
            {
                register: (def) => {
                    tools.set(def.name, def);
                    return () => {};
                },
            },
            {
                runAuditHistoryReview: (_sid, task, sig, runner) =>
                    session.runHistoryReview(task, sig, runner),
                runAuditScan: (_sid, task, sig, runner) => session.runScan(task, sig, runner),
                runAuditVerify: (_sid, task, sig, runner) => session.runVerify(task, sig, runner),
                runAuditPatch: (_sid, task, sig, runner) => session.runPatch(task, sig, runner),
                publishAuditStages: (_sid, pub, sig) => session.publish(pub, sig),
                queryAuditHistory: () => session.queryHistory(),
            },
        );
        const scanTool = tools.get('auditScan');
        const scanToolRaw = await scanTool.execute(
            { taskScope: ['src/'], scenarios: ['边界检查'] },
            { agent: { session: { id: 'sess-1' } }, signal: new AbortController().signal },
        );
        const scanToolRes = JSON.parse(scanToolRaw.json);
        assert.equal(scanToolRes.ok, true);
        assert.equal(scanToolRes.taskId, 'scan-1');
        assert.equal(scanToolRes.leads.length, 2);
        assert.equal(scanToolRes.leads[0].priorityHint, 'P1');
        assert.equal(existsSync(stateFile), true);

        // 2. requirementIndexes 传字符串直接抛错且不消耗 taskSeq
        await assert.rejects(
            () =>
                session.runVerify(
                    {
                        items: [
                            {
                                subjectId: 'lead-port',
                                question: '核实端口解析边界',
                                requirementIndexes: ['端口必须合法'],
                            },
                        ],
                    },
                    new AbortController().signal,
                ),
            /必须是非负整数下标/,
        );

        // 3. 批量 verify：双轨 evidence/artifacts 校验与独立性降级标记生效
        const batchRes = await session.runVerify(
            {
                items: [
                    {
                        subjectId: 'lead-port',
                        question: 'parsePort 对非数字输入是否返回 NaN？',
                        requirementIndexes: [0],
                    },
                    {
                        subjectId: 'lead-url',
                        question: 'buildUrl 是否校验包含空白的 host？',
                        requirementIndexes: [],
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(batchRes.ok, true);
        assert.equal(batchRes.independenceDegraded, true);
        assert.equal(batchRes.completedResults[0].verdict, 'confirmed');
        assert.equal(batchRes.completedResults[0].evidence.length, 1);
        assert.equal(batchRes.completedResults[0].evidenceErrors.length, 1);
        assert.equal(batchRes.completedResults[0].artifacts.length, 1);
        assert.equal(batchRes.completedResults[0].artifacts[0].path, artifactRel);
        assert.equal(batchRes.completedResults[0].artifactErrors.length, 1);
        assert.equal(batchRes.completedResults[1].verdict, 'refuted');

        // 4. 模拟进程重启：新建 ReviewApi 与持久化租约（releasable，无 stageSeal），调 /audit/finalize 自动基于持久态收缩发布
        const runtimeStateFile = path.join(stateDir, 'runtime-state.json');
        await writeFile(
            runtimeStateFile,
            JSON.stringify({
                leases: [
                    {
                        auditId,
                        root,
                        targetPath: '',
                        trigger: 'manual',
                        baseRevision,
                        owner: 'alice',
                        createdAt: new Date().toISOString(),
                        candidateIdsBefore: [],
                        state: 'releasable',
                    },
                ],
            }),
            'utf8',
        );
        let apiSettings = { ...DEFAULT_SETTINGS, repoRoot: root, owner: 'alice', vcsType: 'git' };
        const api = new ReviewApi({
            settings: apiSettings,
            saveSettings: async (next) => {
                apiSettings = next;
                return next;
            },
            statePath: runtimeStateFile,
        });
        await api.init();
        t.after(() => api.closeAudit());

        const finRes = await api.invoke({
            method: 'POST',
            path: '/audit/finalize',
            body: { auditId },
        });
        assert.equal(finRes.status, 202, JSON.stringify(finRes.body));
        let job = finRes.body.job;
        const deadline = Date.now() + 30_000;
        while (job.status === 'running' && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 30));
            const poll = await api.invoke({
                method: 'GET',
                path: `/jobs/${finRes.body.jobId}`,
            });
            job = poll.body.job ?? poll.body;
        }
        assert.equal(job.status, 'succeeded', JSON.stringify(job));
        assert.equal(job.result.status, 'COMMITTED', JSON.stringify(job.result));
        assert.equal(job.result.issues.length, 1);
        // 发布后已清理临时持久化阶段状态
        assert.equal(existsSync(stateFile), false);

        // 归档产物说明应写入最终 review.md
        const issueId = job.result.issues[0];
        const reviewMd = await readFile(
            path.join(root, '.ai-review', issueId, 'review.md'),
            'utf8',
        );
        assert.match(reviewMd, /verify-proof\.txt/);
    });

    test('Batch 4：死线收缩阻断剩余不足 8 分钟时开启新 patch 子阶段', async (t) => {
        const { root, baseRevision } = await createSampleRepo(t);
        const session = new AuditStageSession({
            auditId: '20261202-120001-cutoff',
            root,
            scope: '.',
            baseRevision,
            trigger: 'manual',
            owner: 'alice',
            note: '',
            // 仅剩 3 分钟
            deadlineAt: new Date(Date.now() + 3 * 60_000).toISOString(),
            vcs: new GitAdapter(root),
            store: new ReviewStore(root),
            stageExecutors: [],
            executor: async (req) => {
                if (req.stage === 'scan') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            leads: [
                                {
                                    leadId: 'lead-1',
                                    entry: 'parsePort',
                                    path: 'src/app.js',
                                    line: 2,
                                    precondition: 'raw 非法',
                                    expected: '报错',
                                    impact: 'NaN',
                                },
                            ],
                            coverage: ['src/app.js'],
                            limits: [],
                        },
                    };
                }
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: {
                        results: [
                            {
                                subjectId: 'lead-1',
                                verdict: 'confirmed',
                                reason: 'parsePort 返回 NaN',
                                evidence: [
                                    {
                                        path: 'src/app.js',
                                        line: 2,
                                        excerpt: 'return Number(raw);',
                                        reason: '无校验',
                                    },
                                ],
                            },
                        ],
                    },
                };
            },
        });

        const scanRes = await session.runScan({ taskScope: ['.'] }, new AbortController().signal);
        assert.equal(scanRes.clock.shouldWrapUp, true);

        await session.runVerify(
            { items: [{ subjectId: 'lead-1', question: 'parsePort 是否未判 NaN？' }] },
            new AbortController().signal,
        );
        const patchRes = await session.runPatch(
            {
                items: [
                    {
                        subjectId: 'lead-1',
                        allowedPaths: ['src/app.js'],
                        gateCommands: ['node -v'],
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(patchRes.ok, false);
        assert.equal(patchRes.stopReason, 'patch_cutoff');
        assert.match(patchRes.diagnostic, /死线收缩/);
    });

    test('冒烟与核查补齐：Codex 严格 Schema 转换、桌面宿主懒探测、audit-finalize 解除待恢复审查、syncError 与未核验兜底', async (t) => {
        // 1. toCodexStrictSchema 递归补齐 additionalProperties:false 且所有可选键进入 required 并可空
        const strict = toCodexStrictSchema({
            type: 'object',
            properties: {
                leads: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            leadId: { type: 'string' },
                            priorityHint: { type: 'string', enum: ['P0', 'P1'] },
                        },
                        required: ['leadId'],
                    },
                },
                artifacts: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: { path: { type: 'string' } },
                        required: ['path'],
                    },
                },
            },
            required: ['leads'],
        });
        assert.equal(strict.additionalProperties, false);
        assert.deepEqual(strict.required, ['leads', 'artifacts']);
        assert.ok(Array.isArray(strict.properties.artifacts.anyOf));
        const itemSchema = strict.properties.leads.items;
        assert.equal(itemSchema.additionalProperties, false);
        assert.deepEqual(itemSchema.required, ['leadId', 'priorityHint']);
        assert.ok(Array.isArray(itemSchema.properties.priorityHint.anyOf));

        // 2. validateSnapshot 拒绝 auditLease.targetPath 路径穿越
        assert.throws(
            () =>
                validateSnapshot({
                    projectId: 'proj-1',
                    bindingGeneration: 1,
                    projectConfigRevision: 1,
                    vcsSnapshot: 'git:master:abc1234',
                    snapshotSequence: 1,
                    collectedAt: '2026-12-02T00:00:00.000Z',
                    currentBase: 'abc1234',
                    counts: {
                        open: 0,
                        human_takeover: 0,
                        rejected: 0,
                        closed: 0,
                    },
                    queue: [],
                    audits: [],
                    findings: [],
                    errors: [],
                    auditLease: {
                        auditId: '20261202-015057-repo',
                        targetPath: '../outside',
                        trigger: 'manual',
                        baseRevision: 'abc1234',
                        owner: 'alice',
                        createdAt: '2026-12-02T00:00:00.000Z',
                        state: 'active',
                    },
                }),
            /auditLease\.targetPath/,
        );

        // 3. hasHostSubagent 懒探测 + queryHistory 返回 clock + publish 自动追加未核验线索 + artifacts:null 兼容
        const { root, baseRevision } = await createSampleRepo(t);
        let hostReady = false;
        const observedHostSubagent = [];
        const session = new AuditStageSession({
            auditId: '20261202-150001-lazy',
            root,
            scope: '.',
            baseRevision,
            trigger: 'manual',
            owner: 'alice',
            note: '',
            deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            vcs: new GitAdapter(root),
            store: new ReviewStore(root),
            stageExecutors: [],
            dshCommand: 'nonexistent-dsh-bin-xyz',
            hasHostSubagent: () => hostReady,
            hostSubagent: async () => ({
                ok: true,
                executorUsed: 'dsh-subagent',
                output: { leads: [], coverage: ['ok'], limits: [] },
            }),
            executor: async (req) => {
                observedHostSubagent.push(typeof req.hostSubagent === 'function');
                if (req.stage === 'scan') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            leads: [
                                {
                                    leadId: 'l-verified',
                                    entry: 'parsePort',
                                    path: 'src/app.js',
                                    line: 2,
                                    precondition: 'raw 非数字',
                                    expected: '报错',
                                    impact: 'NaN',
                                },
                                {
                                    leadId: 'l-unverified',
                                    entry: 'buildUrl',
                                    path: 'src/app.js',
                                    line: 5,
                                    precondition: 'host 非法',
                                    expected: '校验',
                                    impact: '非法 URL',
                                },
                            ],
                            coverage: ['src/app.js'],
                            limits: [],
                        },
                    };
                }
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: {
                        results: [
                            {
                                subjectId: 'l-verified',
                                verdict: 'confirmed',
                                reason: 'parsePort 未判 NaN',
                                evidence: [
                                    {
                                        path: 'src/app.js',
                                        line: 2,
                                        excerpt: 'return Number(raw);',
                                        reason: '无校验',
                                    },
                                ],
                                artifacts: null,
                            },
                        ],
                    },
                };
            },
        });
        const hist = await session.queryHistory();
        assert.equal(typeof hist.clock?.remainingMinutes, 'number');

        await session.runScan({ taskScope: ['.'] }, new AbortController().signal);
        hostReady = true;
        const ver = await session.runVerify(
            { items: [{ subjectId: 'l-verified', question: 'parsePort 是否缺少 NaN 校验？' }] },
            new AbortController().signal,
        );
        assert.deepEqual(observedHostSubagent, [false, true]);
        assert.equal(ver.completedResults[0].verdict, 'confirmed');
        assert.deepEqual(ver.completedResults[0].artifacts, []);
        assert.deepEqual(ver.completedResults[0].artifactErrors, []);

        const pub = await session.publish(
            {
                findings: [
                    {
                        subjectId: 'l-verified',
                        findingId: 'port-nan-check',
                        kind: 'confirm',
                        priority: 'P2',
                        title: 'src: parsePort 缺少 NaN 校验',
                        repairPlan: '增加 Number.isFinite 校验',
                    },
                ],
                coverage: ['已覆盖 src/app.js'],
                requirements: [],
                history: [],
            },
            new AbortController().signal,
        );
        assert.equal(pub.ok, true);
        const auditMd = await readFile(path.join(root, pub.reportPath), 'utf8');
        assert.match(auditMd, /未完成独立复核的悬置线索.*l-unverified/);

        // 4. 中央侧：存在 recovery_required audit 指令时放行 audit-finalize，落地提交后自动收束原中断 audit，并支持非阻塞 syncError 展示
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app, 'node-fin', 'ws-fin');
        const project = await bindProject(app, headers, node, 'finalize-recovery-proj');

        // 先上报非阻塞 snapshotErrors
        const pollErr = await app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                snapshotErrors: [{ projectId: project.projectId, message: '测试快照报错诊断' }],
            },
        });
        assert.equal(pollErr.statusCode, 200);
        const projView = await app.inject({
            method: 'GET',
            url: `/api/v1/projects/${project.projectId}`,
            headers,
        });
        assert.equal(projView.json().syncError, '测试快照报错诊断');

        // 制造一条 recovery_required 的 audit 指令
        const cAudit = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/commands`,
            headers,
            payload: {
                operation: 'audit',
                payload: { targetPath: '.', note: '' },
                idempotencyKey: 'aud-1',
            },
        });
        assert.equal(cAudit.statusCode, 202);
        const auditCmdId = cAudit.json().command.commandId;
        await app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        await app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${auditCmdId}/ack`,
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        await app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                events: [
                    {
                        commandId: auditCmdId,
                        sequence: 1,
                        type: 'recovery_required',
                        result: {
                            outcome: {
                                status: 'RECOVERY_REQUIRED',
                                reason: 'SYNC_STATE_UNKNOWN',
                                auditId: '20261202-150002-repo',
                            },
                            delivery: { state: 'not_required' },
                        },
                    },
                ],
            },
        });

        // 普通写操作仍被 409 阻塞，但 audit-finalize 应被放行
        const blockedSync = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/commands`,
            headers,
            payload: { operation: 'sync', payload: {}, idempotencyKey: 'sync-blocked' },
        });
        assert.equal(blockedSync.statusCode, 409);

        const cFin = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/commands`,
            headers,
            payload: {
                operation: 'audit-finalize',
                payload: { auditId: '20261202-150002-repo' },
                idempotencyKey: 'fin-1',
            },
        });
        assert.equal(cFin.statusCode, 202, cFin.body);
        const finCmdId = cFin.json().command.commandId;
        const pollFin = await app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        assert.equal(pollFin.statusCode, 200, pollFin.body);
        assert.ok(
            pollFin.json().commands.some((cmd) => cmd.commandId === finCmdId),
            `poll 必须实际下发恢复态 audit-finalize 指令：${pollFin.body}`,
        );
        await app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${finCmdId}/ack`,
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        await app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                events: [
                    {
                        commandId: finCmdId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: {
                                status: 'COMMITTED',
                                commitRevision: 'abc1234',
                                auditId: '20261202-150002-repo',
                            },
                            delivery: { state: 'delivered', commitRevision: 'abc1234' },
                        },
                    },
                ],
            },
        });

        // 原 recovery_required 的 audit 指令应已自动收束为 completed，项目恢复无阻塞
        const oldAuditRes = await app.inject({
            method: 'GET',
            url: `/api/v1/commands/${auditCmdId}`,
            headers,
        });
        assert.equal(oldAuditRes.statusCode, 200, oldAuditRes.body);
        assert.equal(oldAuditRes.json().command.state, 'completed');
    });

    test('自检样本与 dsh-subagent 状态：末行使用硬编码敏感令牌，运行期核验失败标记为 degraded 而非 unavailable', async () => {
        let observedTailLine = '';
        let observedVerifyPrompt = '';
        const bound = new Map();
        const res = await runAuditSelfTest({
            stageExecutors: [],
            dshCommand: 'nonexistent-dsh-bin-xyz',
            hasHostSubagent: () => true,
            signal: new AbortController().signal,
            log() {},
            auditSession: {
                auditSessionTools: true,
                bindStageSession: (sid, _aid, session) => bound.set(sid, session),
                unbindStageSession: (sid) => bound.delete(sid),
                async createAuditSession({ cwd, signal, onCreated }) {
                    const sid = 'selftest-hardening-session';
                    await onCreated?.(sid);
                    const session = bound.get(sid);
                    const lines = (await readFile(path.join(cwd, 'large-sample.txt'), 'utf8'))
                        .trimEnd()
                        .split('\n');
                    await session.queryHistory();
                    const scan = await session.runScan(
                        { taskScope: ['.'], scenarios: [], questions: [], constraints: [] },
                        signal,
                        'dsh-subagent',
                    );
                    await session.runVerify(
                        {
                            items: [
                                {
                                    subjectId: scan.leads[0].leadId,
                                    question: '核实 large-sample.txt 末行是否存在硬编码敏感令牌',
                                    navigation: [{ path: 'large-sample.txt', line: lines.length }],
                                    requirementIndexes: [0, 1, 2],
                                },
                            ],
                        },
                        signal,
                        'dsh-subagent',
                    );
                    return { sessionId: sid };
                },
            },
            executor: async ({ stage, cwd, prompt }) => {
                const lines = (await readFile(path.join(cwd, 'large-sample.txt'), 'utf8'))
                    .trimEnd()
                    .split('\n');
                observedTailLine = lines[lines.length - 1] ?? '';
                if (stage === 'scan') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            leads: [
                                {
                                    leadId: 'selftest-tail',
                                    entry: 'large-sample.txt',
                                    path: 'large-sample.txt',
                                    line: lines.length,
                                    precondition: 'tail',
                                    expected: observedTailLine,
                                    impact: observedTailLine,
                                },
                            ],
                            coverage: ['large-sample.txt'],
                            limits: [],
                        },
                    };
                }
                observedVerifyPrompt = prompt;
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: {
                        results: [
                            {
                                subjectId: 'selftest-tail',
                                verdict: 'rejected',
                                reason: '模拟模型否定',
                                evidence: [
                                    {
                                        path: 'large-sample.txt',
                                        line: lines.length,
                                        excerpt: observedTailLine,
                                        reason: '末行',
                                    },
                                ],
                            },
                        ],
                    },
                };
            },
        });
        assert.match(observedTailLine, /HARDCODED_SELF_TEST_SECRET = "SELFTEST-TAIL-[a-f0-9]+"/);
        assert.match(observedVerifyPrompt, /verdict=\\"confirmed\\"/);
        assert.equal(res.status, 'ABORTED');
        const subagent = res.executors.find((e) => e.name === 'dsh-subagent');
        assert.equal(subagent?.status, 'degraded');
        assert.equal(subagent?.tested, true);
        assert.equal(subagent?.passed, false);
    });

    test('ManagedNode：长审查期间保活只读快照（写操作仍暂停快照），且高频日志自动批量合并上报', async (t) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-node-batch-'));
        const journal = new ManagedJournal(path.join(dir, 'journal.sqlite'));

        let nowMs = Date.parse('2026-12-02T08:00:00.000Z');
        let snapshotCount = 0;
        const emittedEvents = [];
        let releaseAudit;
        const auditHold = new Promise((resolve) => {
            releaseAudit = resolve;
        });
        let releaseApprove;
        const approveHold = new Promise((resolve) => {
            releaseApprove = resolve;
        });
        let pollStep = 0;

        const project = {
            projectId: 'proj-live',
            nodeId: 'node-live',
            workspaceId: 'ws-live',
            name: 'demo',
            vcsType: 'git',
            target: 'main',
            enabled: true,
            bindingGeneration: 1,
            projectConfigRevision: 1,
        };

        const node = new ManagedNode({
            config: {
                centerUrl: 'http://127.0.0.1:49999',
                nodeId: 'node-live',
                instanceId: 'inst-live',
                token: 'tok-live',
                workspaces: [
                    {
                        workspaceId: 'ws-live',
                        label: 'demo',
                        vcsType: 'git',
                        target: 'main',
                        auditSelfTest: true,
                    },
                ],
            },
            journal,
            clock: () => new Date(nowMs),
            snapshot: async () => {
                snapshotCount += 1;
                return {
                    vcsSnapshot: 'git:main:abc',
                    currentBase: 'abc',
                    counts: {},
                    queue: [],
                    findings: [],
                    audits: [],
                    errors: [],
                };
            },
            read: async () => ({
                queryId: 'q',
                vcsSnapshot: 'git:main:abc',
                status: 'ready',
                data: {},
            }),
            execute: async (command, _signal, progress) => {
                if (command.operation === 'audit') {
                    for (let i = 0; i < 250; i += 1) {
                        progress(`line-${i}`);
                    }
                    await auditHold;
                    return {
                        outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                        delivery: { state: 'not_required' },
                    };
                }
                await approveHold;
                return {
                    outcome: { status: 'COMMITTED', commitRevision: 'def' },
                    delivery: { state: 'delivered', commitRevision: 'def' },
                };
            },
            fetch: async (url, init) => {
                const pathname = new URL(url).pathname;
                const body = init?.body ? JSON.parse(String(init.body)) : {};
                if (pathname === '/node-api/v1/register') {
                    return new Response(JSON.stringify({ ok: true }), { status: 200 });
                }
                if (pathname === '/node-api/v1/commands/poll') {
                    pollStep += 1;
                    const commands =
                        pollStep === 1
                            ? [
                                  {
                                      commandId: 'cmd-audit-1',
                                      requestHash: 'a'.repeat(64),
                                      projectId: project.projectId,
                                      nodeId: project.nodeId,
                                      bindingGeneration: 1,
                                      projectConfigRevision: 1,
                                      actor: { userId: 'u1', reviewIdentity: 'alice' },
                                      operation: 'audit',
                                      payload: { targetPath: '.' },
                                      createdAt: new Date(nowMs).toISOString(),
                                  },
                              ]
                            : pollStep === 4
                              ? [
                                    {
                                        commandId: 'cmd-approve-1',
                                        requestHash: 'b'.repeat(64),
                                        projectId: project.projectId,
                                        nodeId: project.nodeId,
                                        bindingGeneration: 1,
                                        projectConfigRevision: 1,
                                        actor: { userId: 'u1', reviewIdentity: 'alice' },
                                        operation: 'sync',
                                        payload: {},
                                        createdAt: new Date(nowMs).toISOString(),
                                    },
                                ]
                              : [];
                    return new Response(
                        JSON.stringify({
                            commands,
                            cancellations: [],
                            recoveries: [],
                            queries: [],
                            projects: [project],
                        }),
                        { status: 200 },
                    );
                }
                if (pathname.endsWith('/ack')) {
                    return new Response(JSON.stringify({ command: { state: 'accepted' } }), {
                        status: 200,
                    });
                }
                if (pathname === '/node-api/v1/snapshots') {
                    return new Response(JSON.stringify({ ok: true }), { status: 200 });
                }
                if (pathname === '/node-api/v1/events') {
                    const acks = {};
                    for (const ev of body.events ?? []) {
                        emittedEvents.push(ev);
                        acks[ev.commandId] = Math.max(acks[ev.commandId] ?? 0, ev.sequence);
                    }
                    return new Response(JSON.stringify({ acks }), { status: 200 });
                }
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
        });
        t.after(async () => {
            await node.stop(false);
            journal.close();
            await rm(dir, { recursive: true, force: true });
        });

        // Tick 1: 启动 audit（期间推进时钟 16s 后 Tick 2 应保活只读快照）
        await node.tick();
        nowMs += 16_000;
        await node.tick();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(snapshotCount, 1, '长审查运行 15s 后应主动保活只读快照');

        // 结束 audit 并检查 250 行日志是否按 <= 100 行批次合并（应远少于 250 条事件，且完整有序）
        releaseAudit();
        await node.drain();
        await node.tick();
        const auditLogEvents = emittedEvents.filter(
            (ev) => ev.commandId === 'cmd-audit-1' && Array.isArray(ev.logs) && ev.logs.length > 0,
        );
        const allLogs = auditLogEvents.flatMap((ev) => ev.logs);
        assert.equal(allLogs.length, 250);
        assert.equal(allLogs[0], 'line-0');
        assert.equal(allLogs[249], 'line-249');
        assert.ok(
            auditLogEvents.length <= 4,
            `250 行高频日志应合并为少量批次事件，实际为 ${auditLogEvents.length} 条`,
        );

        // Tick 4: 启动 approve（写操作期间即使时钟推进 20s 也不应采集快照）
        const countBeforeApprove = snapshotCount;
        await node.tick();
        nowMs += 20_000;
        await node.tick();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(snapshotCount, countBeforeApprove, '写操作 approve 执行期间应继续跳过快照');
        releaseApprove();
        await node.drain();
    });

    test('ConnectionController /client-error 受控校验并记录前端崩溃诊断日志', async (t) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-client-err-'));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const controller = new ConnectionController({
            directory: dir,
            candidates: async () => [],
        });
        t.after(() => controller.stop());

        const invoke = async (method, urlPath, headers = {}, body = '') => {
            const req = {
                method,
                url: urlPath,
                headers,
                async *[Symbol.asyncIterator]() {
                    if (body) yield Buffer.from(body, 'utf8');
                },
            };
            let statusCode = 200;
            let payload = '';
            const res = {
                headersSent: false,
                setHeader() {},
                writeHead(code) {
                    statusCode = code;
                    this.headersSent = true;
                },
                end(chunk = '') {
                    payload += String(chunk);
                    this.headersSent = true;
                },
            };
            await controller.handle(req, res);
            return { statusCode, body: payload ? JSON.parse(payload) : null };
        };

        const status = await controller.status();
        const rejected = await invoke(
            'POST',
            '/dsh-code-review/connection/client-error',
            {},
            JSON.stringify({ source: 'central-web', message: 'boom' }),
        );
        assert.equal(rejected.statusCode, 403);

        const accepted = await invoke(
            'POST',
            '/dsh-code-review/connection/client-error',
            { 'x-dsh-review-control': status.controlToken },
            JSON.stringify({
                source: 'central-web',
                message: 'TypeError: demo crash',
                route: '/tasks?projectId=p1',
                stack: 'Error: demo crash\n at Tasks',
            }),
        );
        assert.equal(accepted.statusCode, 200);
        const updated = await controller.status();
        assert.ok(
            updated.logs.some((line) =>
                line.includes('前端渲染异常（central-web）：TypeError: demo crash'),
            ),
            `诊断日志应记录前端渲染异常：${JSON.stringify(updated.logs)}`,
        );
    });

    test('patch 阶段派发前置静态校验拦截缺失 workspace 脚本且不调用子代理，修正后正常进入子代理', async (t) => {
        const { root } = await createSampleRepo(t);
        await mkdir(path.join(root, 'packages/domain'), { recursive: true });
        await writeFile(
            path.join(root, 'package.json'),
            JSON.stringify({
                name: 'demo-mono',
                private: true,
                workspaces: ['packages/*'],
                scripts: { test: 'node -v', typecheck: 'node -v' },
            }),
            'utf8',
        );
        await writeFile(
            path.join(root, 'packages/domain/package.json'),
            JSON.stringify({
                name: 'demo-domain',
                scripts: { build: 'node -v' },
            }),
            'utf8',
        );
        runCommand('git', ['add', '-A'], root);
        runCommand('git', ['commit', '-m', 'add monorepo manifests'], root);
        const baseRevision = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        let patchCalls = 0;
        const session = new AuditStageSession({
            auditId: '20261203-110000-gate-lint',
            root,
            scope: '.',
            baseRevision,
            trigger: 'manual',
            owner: 'alice',
            note: '',
            deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            vcs: new GitAdapter(root),
            store: new ReviewStore(root),
            stageExecutors: [],
            executor: async (req) => {
                if (req.stage === 'scan') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            leads: [
                                {
                                    leadId: 'lead-1',
                                    entry: 'parsePort',
                                    path: 'src/app.js',
                                    line: 2,
                                    precondition: 'raw 非法',
                                    expected: '报错',
                                    impact: 'NaN',
                                },
                            ],
                            coverage: ['src/app.js'],
                            limits: [],
                        },
                    };
                }
                if (req.stage === 'verify') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            results: [
                                {
                                    subjectId: 'lead-1',
                                    verdict: 'confirmed',
                                    reason: 'parsePort 返回 NaN',
                                    evidence: [
                                        {
                                            path: 'src/app.js',
                                            line: 2,
                                            excerpt: 'return Number(raw);',
                                            reason: '无校验',
                                        },
                                    ],
                                },
                            ],
                        },
                    };
                }
                patchCalls++;
                return {
                    ok: false,
                    executorUsed: 'dsh-subagent',
                    error: 'stop after reaching executor',
                };
            },
        });

        await session.runScan({ taskScope: ['.'] }, new AbortController().signal);
        await session.runVerify(
            { items: [{ subjectId: 'lead-1', question: 'parsePort 是否未判 NaN？' }] },
            new AbortController().signal,
        );

        const rejectedPatch = await session.runPatch(
            {
                items: [
                    {
                        subjectId: 'lead-1',
                        allowedPaths: ['src/app.js'],
                        gateCommands: ['npm test -w packages/domain'],
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(rejectedPatch.ok, false);
        assert.equal(rejectedPatch.completedResults[0].reason, 'invalid_input');
        assert.match(
            rejectedPatch.completedResults[0].diagnostic,
            /静态预检未通过.*packages\/domain\/package\.json.*未定义脚本 "test"/,
        );
        assert.equal(patchCalls, 0, '无效门禁命令应在调用 patch 子代理前拦截');

        const retried = await session.runPatch(
            {
                items: [
                    {
                        subjectId: 'lead-1',
                        allowedPaths: ['src/app.js'],
                        gateCommands: ['npm test'],
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(patchCalls, 1, '修正为根目录真实脚本后应正常进入 patch 子代理');
        assert.equal(retried.ok, false);
    });
});
