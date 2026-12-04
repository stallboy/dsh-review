import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { createGitFixture, testConcurrency } from './helpers.mjs';
import { setupCentral } from './central-helpers.mjs';

const entry = new URL('../packages/dsh-plugin/dist/connection/controller.js', import.meta.url);

async function controller(t, options = {}) {
    assert.equal(existsSync(entry), true, '插件中央连接控制器尚未实现');
    const directory = await mkdtemp(path.join(os.tmpdir(), 'plugin-connection-'));
    const { ConnectionController } = await import(entry);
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
    return { value, directory, ConnectionController };
}

describe('plugin-central-connection-switch', { concurrency: testConcurrency(4) }, () => {
    test('旧配置升级后可按中央切换并恢复已保存地址、节点和工作副本', async (t) => {
        const first = (await setupCentral(t)).app;
        const second = (await setupCentral(t)).app;
        const firstUrl = await first.listen({ host: '127.0.0.1', port: 0 });
        const secondUrl = await second.listen({ host: '127.0.0.1', port: 0 });
        const firstNode = first.database.createNode('旧配置节点');
        const secondNode = second.database.createNode('团队节点');
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true }));
        const { discoverCandidates } = await import(
            '../packages/dsh-plugin/dist/connection/config.js'
        );
        const candidates = () => discoverCandidates([{ root }]);
        const { value, directory, ConnectionController } = await controller(t, { candidates });
        await value.apply({ mode: 'external', centerUrl: firstUrl, ...firstNode });
        await value.project({ candidateId: (await candidates())[0].id, enabled: true });
        const original = await value.status();
        await value.stop();
        const filename = path.join(directory, 'connection.json');
        const legacy = JSON.parse(await readFile(filename, 'utf8'));
        delete legacy.profiles[original.centralId].centerUrl;
        await writeFile(filename, JSON.stringify(legacy));

        const restored = new ConnectionController({ directory, candidates, pollIntervalMs: 100 });
        t.after(() => restored.stop());
        await restored.init();
        const activeTarget = (await controller(t)).value;
        await activeTarget.apply({ mode: 'external', centerUrl: secondUrl, ...secondNode });
        await assert.rejects(
            restored.apply({ mode: 'external', centerUrl: secondUrl, ...secondNode }),
            { code: 'instance_conflict' },
        );
        assert.equal((await restored.status()).nodeOnline, true);
        assert.equal((await restored.status()).centralId, original.centralId);
        await activeTarget.stop();
        await restored.apply({
            mode: 'external',
            centerUrl: secondUrl,
            ...secondNode,
            label: '团队中央',
        });
        const other = await restored.status();
        assert.equal(other.projects.length, 0);
        assert.deepEqual(
            other.savedConnections.map((connection) => [
                connection.centralId,
                connection.centerUrl,
                connection.label,
            ]),
            [
                [original.centralId, original.centerUrl, undefined],
                [second.database.centralId, other.centerUrl, '团队中央'],
            ],
        );
        assert.equal(JSON.stringify(other.savedConnections).includes(firstNode.token), false);
        assert.equal(JSON.stringify(other.savedConnections).includes(secondNode.token), false);
        await assert.rejects(
            restored.apply({
                mode: 'external',
                centerUrl: secondUrl,
                expectedCentralId: original.centralId,
            }),
            { code: 'central_identity_changed' },
        );
        assert.equal((await restored.status()).centralId, second.database.centralId);
        const saved = { centerUrl: original.centerUrl, expectedCentralId: original.centralId };
        assert.equal((await restored.test(saved)).authenticated, true);
        await restored.apply({ savedCentralId: original.centralId, centerUrl: secondUrl });
        const back = await restored.status();
        assert.equal(back.nodeId, firstNode.nodeId);
        assert.equal(back.projects[0].workspaceId, original.projects[0].workspaceId);
        assert.equal(back.projects[0].projectId, original.projects[0].projectId);
        await restored.forget({ centralId: second.database.centralId, stopCurrent: false });
        assert.equal((await restored.status()).nodeOnline, true);
        assert.deepEqual(
            (await restored.status()).savedConnections.map((connection) => connection.centralId),
            [original.centralId],
        );
        await assert.rejects(
            restored.apply({ savedCentralId: second.database.centralId }),
            /已保存的连接不存在/,
        );
        await assert.rejects(
            restored.forget({ centralId: original.centralId, stopCurrent: false }),
            /正在使用/,
        );
        await restored.forget({ centralId: original.centralId, stopCurrent: true });
        const empty = await restored.status();
        assert.equal(empty.configured, true);
        assert.equal(empty.enabled, false);
        assert.equal(empty.centralId, '');
        assert.deepEqual(empty.savedConnections, []);
        const retained = JSON.parse(await readFile(filename, 'utf8'));
        assert.equal(retained.profiles[original.centralId].centerUrl, undefined);
        assert.equal(
            retained.profiles[original.centralId].workspaces[0].projectId,
            original.projects[0].projectId,
        );
        const secrets = JSON.parse(
            await readFile(path.join(directory, 'connection-secrets.json'), 'utf8'),
        );
        assert.equal(secrets.nodes[original.centralId], undefined);
        assert.equal(secrets.nodes[other.centralId], undefined);
        assert.equal((await fetch(new URL('api/v1/info', original.centerUrl))).status, 200);
        await assert.rejects(
            restored.apply({ mode: 'external', centerUrl: firstUrl, nodeId: firstNode.nodeId }),
            { code: 'invalid_token' },
        );
        await restored.stop();
        const restarted = new ConnectionController({ directory, candidates });
        t.after(() => restarted.stop());
        await restarted.init();
        assert.equal((await restarted.status()).centralId, '');
        await restarted.apply({ mode: 'external', centerUrl: firstUrl, ...firstNode });
        assert.equal(
            (await restarted.status()).projects[0].projectId,
            original.projects[0].projectId,
        );
        await restarted.stop();
    });

    test('未决中央任务阻止停用和更换中央，节点凭据与用户身份分别保存', async (t) => {
        let runtime;
        t.after(() => runtime?.stop());
        const { app, headers } = await setupCentral(t);
        const centerUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const node = app.database.createNode('未决节点');
        const root = await createGitFixture();
        const { discoverCandidates } = await import(
            '../packages/dsh-plugin/dist/connection/config.js'
        );
        const candidates = () => discoverCandidates([{ root }]);
        const { value } = await controller(t, { candidates });
        runtime = value;
        t.after(() => rm(root, { recursive: true, force: true }));
        await value.apply({ mode: 'external', centerUrl, ...node });
        await value.project({ candidateId: (await candidates())[0].id, enabled: true });
        const project = (await value.status()).projects[0];
        const accepted = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/commands`,
            headers,
            payload: {
                operation: 'audit',
                idempotencyKey: 'pending-switch',
                payload: { note: '验证' },
            },
        });
        assert.equal(accepted.statusCode, 202, accepted.body);
        await assert.rejects(value.disable(), (error) => {
            assert.equal(error.code, 'connection_busy');
            assert.deepEqual(
                error.blockers.map(({ projectId, operation, state }) => ({
                    projectId,
                    operation,
                    state,
                })),
                [{ projectId: project.projectId, operation: 'audit', state: 'queued' }],
            );
            assert.equal(
                error.blockers[0].project,
                app.database.getProject(project.projectId).name,
            );
            return true;
        });
        await assert.rejects(
            value.forget({ centralId: app.database.centralId, stopCurrent: true }),
            /未决|未核验|未确认/,
        );
        await assert.rejects(
            value.apply({ mode: 'local', reviewIdentity: '其他中央审核者' }),
            /未决|未核验|未确认/,
        );
        assert.equal((await value.status()).centralId, app.database.centralId);
        await assert.rejects(value.disable('another-central'), /重新确认/);
        await value.disable(app.database.centralId);
        const stopped = await value.status();
        assert.equal(stopped.enabled, false);
        assert.equal(stopped.phase, 'stopped');
        assert.equal(app.database.pendingNodeCommands(node.nodeId), 1);
        assert.equal((await fetch(new URL('api/v1/info', centerUrl))).status, 200);
        await assert.rejects(
            value.apply({ mode: 'local', reviewIdentity: '其他中央审核者' }),
            /恢复强制退出/,
        );
        await assert.rejects(value.forget({ centralId: app.database.centralId }), /恢复强制退出/);
        const activate = app.database.activateNode;
        try {
            app.database.activateNode = () => {
                throw new Error('无法激活节点');
            };
            await assert.rejects(value.apply({ mode: 'external', centerUrl, ...node }));
            await assert.rejects(
                value.apply({ mode: 'local', reviewIdentity: '其他中央审核者' }),
                /恢复强制退出/,
            );
            await assert.rejects(
                value.forget({ centralId: app.database.centralId }),
                /恢复强制退出/,
            );
        } finally {
            app.database.activateNode = activate;
        }
        await value.apply({ mode: 'external', centerUrl, ...node });
        assert.equal((await value.status()).projects[0].projectId, project.projectId);
    });

    test('删除配置先校验原中央，凭据清理后中断仍可继续删除', async (t) => {
        const { value, directory } = await controller(t);
        const requests = [];
        const server = createServer((req, res) => {
            requests.push({ path: req.url, authorized: Boolean(req.headers.authorization) });
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ centralId: 'different-central-id', protocolVersion: 1 }));
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise((resolve) => server.close(resolve)));
        const centralId = 'original-central-id';
        const centerUrl = `http://127.0.0.1:${server.address().port}/`;
        const configFile = path.join(directory, 'connection.json');
        const secretsFile = path.join(directory, 'connection-secrets.json');
        const config = {
            version: 1,
            enabled: true,
            mode: 'external',
            centralId,
            centerUrl,
            reviewIdentity: '',
            profiles: {},
        };
        await writeFile(configFile, JSON.stringify(config));
        await writeFile(
            secretsFile,
            JSON.stringify({
                password: 'fixture',
                nodes: {
                    [centralId]: { nodeId: 'original-node-id', token: 'original-credential-value' },
                },
            }),
        );
        await assert.rejects(value.forget({ centralId, stopCurrent: true }), {
            code: 'central_identity_changed',
        });
        assert.deepEqual(requests, [{ path: '/api/v1/info', authorized: false }]);
        assert.equal((await value.status()).centralId, centralId);

        await writeFile(configFile, JSON.stringify({ ...config, enabled: false }));
        await writeFile(secretsFile, JSON.stringify({ password: 'fixture', nodes: {} }));
        await value.forget({ centralId, stopCurrent: false });
        assert.equal((await value.status()).centralId, '');
        assert.equal(requests.length, 1);
    });

    test('两个首次配置实例不能在取得锁之前覆盖活动实例的设置和秘密', async (t) => {
        const { value, directory, ConnectionController } = await controller(t);
        const other = new ConnectionController({
            directory,
            candidates: async () => [],
            localEntry: new URL('../apps/server/dist/owned.js', import.meta.url),
        });
        t.after(() => other.stop());
        await other.init();
        await value.apply({ mode: 'local', reviewIdentity: '锁持有者' });
        const settings = await readFile(path.join(directory, 'connection.json'), 'utf8');
        const secrets = await readFile(path.join(directory, 'connection-secrets.json'), 'utf8');
        await assert.rejects(
            other.apply({ mode: 'local', reviewIdentity: '第二实例' }),
            /已有活动中央连接/,
        );
        assert.equal(await readFile(path.join(directory, 'connection.json'), 'utf8'), settings);
        assert.equal(
            await readFile(path.join(directory, 'connection-secrets.json'), 'utf8'),
            secrets,
        );
    });

    test('恢复启动等待实例锁期间发生的手动停用不会被旧配置撤销', async (t) => {
        const { value, directory, ConnectionController } = await controller(t);
        await value.apply({ mode: 'local', reviewIdentity: '停用审核者' });
        const other = new ConnectionController({
            directory,
            candidates: async () => [],
            localEntry: new URL('../apps/server/dist/owned.js', import.meta.url),
        });
        t.after(() => other.stop());
        let entered, release;
        const waiting = new Promise((resolve) => {
            entered = resolve;
        });
        const acquire = other.acquire.bind(other);
        other.acquire = async () => {
            entered();
            await new Promise((resolve) => {
                release = resolve;
            });
            await acquire();
        };
        const restoring = other.init();
        await waiting;
        await value.disable();
        release();
        await restoring;
        const status = await other.status();
        assert.equal(status.phase, 'stopped');
        assert.equal(status.enabled, false);
        assert.equal(
            JSON.parse(await readFile(path.join(directory, 'connection.json'), 'utf8')).enabled,
            false,
        );
    });

    test('新增其他项目与插件重启保留中央页面修改的名称及停用状态', async (t) => {
        let runtime;
        t.after(() => runtime?.stop());
        const { app, headers } = await setupCentral(t);
        const centerUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const node = app.database.createNode('中央配置节点');
        const roots = [await createGitFixture(), await createGitFixture()];
        const { discoverCandidates } = await import(
            '../packages/dsh-plugin/dist/connection/config.js'
        );
        const candidates = () => discoverCandidates(roots.map((root) => ({ root })));
        const { value, directory, ConnectionController } = await controller(t, { candidates });
        runtime = value;
        t.after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));
        const found = await candidates();
        await value.apply({ mode: 'external', centerUrl, ...node });
        await value.project({ candidateId: found[0].id, enabled: true });
        const project = (await value.status()).projects[0];
        const updated = await app.inject({
            method: 'PUT',
            url: `/api/v1/projects/${project.projectId}`,
            headers,
            payload: { name: '中央已命名项目', enabled: false },
        });
        assert.equal(updated.statusCode, 200, updated.body);
        await value.project({ candidateId: found[1].id, enabled: true });
        assert.equal(app.database.getProject(project.projectId).enabled, false);
        assert.equal(app.database.getProject(project.projectId).name, '中央已命名项目');
        await value.stop();
        const restored = new ConnectionController({ directory, candidates, pollIntervalMs: 100 });
        runtime = restored;
        await restored.init();
        const after = (await restored.status()).projects.find(
            (value) => value.projectId === project.projectId,
        );
        assert.equal(after.enabled, false);
        assert.equal(after.label, '中央已命名项目');
        const previousSequence =
            app.database.sql
                .prepare('SELECT sequence FROM snapshots WHERE project_id=?')
                .get(project.projectId)?.sequence ?? 0;
        const enabled = await app.inject({
            method: 'PUT',
            url: `/api/v1/projects/${project.projectId}`,
            headers,
            payload: { enabled: true },
        });
        assert.equal(enabled.statusCode, 200, enabled.body);
        let sequence = previousSequence;
        for (let attempt = 0; attempt < 200 && sequence <= previousSequence; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 30));
            sequence =
                app.database.sql
                    .prepare('SELECT sequence FROM snapshots WHERE project_id=?')
                    .get(project.projectId)?.sequence ?? 0;
        }
        assert.ok(sequence > previousSequence, '中央重新启用后应恢复快照采集，不要求重启插件');
        await restored.stop();
    });
});
