import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
    discoverCandidates,
    resolveWorktree,
} from '../packages/dsh-plugin/dist/connection/config.js';
import { ConnectionController } from '../packages/dsh-plugin/dist/connection/controller.js';
import { runAuditSelfTest } from '../packages/dsh-plugin/dist/host/audit/self-test.js';
import { executeAuditCli } from '../packages/dsh-plugin/dist/host/audit/stage-runner.js';
import { ManagedJournal } from '../packages/dsh-plugin/dist/managed/managed-journal.js';
import { ManagedNode } from '../packages/dsh-plugin/dist/managed/managed-node.js';
import { ManagedOperations } from '../packages/dsh-plugin/dist/managed/managed-operations.js';
import { bindProject, registerNode, setupCentral } from './central-helpers.mjs';
import { cloneEmptySvnRepo, createGitFixture, runCommand } from './helpers.mjs';

function stripExternalClisFromPath(t) {
    const originalPath = process.env.PATH ?? '';
    const filtered = originalPath
        .split(path.delimiter)
        .filter((dir) => {
            if (!dir) return false;
            try {
                const entries = readdirSync(dir);
                return !entries.some((name) =>
                    /^(codex|claude)(\.(exe|cmd|bat|com|ps1))?$/i.test(name),
                );
            } catch {
                return true;
            }
        })
        .join(path.delimiter);
    process.env.PATH = filtered;
    t.after(() => {
        process.env.PATH = originalPath;
    });
}

async function createController(t, options = {}) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'p1-central-ctrl-'));
    const value = new ConnectionController({
        directory,
        candidates: async () => [],
        localEntry: new URL('../apps/server/dist/owned.js', import.meta.url),
        ...options,
    });
    t.after(async () => {
        await value.stop();
        await rm(directory, { recursive: true, force: true });
    });
    await value.init();
    return { value, directory };
}

