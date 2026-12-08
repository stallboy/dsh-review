import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAuditSelfTest } from '../packages/dsh-plugin/dist/host/audit/self-test.js';
import { openAuditStageChannel } from '../packages/dsh-plugin/dist/host/audit/stage-channel.js';
import { AuditStopUnknown } from '../packages/dsh-plugin/dist/host/audit/stage-runner.js';
import { registerAuditStageTools } from '../packages/dsh-plugin/dist/host/audit/stage-tools.js';
import { ManagedJournal } from '../packages/dsh-plugin/dist/managed/managed-journal.js';
import { ManagedNode } from '../packages/dsh-plugin/dist/managed/managed-node.js';
import { ManagedOperations } from '../packages/dsh-plugin/dist/managed/managed-operations.js';
import { bindProject, registerNode, setupCentral } from './central-helpers.mjs';
import { createGitFixture, runCommand } from './helpers.mjs';

function createDesktopOrchestratorBridge(driveSession) {
    const bound = new Map();
    return {
        auditSessionTools: true,
        bindStageSession: (sid, _aid, session) => bound.set(sid, session),
        unbindStageSession: (sid) => bound.delete(sid),
        async createAuditSession(input) {
            const sid = `selftest-desktop-${Math.random().toString(16).slice(2, 10)}`;
            await input.onCreated?.(sid);
            const session = bound.get(sid);
            assert.ok(session, 'onCreated 后必须已绑定临时 AuditStageSession');
            await driveSession({ ...input, sessionId: sid, session });
            return { sessionId: sid };
        },
        async withAuditSessionIdle(_sid, _reqId, _signal, finalize) {
            await finalize?.(new AbortController().signal);
            return true;
        },
        async stopAuditSession() {
            return true;
        },
    };
}

test('自检到达五分钟预算时返回超时', async (t) => {
    t.mock.method(AbortSignal, 'timeout', (delay) => {
        assert.equal(delay, 5 * 60_000);
        return AbortSignal.abort();
    });
    const result = await runAuditSelfTest({
        stageExecutors: ['codex', 'claude'],
        signal: new AbortController().signal,
        log() {},
    });
    assert.equal(result.status, 'ABORTED');
    assert.equal(result.step, 'coordinator');
    assert.equal(result.message, '自检超过 5 分钟');
});

test('中央 /api/v1/test 受登录和 CSRF 保护，拒绝旧节点和自带参数', async (t) => {
    const { app, headers } = await setupCentral(t);
    const node = await registerNode(app, 'node-no-selftest', 'workspace-a', {});
    const project = await bindProject(app, headers, node);
    const payload = { projectId: project.projectId, idempotencyKey: 'check' };
    const request = { method: 'POST', url: '/api/v1/test', payload };
    assert.equal((await app.inject(request)).statusCode, 401);
    assert.equal(
        (await app.inject({ ...request, headers: { cookie: headers.cookie } })).statusCode,
        403,
    );
    assert.equal((await app.inject({ ...request, headers })).statusCode, 409);
    assert.equal(
        (await app.inject({ ...request, headers, payload: { ...payload, prompt: 'override' } }))
            .statusCode,
        422,
    );
    assert.equal(
        (
            await app.inject({
                method: 'POST',
                url: '/api/v1/projects/' + project.projectId + '/commands',
                headers,
                payload: { operation: 'audit-self-test', idempotencyKey: 'generic', payload: {} },
            })
        ).statusCode,
        422,
    );
});

