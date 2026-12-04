import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { API_PREFIX, ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { createGitFixture, runCommand, createIsolatedStatePath } from './helpers.mjs';
import { reviewFixture, writeCandidate as writeSchemaCandidate } from './fixtures/contract.mjs';

const servers = [];
after(async () => {
    await Promise.all(servers.map((server) => server.close()));
});

async function startApi(root, owner = 'tester') {
    const settings = {
        ...DEFAULT_SETTINGS,
        repoRoot: root,
        owner,
        vcsType: 'git',
        runner: 'manual',
        syncBeforeApprove: false,
    };
    const api = new ReviewApi({
        settings,
        saveSettings: async (next) => next,
        statePath: await createIsolatedStatePath(),
    });
    await api.init();
    const server = createServer((req, res) => {
        void api.handle(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const base = `http://127.0.0.1:${String(address.port)}${API_PREFIX}`;
    servers.push(server);
    return { base };
}

function candidateFm(slug, updatedAt = '2026-11-01T10:00:00+08:00') {
    return reviewFixture(slug, { title: `net: ${slug}`, updatedAt });
}

async function writeCandidate(root, slug) {
    await writeSchemaCandidate(root, slug, { review: { title: `net: ${slug}` } });
}

function commitAll(root, message) {
    runCommand('git', ['add', '.ai-review'], root);
    runCommand('git', ['commit', '-q', '-m', message], root);
}

test('§4.8：扫描缓存不跨快照复用——HEAD 前进后新共享内容立即可见', async () => {
    const root = await createGitFixture();
    await writeCandidate(root, '20261113-cache-a');
    commitAll(root, 'fixture');
    const { base } = await startApi(root);

    const before = await (await fetch(`${base}/queue`)).json();
    assert.equal(before.items.length, 1, '首扫见 1 个共享候选');

    const repeat = await (await fetch(`${base}/queue`)).json();
    assert.deepEqual(
        repeat.items.map((item) => item.id),
        before.items.map((item) => item.id),
    );

    const reviewPath = path.join(root, '.ai-review', '2026-11', '20261113-cache-a', 'review.md');
    const original = await readFile(reviewPath, 'utf8');
    await writeFile(
        reviewPath,
        original.replace('net: 20261113-cache-a', 'net: 缓存后新标题'),
        'utf8',
    );
    await writeCandidate(root, '20261113-cache-b');
    commitAll(root, 'advance head');
    const afterCommit = await (await fetch(`${base}/queue`)).json();
    assert.equal(afterCommit.items.length, 2, '新提交的候选必须立即可见');
    assert.equal(
        afterCommit.items.find((item) => item.id.endsWith('cache-a'))?.title,
        'net: 缓存后新标题',
        'HEAD 变化后不得返回旧快照内容',
    );
});

test('§7.1：本地视图层不缓存——工作区改动在下一请求立即标记 local（含 -uall 新文件）', async () => {
    const root = await createGitFixture();
    await writeCandidate(root, '20261113-local-a');
    await writeCandidate(root, '20261113-local-b');
    commitAll(root, 'fixture');
    const { base } = await startApi(root);

    const warm = await (await fetch(`${base}/queue`)).json();
    assert.equal(
        warm.items.every((item) => item.local === undefined),
        true,
        '干净工作区无 local 标记',
    );

    // Git 默认把未跟踪的嵌套目录折叠成一条记录。这里用子目录验证文件级扫描能识别这项候选改动。
    await mkdir(path.join(root, '.ai-review', '2026-11', '20261113-local-a', 'sub'), {
        recursive: true,
    });
    await writeFile(
        path.join(root, '.ai-review', '2026-11', '20261113-local-a', 'sub', 'notes.md'),
        'draft',
        'utf8',
    );
    const withNewFile = await (await fetch(`${base}/queue`)).json();
    assert.equal(
        withNewFile.items.find((item) => item.id.endsWith('local-a'))?.local,
        true,
        '已跟踪候选目录内的未跟踪子目录（-uall 语义）必须使候选标记 local',
    );
    assert.equal(
        withNewFile.items.find((item) => item.id.endsWith('local-b'))?.local,
        undefined,
        '未改动候选不得误标 local',
    );

    const reviewPath = path.join(root, '.ai-review', '2026-11', '20261113-local-b', 'review.md');
    const original = await readFile(reviewPath, 'utf8');
    await writeFile(reviewPath, `${original}\n本地改动\n`, 'utf8');
    const withEdit = await (await fetch(`${base}/queue`)).json();
    assert.equal(
        withEdit.items.find((item) => item.id.endsWith('local-b'))?.local,
        true,
        '已跟踪文件的本地修改必须使候选标记 local',
    );
});

test('§4.8：错误条目不随快照键固化——broken 候选在缓存命中路径仍稳定出现', async () => {
    const root = await createGitFixture();
    // 留下对缺失补丁的引用，使共享扫描必然产生 broken 条目。
    const dir = path.join(root, '.ai-review', '2026-11', '20261113-broken-a');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'review.md'), candidateFm('20261113-broken-a'), 'utf8');
    commitAll(root, 'fixture broken');
    const { base } = await startApi(root);

    // 显式空 owner 才会包含没有 owner 的错误摘要，缺省会按当前操作者过滤。
    const first = await (await fetch(`${base}/queue?owner=`)).json();
    const firstItem = first.items.find((item) => item.id.endsWith('broken-a'));
    assert.ok(firstItem?.parseError, '首扫：补丁缺失的候选必须带 parseError');
    assert.ok(
        first.errors.some((error) => error.includes('broken-a')),
        '首扫：错误必须汇总',
    );

    // 再次请求覆盖共享缓存命中路径，检验未写入缓存的错误条目仍可见。
    const second = await (await fetch(`${base}/queue?owner=`)).json();
    const secondItem = second.items.find((item) => item.id.endsWith('broken-a'));
    assert.ok(secondItem?.parseError, '缓存命中：broken 候选必须仍带 parseError 出现');
    assert.ok(
        second.errors.some((error) => error.includes('broken-a')),
        '缓存命中：错误必须仍汇总',
    );
});

test('§7.1：缓存存在时 local-only 候选（未提交目录）仍实时出现与消失', async () => {
    const root = await createGitFixture();
    await writeCandidate(root, '20261113-localonly-base');
    commitAll(root, 'fixture');
    const { base } = await startApi(root);

    await (await fetch(`${base}/queue`)).json();

    await writeCandidate(root, '20261113-localonly-new');
    const withDraft = await (await fetch(`${base}/queue`)).json();
    const draft = withDraft.items.find((item) => item.id.endsWith('localonly-new'));
    assert.equal(draft?.local, true, '未提交候选必须实时出现为 local');
    assert.equal(draft?.localOnly, true, '未提交候选必须带 localOnly');
    assert.equal(withDraft.counts.open, 1, 'local-only 不计共享 KPI');

    await rm(path.join(root, '.ai-review', '2026-11', '20261113-localonly-new'), {
        recursive: true,
        force: true,
    });
    const afterRemove = await (await fetch(`${base}/queue`)).json();
    assert.equal(
        afterRemove.items.some((item) => item.id.endsWith('localonly-new')),
        false,
        '删除本地候选目录后必须实时从队列消失',
    );
});
