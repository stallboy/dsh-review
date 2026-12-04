import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { createGitFixture, runCommand } from './helpers.mjs';
import { reviewFixture, patchFixture } from './fixtures/contract.mjs';

test('托管内部入口保留审核 guard 与 owner 校验，身份不会串扰全局设置', async (t) => {
    const root = await createGitFixture();
    const state = await mkdtemp(path.join(os.tmpdir(), 'central-review-state-'));
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const directory = path.join(root, '.ai-review/2026-11/fix-retry');
    await mkdir(directory, { recursive: true });
    await writeFile(
        path.join(directory, 'review.md'),
        reviewFixture('fix-retry', { baseRevision: JSON.stringify(base) }),
    );
    await writeFile(path.join(directory, '001.patch'), patchFixture());
    runCommand('git', ['add', '.ai-review'], root);
    runCommand('git', ['commit', '-qm', 'candidate'], root);
    const settings = {
        ...DEFAULT_SETTINGS,
        repoRoot: root,
        owner: 'local-owner',
        runner: 'manual',
        syncBeforeApprove: false,
    };
    const api = new ReviewApi({
        settings,
        saveSettings: async (next) => next,
        statePath: path.join(state, 'runtime.json'),
    });
    await api.init();
    t.after(async () => {
        await rm(root, { recursive: true, force: true });
        await rm(state, { recursive: true, force: true });
    });
    assert.equal(typeof api.invoke, 'function', '必须提供类型化内部调用入口');
    const actor = { userId: 'user-a', reviewIdentity: 'tester', commandId: 'command-a' };
    const other = { userId: 'user-b', reviewIdentity: 'other', commandId: 'command-b' };
    const query = { id: '2026-11/fix-retry' };
    const [mine, theirs] = await Promise.all([
        api.invoke({ method: 'GET', path: '/candidate', query, actor }),
        api.invoke({ method: 'GET', path: '/candidate', query, actor: other }),
    ]);
    assert.equal(mine.status, 200);
    assert.equal(mine.body.canAct, true);
    assert.equal(theirs.body.canAct, false);
    const meta = mine.body.candidate.meta;
    const payload = {
        id: query.id,
        expectedRevision: meta.recordRevision,
        expectedOwner: meta.owner,
        expectedUpdatedAt: meta.updatedAt,
        content: '请补充验证',
        revision: 1,
    };
    // G8 / AC-API-01：处理类写操作仅限当前共享 Owner，非 Owner 调用返回 403 且不串扰全局 settings.owner
    const forbiddenDecision = await api.invoke({
        method: 'POST',
        path: '/finding/decision',
        body: {
            id: query.id,
            expectedRevision: meta.recordRevision,
            expectedOwner: meta.owner,
            expectedUpdatedAt: meta.updatedAt,
            action: 'accept_as_is',
            reason: '非 Owner 越权处置',
        },
        actor: other,
    });
    assert.equal(forbiddenDecision.status, 403);
    // G8 / AC-API-01：非 Owner 可发表意见评论并记录真实评论人 author='other'
    const otherComment = await api.invoke({
        method: 'POST',
        path: '/comments',
        body: payload,
        actor: other,
    });
    assert.equal(otherComment.status, 200);
    assert.equal(otherComment.body.comment.author, 'other');
    assert.equal(api.currentSettings().owner, 'local-owner');
    const stale = await api.invoke({ method: 'POST', path: '/comments', body: payload, actor });
    assert.equal(stale.status, 409);
    const updatedMeta = otherComment.body.candidate.meta;
    const ownerComment = await api.invoke({
        method: 'POST',
        path: '/comments',
        body: {
            id: query.id,
            expectedRevision: updatedMeta.recordRevision,
            expectedOwner: updatedMeta.owner,
            expectedUpdatedAt: updatedMeta.updatedAt,
            content: 'Owner 补充意见',
            revision: 1,
        },
        actor,
    });
    assert.equal(ownerComment.status, 200);
    assert.equal(ownerComment.body.comment.author, 'tester');
    assert.equal(api.currentSettings().owner, 'local-owner');
});