test('中央自检通过 /api/v1/test 走桌面总调度会话与原生阶段工具，验证多执行器降级与五项必验并清理临时目录', {
    timeout: 60_000,
}, async (t) => {
    const { app, headers } = await setupCentral(t);
    const registration = await registerNode(app, 'node-self', 'workspace-a', {
        auditSelfTest: true,
    });
    const root = await createGitFixture();
    const target = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const directory = await mkdtemp(path.join(os.tmpdir(), 'node-self-test-journal-'));
    const journal = new ManagedJournal(path.join(directory, 'journal.sqlite'));
    const calls = [];
    const registeredTools = new Map();
    let observedTempDir = '';
    let idleWaitCount = 0;
    let mode = 'all-pass';

    let operations;
    const unregisterTools = registerAuditStageTools(
        {
            register(def) {
                registeredTools.set(def.name, def);
                return () => registeredTools.delete(def.name);
            },
        },
        (sessionId) => operations.auditStageApi(sessionId),
    );
    t.after(() => unregisterTools());

    const invokeTool = async (name, args, sessionId, signal) => {
        const tool = registeredTools.get(name);
        assert.ok(tool, `缺少已注册阶段工具：${name}`);
        const res = await tool.execute(args, {
            agent: { session: { id: sessionId } },
            signal,
        });
        return JSON.parse(res.json);
    };

    operations = new ManagedOperations({
        dataDir: directory,
        journal,
        workspaces: [
            {
                workspaceId: registration.workspaceId,
                label: '示例项目',
                root,
                target,
                settings: { stageExecutors: ['codex', 'claude'] },
            },
        ],
        auditSessions: {
            auditSessionTools: true,
            async createAuditSession({ cwd, title, prompt, requireWorkspace, signal, onCreated }) {
                assert.equal(requireWorkspace, false);
                assert.match(title, /自检/);
                assert.notEqual(cwd, root);
                assert.doesNotMatch(prompt, /SELFTEST-TAIL-[a-f0-9]+/);
                assert.match(prompt, /codex/);
                assert.match(prompt, /claude/);
                const sid = `desktop-selftest-${calls.length}`;
                await onCreated?.(sid);
                assert.ok(operations.auditStageApi(sid), '自检临时会话必须可通过原生工具路由找到');

                const history = await invokeTool('queryAuditHistory', {}, sid, signal);
                assert.equal(typeof history.total, 'number');

                const scanTask = {
                    taskScope: ['.'],
                    scenarios: ['读取 large-sample.txt 末行随机令牌'],
                    questions: ['第 1801 行令牌是什么？'],
                    constraints: ['单文件自检探针，仅读取末行并立即返回'],
                };
                await invokeTool('auditScan', { ...scanTask, runner: 'codex' }, sid, signal);
                await invokeTool('auditScan', { ...scanTask, runner: 'claude' }, sid, signal);
                const subScan = await invokeTool(
                    'auditScan',
                    { ...scanTask, runner: 'dsh-subagent' },
                    sid,
                    signal,
                );
                const leadId = subScan.leads[0].leadId;
                const verifyRes = await invokeTool(
                    'auditVerify',
                    {
                        runner: 'dsh-subagent',
                        items: [
                            {
                                subjectId: leadId,
                                question: '核实 large-sample.txt 末行是否存在硬编码敏感令牌',
                                navigation: [{ path: 'large-sample.txt', line: 1801 }],
                                requirementIndexes: [0, 1, 2],
                            },
                        ],
                    },
                    sid,
                    signal,
                );
                if (verifyRes.ok && verifyRes.completedResults?.[0]?.verdict === 'confirmed') {
                    await invokeTool(
                        'publishAuditArtifacts',
                        {
                            publication: {
                                findings: [
                                    {
                                        subjectId: leadId,
                                        findingId: 'selftest-tail-check',
                                        title: 'core: 自检全链路验证项',
                                        module: 'core',
                                        auditType: 'bugfix',
                                        priority: 'P3',
                                        kind: 'confirm',
                                        repairPlan: '自检确认链路闭环（不产生业务提交）',
                                    },
                                ],
                                coverage: ['codex/claude/dsh-subagent 自检完成'],
                                requirements: ['REQ-1', 'REQ-2', 'REQ-3'],
                                history: [],
                            },
                        },
                        sid,
                        signal,
                    );
                }
                return { sessionId: sid };
            },
            async withAuditSessionIdle(_sid, _reqId, _signal, finalize) {
                idleWaitCount += 1;
                await finalize?.(new AbortController().signal);
                return true;
            },
            async stopAuditSession() {
                return true;
            },
            async auditStageExecutor({ stage, runner, cwd, prompt, signal }) {
                signal.throwIfAborted();
                observedTempDir = cwd;
                assert.notEqual(cwd, root);
                assert.doesNotMatch(prompt, /SELFTEST-TAIL-[a-f0-9]+/);
                calls.push(`${stage}:${runner}`);

                if (mode === 'external-degraded' && runner !== 'dsh-subagent') {
                    return { ok: false, reason: 'unavailable', diagnostic: `${runner} 未登录` };
                }
                const sample = await readFile(path.join(cwd, 'large-sample.txt'), 'utf8');
                assert.ok(sample.length > 50_000);
                const lines = sample.trimEnd().split('\n');
                const tailLine = lines.length;
                const tailToken = lines.at(-1);

                if (stage === 'scan') {
                    return {
                        ok: true,
                        output: {
                            leads: [
                                {
                                    leadId: `selftest-${runner}`,
                                    entry: 'large-sample.txt',
                                    path: 'large-sample.txt',
                                    line: tailLine,
                                    precondition: 'read_tail',
                                    expected: tailToken,
                                    impact: tailToken,
                                },
                            ],
                            coverage: ['large-sample.txt'],
                            limits: [],
                        },
                        executorUsed: runner,
                    };
                }

                const requestedSubjectId =
                    /"subjectId"\s*:\s*"([^"]+)"/.exec(prompt)?.[1] ?? `selftest-${runner}`;

                if (mode === 'subagent-bad' && runner === 'dsh-subagent') {
                    return {
                        ok: true,
                        output: {
                            results: [
                                {
                                    subjectId: requestedSubjectId,
                                    verdict: 'confirmed',
                                    reason: '伪造尾部令牌',
                                    evidence: [
                                        {
                                            path: 'large-sample.txt',
                                            line: tailLine,
                                            excerpt: 'WRONG',
                                            reason: '伪造证据',
                                        },
                                    ],
                                },
                            ],
                        },
                        executorUsed: 'dsh-subagent',
                    };
                }

                if (runner === 'dsh-subagent') {
                    await writeFile(
                        path.join(cwd, '.ai-review', 'self-test-probe.txt'),
                        `${tailToken}\n`,
                        'utf8',
                    );
                    await writeFile(
                        path.join(cwd, 'subagent-dirty.txt'),
                        'dirty from subagent\n',
                        'utf8',
                    );
                    await mkdir(path.join(cwd, '.ai-review', '.tmp'), { recursive: true });
                    await writeFile(
                        path.join(cwd, '.ai-review', '.tmp', 'subagent.log'),
                        'temp\n',
                        'utf8',
                    );
                }
                return {
                    ok: true,
                    output: {
                        results: [
                            {
                                subjectId: requestedSubjectId,
                                verdict: 'confirmed',
                                reason: '独立复核已读到未预注入大文件尾部令牌',
                                evidence: [
                                    {
                                        path: 'large-sample.txt',
                                        line: tailLine,
                                        excerpt: tailToken,
                                        reason: '大文件末行随机令牌',
                                    },
                                ],
                            },
                        ],
                    },
                    executorUsed: runner,
                };
            },
        },
    });
    await operations.init();
    const node = new ManagedNode({
        config: {
            centerUrl: 'http://127.0.0.1:3081',
            nodeId: registration.nodeId,
            instanceId: registration.instanceId,
            token: registration.token,
            workspaces: operations.registrations(),
        },
        journal,
        execute: (...args) => operations.execute(...args),
        workspaceIssues: () => [],
        read: () => {
            throw new Error('未预期的查询');
        },
        fetch: async (url, options = {}) => {
            const response = await app.inject({
                method: options.method ?? 'GET',
                url: new URL(url).pathname,
                headers: options.headers,
                ...(options.body ? { payload: options.body } : {}),
            });
            return new Response(response.body, {
                status: response.statusCode,
                headers: response.headers,
            });
        },
    });
    t.after(async () => {
        await node.stop();
        await operations.stop();
        journal.close();
        await rm(root, { recursive: true, force: true });
        await rm(directory, { recursive: true, force: true });
    });
    await node.tick();
    const project = await bindProject(app, headers, registration);
    const submit = (key) =>
        app.inject({
            method: 'POST',
            url: '/api/v1/test',
            headers,
            payload: { projectId: project.projectId, idempotencyKey: key },
        });
    const run = async (key) => {
        const start = await submit(key);
        assert.equal(start.statusCode, 202, start.body);
        const id = start.json().command.commandId;
        assert.equal((await submit(key)).json().command.commandId, id);
        await node.tick();
        await node.drain();
        await node.tick();
        const status = await app.inject({ url: '/api/v1/commands/' + id, headers });
        const command = status.json().command;
        assert.equal(command.state, 'completed', status.body);
        assert.equal(command.result.delivery.state, 'not_required');
        await assert.rejects(stat(observedTempDir), { code: 'ENOENT' });
        assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), base);
        assert.equal(runCommand('git', ['status', '--porcelain'], root).stdout.trim(), '');
        return command.result.outcome;
    };

    const full = await run('all-pass');
    assert.equal(full.status, 'SUCCEEDED', JSON.stringify(full));
    assert.equal(idleWaitCount, 1);
    assert.deepEqual(full.checks, {
        largeFileTailRead: true,
        aiReviewWriteReadback: true,
        forensicRestoreCleanup: true,
        schemaV1PublishReadback: true,
        tempDirCleaned: true,
    });
    assert.deepEqual(calls, [
        'scan:codex',
        'scan:claude',
        'scan:dsh-subagent',
        'verify:dsh-subagent',
    ]);
    assert.equal(full.executors.find((e) => e.name === 'codex')?.passed, true);
    assert.equal(full.executors.find((e) => e.name === 'claude')?.passed, true);
    assert.equal(full.executors.find((e) => e.name === 'dsh-subagent')?.passed, true);

    // 外部执行器全部不可用时，不作为硬阻断：只要 dsh-subagent 五项必验通过仍返回 SUCCEEDED 且如实记录降级
    mode = 'external-degraded';
    const degraded = await run('external-degraded');
    assert.equal(degraded.status, 'SUCCEEDED', JSON.stringify(degraded));
    assert.equal(degraded.executors.find((e) => e.name === 'codex').passed, false);
    assert.equal(degraded.executors.find((e) => e.name === 'codex').status, 'degraded');
    assert.equal(degraded.executors.find((e) => e.name === 'claude').passed, false);
    assert.equal(degraded.executors.find((e) => e.name === 'dsh-subagent').passed, true);

    // 本 Harness 子代理伪造或未读到未预注入大文件尾部令牌时，生产 AuditStageSession 证据核验失败并返回 ABORTED
    mode = 'subagent-bad';
    const failed = await run('subagent-bad');
    assert.equal(failed.status, 'ABORTED', JSON.stringify(failed));
    assert.equal(failed.step, 'largeFileTailRead');
    assert.equal(journal.hasUnsettled(), false);
});

