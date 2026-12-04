import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { API_PREFIX, ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { createGitFixture, runCommand, createIsolatedStatePath } from './helpers.mjs';
import { writeCandidate } from './fixtures/contract.mjs';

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

function commitAll(root, message) {
    runCommand('git', ['add', '.ai-review'], root);
    runCommand('git', ['commit', '-q', '-m', message], root);
}

test('G10：未提交的本地草稿只作 local 诊断，不进入共享流程、不计共享 KPI（AC-READ-01）', async () => {
    const root = await createGitFixture();
    await writeCandidate(root, '20261109-shared-a');
    commitAll(root, 'fixture');
    const { base } = await startApi(root);

    await writeCandidate(root, '20261109-local-draft');
    const queue = await (await fetch(`${base}/queue`)).json();
    const shared = queue.items.find((item) => item.id.endsWith('shared-a'));
    const draft = queue.items.find((item) => item.id.endsWith('local-draft'));
    assert.equal(shared?.local, undefined, '已提交候选是共享事实');
    assert.equal(draft?.local, true, '未提交草稿只作 local 诊断');
    assert.equal(queue.counts.open, 1, 'local 不计入共享 KPI');
});

test('G10：详情读取 HEAD 同一快照——工作区手改不进入共享事实；改动候选标记 local', async () => {
    const root = await createGitFixture();
    await writeCandidate(root, '20261109-shared-b');
    commitAll(root, 'fixture');
    const { base } = await startApi(root);

    const reviewPath = path.join(root, '.ai-review', '2026-11', '20261109-shared-b', 'review.md');
    const original = await readFile(reviewPath, 'utf8');
    await writeFile(reviewPath, original.replace('net: 20261109-shared-b', '本地篡改标题'), 'utf8');

    const queue = await (await fetch(`${base}/queue`)).json();
    const item = queue.items.find((entry) => entry.id.endsWith('shared-b'));
    assert.equal(item?.local, true, '存在本地改动的候选标记 local');
    assert.equal(queue.counts.open, 0, 'local 候选不计共享 KPI');

    const detail = await (
        await fetch(`${base}/candidate?id=${encodeURIComponent('2026-11/20261109-shared-b')}`)
    ).json();
    assert.equal(
        detail.candidate.meta.title,
        'net: 20261109-shared-b',
        '详情使用 HEAD 内容，不从工作区拼凑',
    );

    await writeFile(reviewPath, original, 'utf8');
    const queue2 = await (await fetch(`${base}/queue`)).json();
    assert.equal(queue2.items.find((entry) => entry.id.endsWith('shared-b'))?.local, undefined);
    assert.equal(queue2.counts.open, 1);
});

test('G8：非 Owner 可发表意见评论但处理操作返回 403；takeover 允许 Owner 派发第三方、非 Owner 仅可接管给自己（AC-SECURITY-01 / AC-ROUTING-01）', async () => {
    const root = await createGitFixture();
    await writeCandidate(root, '20261109-owned');
    commitAll(root, 'fixture');
    const { base } = await startApi(root, 'other');
    const guard = {
        id: '2026-11/20261109-owned',
        expectedRevision: 1,
        expectedOwner: 'tester',
        expectedUpdatedAt: '2026-11-01T10:00:00+08:00',
    };
    const post = (route, body) =>
        fetch(`${base}${route}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });

    // 非 Owner 可以发表意见评论并记录真实评论人 author='other'
    const comment = await post('/comments', { ...guard, content: '同事建议评论' });
    assert.equal(comment.status, 200);
    const commentBody = await comment.json();
    assert.equal(commentBody.comment.author, 'other');

    const guard2 = {
        id: '2026-11/20261109-owned',
        expectedRevision: commentBody.candidate.meta.recordRevision,
        expectedOwner: 'tester',
        expectedUpdatedAt: commentBody.candidate.meta.updatedAt,
    };

    // 非 Owner 修改评论状态、人工处置、批准或转派给第三方必须返回 403
    const statusChange = await post('/comment-status', {
        ...guard2,
        commentId: commentBody.comment.id,
        status: 'resolved',
    });
    assert.equal(statusChange.status, 403);
    assert.equal((await statusChange.json()).error.code, 'forbidden');

    const decision = await post('/finding/decision', {
        ...guard2,
        action: 'accept_as_is',
        reason: '越权接受现状',
    });
    assert.equal(decision.status, 403);
    const approve = await post('/approve', { ...guard2, optionId: 'opt-a', patchId: 1 });
    assert.equal(approve.status, 403);

    const thirdPartyTransfer = await post('/takeover', { ...guard2, owner: 'charlie' });
    assert.equal(thirdPartyTransfer.status, 403);
    assert.equal((await thirdPartyTransfer.json()).error.code, 'forbidden');

    // 非 Owner 仅允许接管给自己
    const takeover = await post('/takeover', { ...guard2, owner: 'other' });
    assert.equal(takeover.status, 200);
    const takeoverBody = await takeover.json();
    const guard3 = {
        id: '2026-11/20261109-owned',
        expectedRevision: takeoverBody.candidate.meta.recordRevision,
        expectedOwner: 'other',
        expectedUpdatedAt: takeoverBody.candidate.meta.updatedAt,
    };

    // 成为 Owner 后不可再重复派发给自己（422），但可主动派发给第三方（200）
    const selfAssign = await post('/takeover', { ...guard3, owner: 'other' });
    assert.equal(selfAssign.status, 422);

    const assignToTester = await post('/takeover', { ...guard3, owner: 'tester' });
    assert.equal(assignToTester.status, 200);
    const assignedBody = await assignToTester.json();
    assert.equal(assignedBody.candidate.meta.owner, 'tester');
});

test('G10：整个 .ai-review 未跟踪（首次审查）时本地候选仍可见——status 目录折叠不得吞掉 local 诊断', async () => {
    const root = await createGitFixture();
    await writeCandidate(root, '20261112-first-audit');
    const { base } = await startApi(root);

    const queue = await (await fetch(`${base}/queue`)).json();
    const item = queue.items.find((entry) => entry.id.endsWith('first-audit'));
    assert.equal(item?.local, true, '整目录未跟踪的候选必须以 local 诊断出现在队列');
    assert.equal(item?.localOnly, true, 'local-only 标记必须区分“目录整体未进入共享快照”');
    assert.equal(queue.counts.open, 0, 'local 不计入共享 KPI');

    const detail = await fetch(
        `${base}/candidate?id=${encodeURIComponent('2026-11/20261112-first-audit')}`,
    );
    assert.equal(detail.status, 404, 'local-only 候选不存在于共享快照，详情应 404');

    await writeFile(path.join(root, '.gitignore'), '.ai-review/\n', 'utf8');
    const ignored = await (await fetch(`${base}/queue`)).json();
    assert.equal(
        ignored.items.find((entry) => entry.id.endsWith('first-audit'))?.localOnly,
        true,
        '.ai-review 被 gitignore 时本地候选诊断仍可见',
    );

    await rm(path.join(root, '.gitignore'), { force: true });
    commitAll(root, 'commit candidates');
    const shared = await (await fetch(`${base}/queue`)).json();
    const sharedItem = shared.items.find((entry) => entry.id.endsWith('first-audit'));
    assert.equal(sharedItem?.local, undefined, '提交后是共享事实');
    assert.equal(sharedItem?.localOnly, undefined);
    assert.equal(shared.counts.open, 1);
});
