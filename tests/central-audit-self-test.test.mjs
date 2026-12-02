import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openAuditStageChannel } from '../packages/dsh-plugin/dist/host/audit-stage-channel.js';
import { AuditStopUnknown } from '../packages/dsh-plugin/dist/host/audit-stage-runner.js';
import { runAuditSelfTest } from '../packages/dsh-plugin/dist/host/audit-self-test.js';
import { ManagedJournal } from '../packages/dsh-plugin/dist/managed/managed-journal.js';
import { ManagedNode } from '../packages/dsh-plugin/dist/managed/managed-node.js';
import { ManagedOperations } from '../packages/dsh-plugin/dist/managed/managed-operations.js';
import { bindProject, registerNode, setupCentral } from './central-helpers.mjs';
import { createGitFixture, runCommand } from './helpers.mjs';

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

test('中央自检通过 /api/v1/test 验证多执行器降级与本 Harness 子代理五项必验并清理临时目录', {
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
    let observedTempDir = '';
    let mode = 'all-pass';

    const operations = new ManagedOperations({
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

                if (mode === 'subagent-bad' && runner === 'dsh-subagent') {
                    return {
                        ok: true,
                        output: {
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
                        executorUsed: 'dsh-subagent',
                    };
                }

                // 模拟子代理写入 .ai-review/ 探针以及项目内/临时目录取证文件，由生产 AuditStageSession.cleanupAfterSubStage() 强还原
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

    // 外部执行器全部不可用时，不作为硬阻断：只要 dsh-subagent 五项必验通过仍返回 SUCCEEDED 且如实记录降级
    mode = 'external-degraded';
    const degraded = await run('external-degraded');
    assert.equal(degraded.status, 'SUCCEEDED', JSON.stringify(degraded));
    assert.equal(degraded.executors.find((e) => e.name === 'codex').passed, false);
    assert.equal(degraded.executors.find((e) => e.name === 'dsh-subagent').passed, true);

    // 本 Harness 子代理伪造或未读到未预注入大文件尾部令牌时，生产 AuditStageSession 证据核验失败并返回 ABORTED
    mode = 'subagent-bad';
    const failed = await run('subagent-bad');
    assert.equal(failed.status, 'ABORTED', JSON.stringify(failed));
    assert.equal(failed.step, 'largeFileTailRead');
    assert.equal(journal.hasUnsettled(), false);
});

test('R09 回归 (SPEC §9.12 / AC-SELF-TEST-01): 自检经生产总调度与 openProductionAuditStageChannel 闭环运行，通道或证据核验故障时返回 ABORTED', {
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
            "if (prompt.includes('本机 Host 阶段入口')) {",
            '  const url = /http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.exec(prompt)?.[0];',
            '  const token = /Authorization: Bearer ([\\w-]+)/.exec(prompt)?.[1];',
            '  const post = async (body) => {',
            '    const res = await fetch(url, {',
            "      method: 'POST',",
            "      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },",
            '      body: JSON.stringify(body),',
            '    });',
            '    const json = await res.json();',
            '    if (!res.ok) throw new Error(json.error || String(res.status));',
            '    return json.result;',
            '  };',
            "  await post({ operation: 'queryAuditHistory' });",
            "  const scan = await post({ operation: 'runAuditStage', stage: 'scan', runner: 'dsh-subagent', task: { taskScope: ['.'], scenarios: [], questions: [], constraints: [] } });",
            '  const leadId = scan.leads[0].leadId;',
            "  await post({ operation: 'runAuditStage', stage: 'verify', runner: 'dsh-subagent', task: { subjectId: leadId, scenario: 'self_test_tail_token', navigation: { path: 'large-sample.txt', line: tailLine }, expectationIndexes: [0, 1, 2] } });",
            "  await post({ operation: 'publishAuditArtifacts', publication: { findings: [{ subjectId: leadId, findingId: 'selftest-tail-check', title: 'core: 自检总调度验证项', module: 'core', auditType: 'bugfix', priority: 'P3', kind: 'confirm', repairPlan: '自检确认闭环' }], coverage: ['全仓'], requirements: [], history: [] } });",
            "  console.log(JSON.stringify({ type: 'result', text: 'orchestrator ok' }));",
            "} else if (prompt.includes('只读初审')) {",
            "  console.log(JSON.stringify({ structured_output: { leads: [{ leadId: 'selftest-tail', entry: 'large-sample.txt', path: 'large-sample.txt', line: tailLine, precondition: 'tail', expected: tailToken, impact: tailToken }], coverage: ['large-sample.txt'], limits: [] } }));",
            '} else {',
            "  writeFileSync('.ai-review/self-test-probe.txt', tailToken + '\\n', 'utf8');",
            "  writeFileSync('agent-forensic-dirty.txt', 'must be reverted\\n', 'utf8');",
            "  mkdirSync('.ai-review/.tmp', { recursive: true });",
            "  writeFileSync('.ai-review/.tmp/agent-forensic.log', 'must be cleaned\\n', 'utf8');",
            "  console.log(JSON.stringify({ structured_output: { verdict: 'confirmed', reason: '独立核验读到末行随机令牌', evidence: [{ path: 'large-sample.txt', line: tailLine, excerpt: tailToken, reason: '末行随机令牌' }] } }));",
            '}',
        ].join('\n'),
        'utf8',
    );

    const orchestratorLogs = [];
    const e2e = await runAuditSelfTest({
        stageExecutors: [],
        dshCommand: `"${process.execPath}" "${mockDsh}"`,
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
        signal: new AbortController().signal,
        log() {},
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
            };
        },
        channelFactory: async (session) =>
            openAuditStageChannel(async (input, reqSignal) => {
                if (input.operation === 'queryAuditHistory') return session.queryHistory();
                if (input.operation === 'runAuditStage') {
                    return session.runStage(
                        input.stage,
                        input.runner ?? 'dsh-subagent',
                        input.task,
                        reqSignal,
                    );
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
            };
        },
    });
    assert.equal(badEvidence.status, 'ABORTED', JSON.stringify(badEvidence));
    assert.equal(badEvidence.step, 'largeFileTailRead');
    assert.equal(badEvidence.checks.largeFileTailRead, false);
    assert.equal(badEvidence.checks.schemaV1PublishReadback, false);
    assert.equal(badEvidence.checks.tempDirCleaned, true);

    // 4) P2-1 回归：stageExecutors 含同义别名 ['claude', 'claude-code'] 时去重仅探测一次 claude
    const dedupCalls = [];
    const dedupResult = await runAuditSelfTest({
        stageExecutors: ['claude', 'claude-code'],
        signal: new AbortController().signal,
        log() {},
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
                executorUsed: runner,
                output: {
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
            };
        },
    });
    assert.equal(dedupResult.status, 'SUCCEEDED', JSON.stringify(dedupResult));
    assert.deepEqual(dedupCalls, ['scan:claude', 'scan:dsh-subagent', 'verify:dsh-subagent']);

    // 5) P2-2 回归：外部执行器探测遇到 AuditStopUnknown（子进程树未确认停止）时立即中止自检，不再继续启动后续执行器
    const stopUnknownCalls = [];
    const stopUnknownResult = await runAuditSelfTest({
        stageExecutors: ['codex', 'claude'],
        signal: new AbortController().signal,
        log() {},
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
});