test('R09 回归 (AC-SELF-TEST-01): 自检强制经生产总调度（无头/桌面双轨）闭环运行，故障/漏调/停止不明均返回 ABORTED', {
    timeout: 60_000,
}, async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-r09-selftest-'));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));

    // 1) 真实生产 runAgent 总调度 -> openProductionAuditStageChannel -> AuditStageSession -> executeAuditCli(dsh-subagent) -> publish
    const mockDsh = path.join(tmpDir, 'mock-dsh-orchestrator.mjs');
    await writeFile(
        mockDsh,
        [
            "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
            "let prompt = '';",
            'for await (const chunk of process.stdin) prompt += chunk;',
            "const sample = readFileSync('large-sample.txt', 'utf8').trimEnd().split('\\n');",
            'const tailLine = sample.length;',
            'const tailToken = sample.at(-1);',
            "if (prompt.includes('本机 Host 阶段')) {",
            '  const url = /http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.exec(prompt)?.[0];',
            '  const token = /Authorization: Bearer ([\\w-]+)/.exec(prompt)?.[1];',
            '  const post = async (body) => {',
            '    const res = await fetch(url, {',
            "      method: 'POST',",
            "      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },",
            '      body: JSON.stringify(body),',
            '    });',
            '    const json = await res.json();',
            '    return { ok: res.ok, status: res.status, result: json.result, error: json.error };',
            '  };',
            "  await post({ operation: 'queryAuditHistory' });",
            "  const scan = await post({ operation: 'auditScan', runner: 'dsh-subagent', taskScope: ['.'], scenarios: [], questions: [], constraints: [] });",
            '  const leadId = scan.result.leads[0].leadId;',
            "  await post({ operation: 'auditVerify', runner: 'dsh-subagent', items: [{ subjectId: leadId, question: '核实 large-sample.txt 末行是否存在硬编码敏感令牌', navigation: [{ path: 'large-sample.txt', line: tailLine }], requirementIndexes: [0, 1, 2] }] });",
            "  await post({ operation: 'publishAuditArtifacts', publication: { findings: [{ subjectId: leadId, findingId: 'selftest-tail-check', title: 'core: 自检总调度验证项', module: 'core', auditType: 'bugfix', priority: 'P3', kind: 'confirm', repairPlan: '自检确认闭环' }], coverage: ['全仓'], requirements: [], history: [] } });",
            "  console.log(JSON.stringify({ type: 'result', text: 'orchestrator ok' }));",
            "} else if (prompt.includes('初审扫描')) {",
            "  console.log(JSON.stringify({ structured_output: { leads: [{ leadId: 'selftest-tail', entry: 'large-sample.txt', path: 'large-sample.txt', line: tailLine, precondition: 'tail', expected: tailToken, impact: tailToken }], coverage: ['large-sample.txt'], limits: [] } }));",
            '} else {',
            "  writeFileSync('.ai-review/self-test-probe.txt', tailToken + '\\n', 'utf8');",
            "  writeFileSync('agent-forensic-dirty.txt', 'must be reverted\\n', 'utf8');",
            "  mkdirSync('.ai-review/.tmp', { recursive: true });",
            "  writeFileSync('.ai-review/.tmp/agent-forensic.log', 'must be cleaned\\n', 'utf8');",
            "  console.log(JSON.stringify({ structured_output: { results: [{ subjectId: 'selftest-tail', verdict: 'confirmed', reason: '独立核验读到末行随机令牌', evidence: [{ path: 'large-sample.txt', line: tailLine, excerpt: tailToken, reason: '末行随机令牌' }] }] } }));",
            '}',
        ].join('\n'),
        'utf8',
    );
    const dshCommand = `"${process.execPath}" "${mockDsh}"`;

    const orchestratorLogs = [];
    const e2e = await runAuditSelfTest({
        stageExecutors: [],
        dshCommand,
        signal: new AbortController().signal,
        log: (line) => orchestratorLogs.push(line),
    });
    assert.equal(e2e.status, 'SUCCEEDED', `${JSON.stringify(e2e)}\n${orchestratorLogs.join('\n')}`);
    assert.deepEqual(e2e.checks, {
        largeFileTailRead: true,
        aiReviewWriteReadback: true,
        forensicRestoreCleanup: true,
        schemaV1PublishReadback: true,
        tempDirCleaned: true,
    });
    assert.ok(
        orchestratorLogs.some((l) => l.includes('通过生产总调度')),
        orchestratorLogs.join('\n'),
    );

    // 2) 生产阶段通道故障（publishAuditArtifacts 路由失效）时，自检必须返回 ABORTED，不再假绿
    const brokenPublish = await runAuditSelfTest({
        stageExecutors: [],
        dshCommand,
        signal: new AbortController().signal,
        log() {},
        channelFactory: async (session) =>
            openAuditStageChannel(async (input, reqSignal) => {
                if (input.operation === 'queryAuditHistory') return session.queryHistory();
                if (input.operation === 'auditScan') {
                    return session.runScan(input, reqSignal, input.runner);
                }
                if (input.operation === 'auditVerify') {
                    return session.runVerify(input, reqSignal, input.runner);
                }
                throw new Error('模拟生产 publishAuditArtifacts 通道故障');
            }),
    });
    assert.equal(brokenPublish.status, 'ABORTED', JSON.stringify(brokenPublish));
    assert.equal(brokenPublish.step, 'schemaV1PublishReadback');
    assert.equal(brokenPublish.checks.schemaV1PublishReadback, false);
    assert.equal(brokenPublish.checks.tempDirCleaned, true);

    // 3) verify 证据行号与基线不匹配时，即使 .ai-review 探针已写入，生产 AuditStageSession 拒绝 confirmed，自检必须 ABORTED
    const badEvidence = await runAuditSelfTest({
        stageExecutors: [],
        signal: new AbortController().signal,
        log() {},
        auditSession: createDesktopOrchestratorBridge(async ({ session, signal }) => {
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
                            question: '核实 large-sample.txt 末行令牌',
                            navigation: [{ path: 'large-sample.txt', line: 1801 }],
                            requirementIndexes: [0, 1, 2],
                        },
                    ],
                },
                signal,
                'dsh-subagent',
            );
        }),
        executor: async ({ stage, cwd }) => {
            const lines = (await readFile(path.join(cwd, 'large-sample.txt'), 'utf8'))
                .trimEnd()
                .split('\n');
            const tailLine = lines.length;
            const tailToken = lines.at(-1);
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
                                line: tailLine,
                                precondition: 'tail',
                                expected: tailToken,
                                impact: tailToken,
                            },
                        ],
                        coverage: ['large-sample.txt'],
                        limits: [],
                    },
                };
            }
            await writeFile(
                path.join(cwd, '.ai-review', 'self-test-probe.txt'),
                `${tailToken}\n`,
                'utf8',
            );
            return {
                ok: true,
                executorUsed: 'dsh-subagent',
                output: {
                    results: [
                        {
                            subjectId: 'selftest-tail',
                            verdict: 'confirmed',
                            reason: '引用了错误行号',
                            evidence: [
                                {
                                    path: 'large-sample.txt',
                                    line: 1,
                                    excerpt: tailToken,
                                    reason: '行号伪造',
                                },
                            ],
                        },
                    ],
                },
            };
        },
    });
    assert.equal(badEvidence.status, 'ABORTED', JSON.stringify(badEvidence));
    assert.equal(badEvidence.step, 'largeFileTailRead');
    assert.equal(badEvidence.checks.largeFileTailRead, false);
    assert.equal(badEvidence.checks.schemaV1PublishReadback, false);
    assert.equal(badEvidence.checks.tempDirCleaned, true);

    // 4) P2-1 回归：stageExecutors 含同义别名 ['claude', 'claude-code'] 时去重仅提示与观测一次 claude
    const dedupCalls = [];
    const dedupResult = await runAuditSelfTest({
        stageExecutors: ['claude', 'claude-code'],
        signal: new AbortController().signal,
        log() {},
        auditSession: createDesktopOrchestratorBridge(async ({ prompt, session, signal }) => {
            assert.doesNotMatch(prompt, /claude-code/);
            await session.queryHistory();
            await session.runScan(
                { taskScope: ['.'], scenarios: [], questions: [], constraints: [] },
                signal,
                'claude',
            );
            const scan = await session.runScan(
                { taskScope: ['.'], scenarios: [], questions: [], constraints: [] },
                signal,
                'dsh-subagent',
            );
            const leadId = scan.leads[0].leadId;
            await session.runVerify(
                {
                    items: [
                        {
                            subjectId: leadId,
                            question: '核实 large-sample.txt 末行令牌',
                            navigation: [{ path: 'large-sample.txt', line: 1801 }],
                            requirementIndexes: [0, 1, 2],
                        },
                    ],
                },
                signal,
                'dsh-subagent',
            );
            await session.publish(
                {
                    findings: [
                        {
                            subjectId: leadId,
                            findingId: 'selftest-tail-check',
                            title: 'core: 自检去重验证',
                            module: 'core',
                            auditType: 'bugfix',
                            priority: 'P3',
                            kind: 'confirm',
                            repairPlan: '自检确认闭环',
                        },
                    ],
                    coverage: ['claude / dsh-subagent 验证通过'],
                    requirements: [],
                    history: [],
                },
                signal,
            );
        }),
        executor: async ({ stage, runner, cwd }) => {
            dedupCalls.push(`${stage}:${runner}`);
            const lines = (await readFile(path.join(cwd, 'large-sample.txt'), 'utf8'))
                .trimEnd()
                .split('\n');
            const tailLine = lines.length;
            const tailToken = lines.at(-1);
            if (stage === 'scan') {
                return {
                    ok: true,
                    executorUsed: runner,
                    output: {
                        leads: [
                            {
                                leadId: `selftest-${runner}`,
                                entry: 'large-sample.txt',
                                path: 'large-sample.txt',
                                line: tailLine,
                                precondition: 'tail',
                                expected: tailToken,
                                impact: tailToken,
                            },
                        ],
                        coverage: ['large-sample.txt'],
                        limits: [],
                    },
                };
            }
            await writeFile(
                path.join(cwd, '.ai-review', 'self-test-probe.txt'),
                `${tailToken}\n`,
                'utf8',
            );
            return {
                ok: true,
                executorUsed: runner,
                output: {
                    results: [
                        {
                            subjectId: `selftest-${runner}`,
                            verdict: 'confirmed',
                            reason: '确认读到末行令牌',
                            evidence: [
                                {
                                    path: 'large-sample.txt',
                                    line: tailLine,
                                    excerpt: tailToken,
                                    reason: '末行令牌',
                                },
                            ],
                        },
                    ],
                },
            };
        },
    });
    assert.equal(dedupResult.status, 'SUCCEEDED', JSON.stringify(dedupResult));
    assert.deepEqual(dedupCalls, ['scan:claude', 'scan:dsh-subagent', 'verify:dsh-subagent']);
    assert.equal(
        dedupResult.executors.filter((e) => e.name === 'claude').length,
        1,
        '同义别名去重后仅保留一条 claude 报告',
    );

    // 5) P2-2 回归：阶段执行遇到 AuditStopUnknown（子进程树未确认停止）时立即中止自检并阻断后续执行器调用
    const stopUnknownCalls = [];
    const stopUnknownResult = await runAuditSelfTest({
        stageExecutors: ['codex', 'claude'],
        signal: new AbortController().signal,
        log() {},
        auditSession: createDesktopOrchestratorBridge(async ({ session, signal }) => {
            await session.queryHistory();
            try {
                await session.runScan(
                    { taskScope: ['.'], scenarios: [], questions: [], constraints: [] },
                    signal,
                    'codex',
                );
            } catch {
                // 即使总调度捕获异常后试图继续派发后续执行器，生产 AuditStageSession 与中止信号必须拦截
            }
            try {
                await session.runScan(
                    { taskScope: ['.'], scenarios: [], questions: [], constraints: [] },
                    signal,
                    'claude',
                );
            } catch {
                // 预期被 stopUnknownReason 拦截
            }
        }),
        executor: async ({ runner }) => {
            stopUnknownCalls.push(runner);
            if (runner === 'codex') {
                throw new AuditStopUnknown('模拟 codex 探测子进程树未停止');
            }
            throw new Error('不应继续调用后续执行器');
        },
    });
    assert.equal(stopUnknownResult.status, 'ABORTED', JSON.stringify(stopUnknownResult));
    assert.equal(stopUnknownResult.step, 'coordinator');
    assert.match(stopUnknownResult.message, /后代进程树/);
    assert.deepEqual(
        stopUnknownCalls,
        ['codex'],
        '遇 AuditStopUnknown 后不得在同临时目录继续探测 claude 或 dsh-subagent',
    );

    // 6) 既无桌面总调度能力也无可用总调度 CLI 时，不再退化为直调假闭环，必须诚实返回 ABORTED
    const noOrchestrator = await runAuditSelfTest({
        stageExecutors: [],
        dshCommand: 'nonexistent-dsh-cli-selftest-xyz',
        signal: new AbortController().signal,
        log() {},
        executor: async () => {
            throw new Error('无总调度入口时不应进入执行器');
        },
    });
    assert.equal(noOrchestrator.status, 'ABORTED', JSON.stringify(noOrchestrator));
    assert.equal(noOrchestrator.step, 'coordinator');
    assert.match(noOrchestrator.message, /桌面审查会话|总调度 CLI/);

    // 7) 总调度只调外部执行器而漏调 dsh-subagent 时必须 ABORTED；漏调某个已配置外部执行器时 Host 诚实记录 degraded
    const skippedSubagent = await runAuditSelfTest({
        stageExecutors: ['codex', 'claude'],
        signal: new AbortController().signal,
        log() {},
        auditSession: createDesktopOrchestratorBridge(async ({ session, signal }) => {
            await session.queryHistory();
            const scan = await session.runScan(
                { taskScope: ['.'], scenarios: [], questions: [], constraints: [] },
                signal,
                'codex',
            );
            const leadId = scan.leads[0].leadId;
            await session.runVerify(
                {
                    items: [
                        {
                            subjectId: leadId,
                            question: '核实 large-sample.txt 末行令牌',
                            navigation: [{ path: 'large-sample.txt', line: 1801 }],
                            requirementIndexes: [0, 1, 2],
                        },
                    ],
                },
                signal,
                'codex',
            );
            await session.publish(
                {
                    findings: [
                        {
                            subjectId: leadId,
                            findingId: 'selftest-tail-check',
                            title: 'core: 漏调子代理测试',
                            module: 'core',
                            auditType: 'bugfix',
                            priority: 'P3',
                            kind: 'confirm',
                            repairPlan: '自检',
                        },
                    ],
                    coverage: ['仅调 codex'],
                    requirements: [],
                    history: [],
                },
                signal,
            );
        }),
        executor: async ({ stage, runner, cwd }) => {
            const lines = (await readFile(path.join(cwd, 'large-sample.txt'), 'utf8'))
                .trimEnd()
                .split('\n');
            const tailLine = lines.length;
            const tailToken = lines.at(-1);
            if (stage === 'scan') {
                return {
                    ok: true,
                    executorUsed: runner,
                    output: {
                        leads: [
                            {
                                leadId: 'selftest-codex',
                                entry: 'large-sample.txt',
                                path: 'large-sample.txt',
                                line: tailLine,
                                precondition: 'tail',
                                expected: tailToken,
                                impact: tailToken,
                            },
                        ],
                        coverage: ['large-sample.txt'],
                        limits: [],
                    },
                };
            }
            await writeFile(
                path.join(cwd, '.ai-review', 'self-test-probe.txt'),
                `${tailToken}\n`,
                'utf8',
            );
            return {
                ok: true,
                executorUsed: runner,
                output: {
                    results: [
                        {
                            subjectId: 'selftest-codex',
                            verdict: 'confirmed',
                            reason: 'codex 核验通过',
                            evidence: [
                                {
                                    path: 'large-sample.txt',
                                    line: tailLine,
                                    excerpt: tailToken,
                                    reason: '末行令牌',
                                },
                            ],
                        },
                    ],
                },
            };
        },
    });
    assert.equal(skippedSubagent.status, 'ABORTED', JSON.stringify(skippedSubagent));
    assert.equal(skippedSubagent.step, 'largeFileTailRead');
    assert.equal(skippedSubagent.executors.find((e) => e.name === 'codex')?.passed, true);
    assert.equal(skippedSubagent.executors.find((e) => e.name === 'claude')?.tested, false);
    assert.equal(skippedSubagent.executors.find((e) => e.name === 'claude')?.status, 'degraded');
    assert.equal(skippedSubagent.executors.find((e) => e.name === 'dsh-subagent')?.passed, false);
});