test('P1-12 回归 (AC-SELF-TEST-01): 生产默认装配传入 executeAuditCli 时仍启动主代理且未安装外部 CLI 保持 unavailable 跳过', {
    timeout: 60_000,
}, async (t) => {
    stripExternalClisFromPath(t);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-p1-12-selftest-'));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));

    const markerFile = path.join(tmpDir, 'orchestrator-invoked.json');
    const mockDsh = path.join(tmpDir, 'mock-dsh-prod-wiring.mjs');
    await writeFile(
        mockDsh,
        [
            "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
            "let prompt = '';",
            'for await (const chunk of process.stdin) prompt += chunk;',
            "const sample = readFileSync('large-sample.txt', 'utf8').trimEnd().split('\\n');",
            'const tailLine = sample.length;',
            'const tailToken = sample.at(-1);',
            `const markerFile = ${JSON.stringify(markerFile)};`,
            "if (prompt.includes('本机 Host 阶段入口')) {",
            '  writeFileSync(markerFile, JSON.stringify({ orchestrator: true }), "utf8");',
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
            "  const scan = await post({ operation: 'auditScan', runner: 'dsh-subagent', taskScope: ['.'], scenarios: [], questions: [], constraints: [] });",
            '  const leadId = scan.leads[0].leadId;',
            "  await post({ operation: 'auditVerify', runner: 'dsh-subagent', items: [{ subjectId: leadId, question: '核验 large-sample.txt 末行是否存在硬编码敏感令牌', navigation: [{ path: 'large-sample.txt', line: tailLine }], requirementIndexes: [0, 1, 2] }] });",
            "  await post({ operation: 'publishAuditArtifacts', publication: { findings: [{ subjectId: leadId, findingId: 'selftest-tail-check', title: 'core: 生产默认执行器自检验证', module: 'core', auditType: 'bugfix', priority: 'P3', kind: 'confirm', repairPlan: '自检确认闭环' }], coverage: ['全仓'], requirements: [], history: [] } });",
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

    // 1) 直接调用 runAuditSelfTest 并传入生产默认 executeAuditCli
    const directLogs = [];
    const direct = await runAuditSelfTest({
        stageExecutors: ['codex', 'claude'],
        dshCommand,
        executor: executeAuditCli,
        signal: new AbortController().signal,
        log: (line) => directLogs.push(line),
    });
    assert.equal(direct.status, 'SUCCEEDED', `${JSON.stringify(direct)}\n${directLogs.join('\n')}`);
    assert.equal(existsSync(markerFile), true, '生产默认 executeAuditCli 必须走主代理（runAgent）');
    assert.ok(
        directLogs.some((line) => line.includes('通过生产总调度')),
        directLogs.join('\n'),
    );
    for (const ext of ['codex', 'claude']) {
        const report = direct.executors.find((item) => item.name === ext);
        assert.ok(report, `缺少外部执行器报告：${ext}`);
        assert.equal(
            report.status,
            'unavailable',
            `${ext} 未安装时必须保持 unavailable 而非 degraded`,
        );
        assert.equal(report.tested, false);
        assert.equal(report.passed, false);
    }
    const subagent = direct.executors.find((item) => item.name === 'dsh-subagent');
    assert.equal(subagent?.status, 'available');
    assert.equal(subagent?.tested, true);
    assert.equal(subagent?.passed, true);
    await rm(markerFile, { force: true });

    // 2) 经中央 POST /api/v1/test -> ManagedOperations(auditStageExecutor: executeAuditCli) -> ReviewApi 全链路验证
    const { app, headers } = await setupCentral(t);
    const registration = await registerNode(app, 'node-p1-12', 'workspace-p1-12', {
        auditSelfTest: true,
    });
    const root = await createGitFixture();
    const target = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'p1-12-managed-'));
    const journal = new ManagedJournal(path.join(dataDir, 'journal.sqlite'));
    const operations = new ManagedOperations({
        dataDir,
        journal,
        workspaces: [
            {
                workspaceId: registration.workspaceId,
                label: '生产装配自检项目',
                root,
                target,
                settings: { stageExecutors: ['codex', 'claude'], dshCommand },
            },
        ],
        auditSessions: {
            auditStageExecutor: executeAuditCli,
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
        await rm(dataDir, { recursive: true, force: true });
    });

    await node.tick();
    const project = await bindProject(app, headers, registration);
    const start = await app.inject({
        method: 'POST',
        url: '/api/v1/test',
        headers,
        payload: { projectId: project.projectId, idempotencyKey: 'p1-12-prod-wiring' },
    });
    assert.equal(start.statusCode, 202, start.body);
    const commandId = start.json().command.commandId;
    await node.tick();
    await node.drain();
    await node.tick();
    const status = await app.inject({ url: `/api/v1/commands/${commandId}`, headers });
    const command = status.json().command;
    assert.equal(command.state, 'completed', status.body);
    assert.equal(command.result.outcome.status, 'SUCCEEDED', status.body);
    assert.equal(existsSync(markerFile), true, '经 ManagedOperations 生产装配必须启动主代理');
    for (const ext of ['codex', 'claude']) {
        const report = command.result.outcome.executors.find((item) => item.name === ext);
        assert.equal(report?.status, 'unavailable', status.body);
        assert.equal(report?.tested, false, status.body);
    }
});

test('P1-13 回归 (AC-APPROVE-MERGE-01): 共存 .svn/.git 目录阻断发现与接入，嵌套于父 Git 仓的 SVN 副本按更近层级识别为 svn', async (t) => {
    const dualRoot = await createGitFixture();
    t.after(() => rm(dualRoot, { recursive: true, force: true }));
    await mkdir(path.join(dualRoot, '.svn'), { recursive: true });
    await mkdir(path.join(dualRoot, 'src'), { recursive: true });

    // 1) resolveWorktree 对根目录与子目录均必须阻断并提示显式指定 vcsType
    await assert.rejects(resolveWorktree(dualRoot), /同时存在 \.svn 与 \.git.*vcsType/);
    await assert.rejects(
        resolveWorktree(path.join(dualRoot, 'src')),
        /同时存在 \.svn 与 \.git.*vcsType/,
    );

    // 2) discoverCandidates 标记错误且不返回 vcsType / target
    const [dualCandidate] = await discoverCandidates([{ root: dualRoot }]);
    assert.ok(dualCandidate);
    assert.match(dualCandidate.error ?? '', /同时存在 \.svn 与 \.git.*vcsType/);
    assert.equal(dualCandidate.vcsType, undefined);
    assert.equal(dualCandidate.target, undefined);

    // 3) ConnectionController.project() 无论候选来自 discoverCandidates 还是外部伪造 vcsType 均必须阻断共存目录
    const { value } = await createController(t, {
        candidates: async () => discoverCandidates([{ root: dualRoot }]),
    });
    await value.apply({ mode: 'local', reviewIdentity: '共存阻断审核者' });
    await assert.rejects(
        value.project({ candidateId: dualCandidate.id, enabled: true }),
        /同时存在 \.svn 与 \.git.*vcsType/,
    );
    assert.equal((await value.status()).projects.length, 0);

    const { value: spoofedController } = await createController(t, {
        candidates: async () => [
            {
                id: 'spoofed-dual',
                label: 'dual-repo',
                root: dualRoot,
                current: true,
                vcsType: 'git',
                target: 'main',
            },
        ],
    });
    await spoofedController.apply({ mode: 'local', reviewIdentity: '防御校验审核者' });
    await assert.rejects(
        spoofedController.project({ candidateId: 'spoofed-dual', enabled: true }),
        /同时存在 \.svn 与 \.git.*vcsType/,
    );
    assert.equal((await spoofedController.status()).projects.length, 0);

    // 4) 嵌套于父 Git 仓下的独立 SVN 工作副本必须识别为 svn 而非被父 Git 仓劫持
    const parentGit = await createGitFixture();
    const svnRepoDir = await mkdtemp(path.join(os.tmpdir(), 'p1-13-svn-repo-'));
    t.after(async () => {
        await rm(parentGit, { recursive: true, force: true });
        await rm(svnRepoDir, { recursive: true, force: true });
    });
    await cloneEmptySvnRepo(svnRepoDir);
    const repoUrl = pathToFileURL(svnRepoDir).href;
    runCommand('svn', ['mkdir', '-m', 'init trunk', `${repoUrl}/trunk`], svnRepoDir);
    const nestedSvn = path.join(parentGit, 'nested-svn');
    runCommand('svn', ['checkout', `${repoUrl}/trunk`, nestedSvn], parentGit);

    const resolvedNested = await resolveWorktree(nestedSvn);
    assert.equal(resolvedNested.vcsType, 'svn');
    assert.equal(resolvedNested.root, await realpath(nestedSvn));

    const [svnCandidate] = await discoverCandidates([{ root: nestedSvn }]);
    assert.equal(svnCandidate.error, undefined);
    assert.equal(svnCandidate.vcsType, 'svn');
    assert.equal(svnCandidate.target, '^/trunk');
});

test('P1-14 回归 (AC-PLUGIN-CENTRAL-04): forget 删除非当前或已停用外部中央配置前必须核验远端未决与不可达门禁，并支持干净本地日志下的显式强制确认', async (t) => {
    const centralA = await setupCentral(t);
    const urlA = await centralA.app.listen({ host: '127.0.0.1', port: 0 });
    const portA = Number(new URL(urlA).port);
    const centralIdA = centralA.app.database.centralId;
    const nodeA = centralA.app.database.createNode('外部中央A节点');
    const root = await createGitFixture();
    t.after(() => rm(root, { recursive: true, force: true }));

    const candidates = () => discoverCandidates([{ root }]);
    const { value, directory } = await createController(t, { candidates });

    // 1) 连接外部中央 A 并接入项目，在 A 上受理一条未决指令（queued）
    await value.apply({ mode: 'external', centerUrl: urlA, ...nodeA, label: '中央A' });
    await value.project({ candidateId: (await candidates())[0].id, enabled: true });
    const projectA = (await value.status()).projects[0];
    const queued = await centralA.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectA.projectId}/commands`,
        headers: centralA.headers,
        payload: {
            operation: 'audit',
            idempotencyKey: 'p1-14-non-current-pending',
            payload: { note: '验证非当前删除门禁' },
        },
    });
    assert.equal(queued.statusCode, 202, queued.body);

    // 2) 中央 A 断网离线，按失联门禁切至本机托管（保留 A 为非当前已保存外部中央）
    await centralA.app.close();
    await value.apply({ mode: 'local', reviewIdentity: '失联切本机审核者' });
    assert.ok(
        (await value.status()).savedConnections.some((conn) => conn.centralId === centralIdA),
    );

    // 3) 非当前中央 A 离线时，普通删除必须因不可达门禁被拒，凭据和保存列表均保留
    await assert.rejects(value.forget({ centralId: centralIdA, stopCurrent: false }), {
        code: 'server_unavailable',
    });
    const secretsAfterOfflineBlock = JSON.parse(
        await readFile(path.join(directory, 'connection-secrets.json'), 'utf8'),
    );
    assert.ok(secretsAfterOfflineBlock.nodes[centralIdA]);

    // 4) 中央 A 恢复在线且仍有未决指令，普通删除非当前 A 必须因远端未决被拒并展示完整 blockers
    const restoredA = await centralA.createCentralApp({
        dataDir: centralA.dataDir,
        clock: () => new Date(Date.now() + 31_000),
    });
    await restoredA.listen({ host: '127.0.0.1', port: portA });
    t.after(() => restoredA.close());

    await assert.rejects(value.forget({ centralId: centralIdA, stopCurrent: false }), (error) => {
        assert.equal(error.code, 'connection_busy');
        assert.match(error.message, /未决/);
        assert.deepEqual(
            error.blockers?.map(({ projectId, operation, state }) => ({
                projectId,
                operation,
                state,
            })),
            [{ projectId: projectA.projectId, operation: 'audit', state: 'queued' }],
        );
        return true;
    });
    const secretsAfterPendingBlock = JSON.parse(
        await readFile(path.join(directory, 'connection-secrets.json'), 'utf8'),
    );
    assert.ok(secretsAfterPendingBlock.nodes[centralIdA]);
    assert.ok(
        (await value.status()).savedConnections.some((conn) => conn.centralId === centralIdA),
    );

    // 5) 再次令中央 A 离线并向本机 journal 写入待确认回报：即使显式 force: true 也必须被本地未决阻断
    await restoredA.close();
    const journalFile = path.join(directory, 'connections', centralIdA, 'journal.sqlite');
    const journal = new DatabaseSync(journalFile);
    try {
        journal.exec("INSERT INTO outbox VALUES ('p1-14-local-unconfirmed', 1, '{}')");
        await assert.rejects(
            value.forget({ centralId: centralIdA, stopCurrent: false, force: true }),
            { code: 'connection_busy' },
        );
        journal.exec("DELETE FROM outbox WHERE command_id='p1-14-local-unconfirmed'");
    } finally {
        journal.close();
    }

    // 6) 本地日志干净且远端不可达时，显式强制确认（force: true）允许清理已失联外部中央配置
    await value.forget({ centralId: centralIdA, stopCurrent: false, force: true });
    const secretsAfterForce = JSON.parse(
        await readFile(path.join(directory, 'connection-secrets.json'), 'utf8'),
    );
    assert.equal(secretsAfterForce.nodes[centralIdA], undefined);
    assert.equal(
        (await value.status()).savedConnections.some((conn) => conn.centralId === centralIdA),
        false,
    );
});

test('P1-14 回归 (AC-PLUGIN-CENTRAL-04): 非当前外部中央地址身份漂移及已停用当前外部中央含远端未决时均阻断普通删除', async (t) => {
    const { value, directory } = await createController(t);
    const imposterRequests = [];
    const imposter = createServer((req, res) => {
        imposterRequests.push({ path: req.url, authorized: Boolean(req.headers.authorization) });
        res.setHeader('content-type', 'application/json');
        res.end(
            JSON.stringify({
                centralId: 'imposter-central-id-1234',
                protocolVersion: 1,
            }),
        );
    });
    await new Promise((resolve) => imposter.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => imposter.close(resolve)));
    const imposterUrl = `http://127.0.0.1:${imposter.address().port}/`;

    const disabledCentralId = 'disabled-central-id-1234';
    const disabledNodeId = 'disabled-node-id-1234';
    const disabledServer = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/v1/info') {
            res.end(JSON.stringify({ centralId: disabledCentralId, protocolVersion: 1 }));
            return;
        }
        res.end(
            JSON.stringify({
                centralId: disabledCentralId,
                nodeId: disabledNodeId,
                instanceId: '',
                activeInstance: false,
                online: false,
                projects: [{ projectId: 'proj-disabled', name: '停用测试项目', enabled: true }],
                pending: 1,
                pendingCommands: [
                    {
                        commandId: 'cmd-disabled-1',
                        projectId: 'proj-disabled',
                        operation: 'audit',
                        state: 'queued',
                    },
                ],
            }),
        );
    });
    await new Promise((resolve) => disabledServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => disabledServer.close(resolve)));
    const disabledUrl = `http://127.0.0.1:${disabledServer.address().port}/`;

    const driftedCentralId = 'original-central-id-1234';
    await writeFile(
        path.join(directory, 'connection.json'),
        JSON.stringify({
            version: 1,
            enabled: false,
            mode: 'external',
            centralId: disabledCentralId,
            centerUrl: disabledUrl,
            reviewIdentity: '',
            profiles: {
                [disabledCentralId]: {
                    nodeId: disabledNodeId,
                    centerUrl: disabledUrl,
                    workspaces: [],
                },
                [driftedCentralId]: {
                    nodeId: 'original-node-id-1234',
                    centerUrl: imposterUrl,
                    workspaces: [],
                },
            },
        }),
    );
    await writeFile(
        path.join(directory, 'connection-secrets.json'),
        JSON.stringify({
            password: 'fixture-password',
            nodes: {
                [disabledCentralId]: {
                    nodeId: disabledNodeId,
                    token: 'disabled-credential-secret-value',
                },
                [driftedCentralId]: {
                    nodeId: 'original-node-id-1234',
                    token: 'drifted-credential-secret-value',
                },
            },
        }),
    );

    // 1) 非当前外部中央地址身份漂移时，必须报 central_identity_changed 且不发送旧凭据到 /node-api/v1/status
    await assert.rejects(value.forget({ centralId: driftedCentralId, stopCurrent: false }), {
        code: 'central_identity_changed',
    });
    assert.deepEqual(imposterRequests, [{ path: '/api/v1/info', authorized: false }]);

    // 2) 已手动停用（enabled: false，非 forcedStopped）但仍持凭据的当前外部中央有远端未决时，同样阻断普通删除
    await assert.rejects(
        value.forget({ centralId: disabledCentralId, stopCurrent: false }),
        (error) => {
            assert.equal(error.code, 'connection_busy');
            assert.equal(error.blockers?.[0]?.commandId, 'cmd-disabled-1');
            return true;
        },
    );
});
