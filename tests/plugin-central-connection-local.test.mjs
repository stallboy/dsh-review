import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { describe } from 'node:test';
import { createGitFixture, testConcurrency } from './helpers.mjs';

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

describe('plugin-central-connection-local', { concurrency: testConcurrency(4) }, () => {
    test('已停用工作副本目录消失不影响其他项目恢复并保留历史', async (t) => {
        const roots = [await createGitFixture(t), await createGitFixture(t)];
        const { discoverCandidates } = await import(
            '../packages/dsh-plugin/dist/connection/config.js'
        );
        const candidates = () => discoverCandidates(roots.map((root) => ({ root })));
        let restored;
        t.after(() => restored?.stop());
        const { value, directory, ConnectionController } = await controller(t, { candidates });
        await value.apply({ mode: 'local', reviewIdentity: '停用目录审核者' });
        for (const candidate of await candidates())
            await value.project({ candidateId: candidate.id, enabled: true });
        const previous = (await value.status()).projects;
        await value.project({ workspaceId: previous[0].workspaceId, enabled: false });
        await value.stop();
        await rm(roots[0], { recursive: true, force: true });
        restored = new ConnectionController({
            directory,
            candidates,
            localEntry: new URL('../apps/server/dist/owned.js', import.meta.url),
        });
        await restored.init();
        const status = await restored.status();
        assert.equal(status.phase, 'ready', status.error);
        assert.equal(status.nodeOnline, true);
        assert.equal(status.projects.length, 2);
        assert.equal(status.projects[0].enabled, false);
        assert.equal(status.projects[0].projectId, previous[0].projectId);
        assert.equal(status.projects[1].enabled, true);
        const secrets = JSON.parse(
            await readFile(path.join(directory, 'connection-secrets.json'), 'utf8'),
        );
        const reply = await fetch(new URL('node-api/v1/status', status.centerUrl), {
            method: 'POST',
            headers: {
                authorization: `Bearer ${secrets.nodes[status.centralId].token}`,
                'content-type': 'application/json',
            },
            body: '{}',
        });
        const central = await reply.json();
        assert.equal(
            central.projects.find((project) => project.projectId === previous[0].projectId).enabled,
            false,
        );
    });

    test('缺失工作副本时连接和其他项目继续运行，故障项目仍可停用', async (t) => {
        const roots = [await createGitFixture(t), await createGitFixture(t)];
        const { discoverCandidates } = await import(
            '../packages/dsh-plugin/dist/connection/config.js'
        );
        const candidates = () => discoverCandidates(roots.map((root) => ({ root })));
        let restored;
        t.after(() => restored?.stop());
        const { value, directory, ConnectionController } = await controller(t, { candidates });
        await value.apply({ mode: 'local', reviewIdentity: '故障修复审核者' });
        for (const candidate of await candidates())
            await value.project({ candidateId: candidate.id, enabled: true });
        const project = (await value.status()).projects[0];
        await value.stop();
        await rm(roots[0], { recursive: true, force: true });
        restored = new ConnectionController({
            directory,
            candidates,
            localEntry: new URL('../apps/server/dist/owned.js', import.meta.url),
        });
        await restored.init();
        assert.equal((await restored.status()).phase, 'ready');
        assert.equal((await restored.status()).nodeOnline, true);
        await restored.project({ workspaceId: project.workspaceId, enabled: false });
        const status = await restored.status();
        assert.equal(status.phase, 'ready', status.error);
        assert.equal(status.projects[0].enabled, false);
        assert.equal(status.projects[1].enabled, true);
        assert.equal(status.error, '');
        const server = createServer((req, res) => {
            void restored.handle(req, res);
        });
        try {
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            const response = await fetch(
                `http://127.0.0.1:${server.address().port}/dsh-code-review/central/api/v1/auth/session`,
            );
            assert.equal(response.status, 200);
            const session = await response.json();
            assert.equal(session.user.username, 'local');
            assert.equal(session.localAccess, true);
            const database = new DatabaseSync(path.join(directory, 'central', 'central.sqlite'), {
                readOnly: true,
            });
            try {
                assert.equal(
                    database.prepare('SELECT COUNT(*) AS count FROM sessions').get().count,
                    0,
                );
            } finally {
                database.close();
            }
        } finally {
            await new Promise((resolve) => {
                server.closeAllConnections();
                server.close(resolve);
            });
        }
    });

    test('静态托管状态只返回安全中央地址与节点标识而不暴露凭据引用', async (t) => {
        const { value, directory, ConnectionController } = await controller(t);
        await value.stop();
        await writeFile(
            path.join(directory, 'managed-node.json'),
            JSON.stringify({
                centerUrl: 'https://static.example.test/',
                nodeId: 'static-node',
                tokenReference: 'STATIC_PRIVATE_REFERENCE',
                workspaces: [],
            }),
        );
        const staticCtrl = new ConnectionController({ directory, candidates: async () => [] });
        t.after(() => staticCtrl.stop());
        await staticCtrl.init();
        const status = await staticCtrl.status();
        assert.equal(status.staticManaged, true);
        assert.equal(status.phase, 'stopped');
        assert.equal(status.centerUrl, 'https://static.example.test/');
        assert.equal(status.nodeId, 'static-node');
        assert.equal(JSON.stringify(status).includes('STATIC_PRIVATE_REFERENCE'), false);
        await assert.rejects(
            staticCtrl.apply({ mode: 'local', reviewIdentity: '新身份' }),
            /静态托管模式/,
        );
    });

    test('AC-SETTINGS-01：节点默认执行配置与单工作副本覆盖持久化、校验 shadowGitRoot 边界并更新执行哈希', async (t) => {
        const root = await createGitFixture(t);
        const { discoverCandidates } = await import(
            '../packages/dsh-plugin/dist/connection/config.js'
        );
        const candidates = () => discoverCandidates([{ root }]);
        const { value } = await controller(t, { candidates });
        await value.apply({ mode: 'local', reviewIdentity: '配置审核者' });
        await value.project({ candidateId: (await candidates())[0].id, enabled: true });

        const before = await value.status();
        const workspaceId = before.projects[0].workspaceId;
        assert.deepEqual(before.executionSettings.stageExecutors, ['codex', 'claude']);

        await value.updateSettings({
            scope: 'node',
            settings: {
                stageExecutors: ['claude-code'],
                gateTimeoutMs: 120_000,
                syncBeforeApprove: false,
            },
        });
        const afterNode = await value.status();
        assert.deepEqual(afterNode.executionSettings.stageExecutors, ['claude']);
        assert.equal(afterNode.executionSettings.gateTimeoutMs, 120_000);
        assert.equal(afterNode.executionSettings.syncBeforeApprove, false);
        assert.equal(afterNode.projects[0].effectiveSettings.gateTimeoutMs, 120_000);

        // 禁止将 shadowGitRoot 放在工作副本目录内部
        await assert.rejects(
            value.updateSettings({
                scope: 'workspace',
                workspaceId,
                settings: { shadowGitRoot: path.join(root, '.shadow') },
            }),
            /shadowGitRoot 不能位于仓库工作副本内部/,
        );

        // 单工作副本覆盖 + 恢复继承节点默认
        await value.updateSettings({
            scope: 'workspace',
            workspaceId,
            settings: { gateTimeoutMs: 300_000, stageExecutors: [] },
        });
        const afterWs = await value.status();
        assert.equal(afterWs.projects[0].effectiveSettings.gateTimeoutMs, 300_000);
        assert.deepEqual(afterWs.projects[0].effectiveSettings.stageExecutors, []);
        assert.equal(afterWs.executionSettings.gateTimeoutMs, 120_000);

        await value.updateSettings({ scope: 'workspace', workspaceId, settings: null });
        const afterReset = await value.status();
        assert.equal(afterReset.projects[0].effectiveSettings.gateTimeoutMs, 120_000);
        assert.deepEqual(afterReset.projects[0].effectiveSettings.stageExecutors, ['claude']);
    });

    test('故障修复不能停用或接管仍有活动执行实例的项目', async (t) => {
        const root = await createGitFixture(t);
        const { discoverCandidates } = await import(
            '../packages/dsh-plugin/dist/connection/config.js'
        );
        const candidates = () => discoverCandidates([{ root }]);
        const { value, directory } = await controller(t, { candidates });
        await value.apply({ mode: 'local', reviewIdentity: '活动实例审核者' });
        await value.project({ candidateId: (await candidates())[0].id, enabled: true });
        const before = await value.status();
        const node = value.node;
        value.node = null;
        value.phase = 'error';
        try {
            await assert.rejects(
                value.project({ workspaceId: before.projects[0].workspaceId, enabled: false }),
                /原节点仍有活动实例/,
            );
            const secrets = JSON.parse(
                await readFile(path.join(directory, 'connection-secrets.json'), 'utf8'),
            );
            const response = await fetch(new URL('node-api/v1/status', before.centerUrl), {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${secrets.nodes[before.centralId].token}`,
                    'content-type': 'application/json',
                },
                body: '{}',
            });
            const status = await response.json();
            assert.equal(status.activeInstance, true);
            assert.equal(status.projects[0].enabled, true);
        } finally {
            value.node = node;
            value.phase = 'ready';
        }
    });

    test('故障项目停用遇到断开响应丢失时进入错误态并允许安全重试', async (t) => {
        const root = await createGitFixture(t);
        const { discoverCandidates } = await import(
            '../packages/dsh-plugin/dist/connection/config.js'
        );
        const candidates = () => discoverCandidates([{ root }]);
        let restored;
        t.after(() => restored?.stop());
        const { value, directory, ConnectionController } = await controller(t, { candidates });
        await value.apply({ mode: 'local', reviewIdentity: '断开重试审核者' });
        await value.project({ candidateId: (await candidates())[0].id, enabled: true });
        const workspaceId = (await value.status()).projects[0].workspaceId;
        await value.stop();
        await rm(root, { recursive: true, force: true });
        restored = new ConnectionController({
            directory,
            candidates,
            localEntry: new URL('../apps/server/dist/owned.js', import.meta.url),
        });
        await restored.init();
        const node = restored.node;
        assert.ok(node);
        await node.stop();
        restored.node = null;
        restored.phase = 'error';
        const request = restored.request.bind(restored);
        let lose = true;
        restored.request = async (...args) => {
            const response = await request(...args);
            if (args[1] === 'node-api/v1/disconnect' && lose) {
                lose = false;
                throw new Error('断开响应丢失');
            }
            return response;
        };
        await assert.rejects(restored.project({ workspaceId, enabled: false }), /断开响应丢失/);
        assert.equal((await restored.status()).phase, 'error');
        await restored.project({ workspaceId, enabled: false });
        assert.equal((await restored.status()).phase, 'ready');
        assert.equal((await restored.status()).projects[0].enabled, false);
    });
});
