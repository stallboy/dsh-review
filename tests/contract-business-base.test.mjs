import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { API_PREFIX, ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { createVcs } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { createGitFixture, runCommand } from './helpers.mjs';
import { commitCandidate, guardFixture } from './fixtures/contract.mjs';

const servers = [];
after(async () => {
    await Promise.all(servers.map((server) => server.close()));
});

async function startApi(root, settingsPatch = {}) {
    const statePath = path.join(
        await mkdtemp(path.join(os.tmpdir(), 'dcr-state-')),
        'runtime-state.json',
    );
    const settings = {
        ...DEFAULT_SETTINGS,
        repoRoot: root,
        owner: 'tester',
        vcsType: 'git',
        runner: 'manual',
        syncBeforeApprove: false,
        ...settingsPatch,
    };
    const api = new ReviewApi({ settings, saveSettings: async (next) => next, statePath });
    await api.init();
    const server = createServer((req, res) => {
        void api.handle(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${String(server.address().port)}${API_PREFIX}`;
    servers.push(server);
    return { base };
}

const post = (base, route, body) =>
    fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });

async function waitJob(base, jobId, attempts = 120) {
    let job;
    for (let index = 0; index < attempts; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        job = await (await fetch(`${base}/jobs/${encodeURIComponent(jobId)}`)).json();
        if (job.status !== 'running') return job;
    }
    return job;
}

function commitReviewMetaOnly(root, message) {
    runCommand('git', ['add', '-A', '.ai-review'], root);
    runCommand('git', ['commit', '-q', '--allow-empty', '-m', message], root);
}

test('§5.7：VcsAdapter.businessChangesBetween 排除 .ai-review/，只报告业务路径（Git）', async () => {
    const root = await createGitFixture();
    const from = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    await commitCandidate(root, '20261111-meta-only');
    const metaOnlyHead = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    await writeFile(
        path.join(root, 'src', 'math.js'),
        'export const add = (a, b) => a + b;\n',
        'utf8',
    );
    runCommand('git', ['add', 'src'], root);
    runCommand('git', ['commit', '-q', '-m', 'business change'], root);
    const businessHead = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

    const vcs = createVcs('git', root);
    assert.deepEqual(
        await vcs.businessChangesBetween(from, metaOnlyHead),
        [],
        '只有 .ai-review 变更时必须返回空',
    );
    assert.deepEqual(await vcs.businessChangesBetween(from, businessHead), ['src/math.js']);
    assert.deepEqual(await vcs.businessChangesBetween(from, from), []);
    assert.equal(await vcs.businessChangesBetween('not-a-rev', businessHead), null);
});

test('§5.7：评论推进 HEAD 后 /candidate 的 isBaseBehind 仍为 false（业务基线未变）', async () => {
    const root = await createGitFixture();
    const realBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, '20261111-comment-head', {
        review: { baseRevision: realBase },
    });
    const { base } = await startApi(root);

    const before = await (
        await fetch(`${base}/candidate?id=${encodeURIComponent(candidate.id)}`)
    ).json();
    const res = await post(base, '/comments', {
        ...guardFixture(candidate.id),
        content: '推进 HEAD 的评论',
    });
    assert.equal(
        res.status,
        200,
        JSON.stringify(
            await res
                .clone()
                .json()
                .catch(() => ({})),
        ),
    );
    const headBefore = before.currentBase;
    const headAfter = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    assert.notEqual(headAfter, headBefore, '前置条件：评论必须推进 HEAD');

    const after = await (
        await fetch(`${base}/candidate?id=${encodeURIComponent(candidate.id)}`)
    ).json();
    assert.equal(after.currentBase, headAfter);
    assert.equal(after.isBaseBehind, false, '业务代码未变时不得显示基线落后');
});

test('§5.7：/rebase 在业务基线未变（仅 .ai-review 提交）时返回 ABORTED / BASE_UNCHANGED', async () => {
    const root = await createGitFixture();
    const realBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, '20261111-rebase-base-unchanged', {
        review: { baseRevision: realBase },
    });
    commitReviewMetaOnly(root, 'review meta only');
    const head = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    assert.notEqual(head, realBase, '前置条件：HEAD 已前进但业务代码未变');

    const { base } = await startApi(root);
    const res = await post(base, '/rebase', {
        ...guardFixture(candidate.id),
        optionId: 'opt-a',
        patchId: 1,
    });
    assert.equal(res.status, 202);
    const job = await waitJob(base, (await res.json()).jobId);
    assert.equal(job.result?.status, 'ABORTED', JSON.stringify(job.result));
    assert.equal(job.result.reason, 'BASE_UNCHANGED', JSON.stringify(job.result));
    const files = runCommand(
        'git',
        ['ls-tree', '-r', '--name-only', 'HEAD', '--', `.ai-review/${candidate.id}`],
        root,
    ).stdout;
    assert.doesNotMatch(files, /002\.patch/);
});

test('§5.7：业务代码确有变化时 /rebase 正常进入 Mode B（不是 BASE_UNCHANGED）', async () => {
    const root = await createGitFixture();
    const realBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, '20261111-rebase-business-changed', {
        review: { baseRevision: realBase },
    });
    await writeFile(path.join(root, 'src', 'other.js'), 'export const x = 1;\n', 'utf8');
    runCommand('git', ['add', 'src'], root);
    runCommand('git', ['commit', '-q', '-m', 'business moves'], root);

    const { base } = await startApi(root);
    const res = await post(base, '/rebase', {
        ...guardFixture(candidate.id),
        optionId: 'opt-a',
        patchId: 1,
    });
    assert.equal(res.status, 202);
    const job = await waitJob(base, (await res.json()).jobId);
    assert.equal(job.result?.status, 'MANUAL_REQUIRED', JSON.stringify(job.result));
    assert.match(String(job.result.prompt), /opt-a/);
});

test('§5.5/§5.6：ai_fix 的 ABORTED reason 与审批原因表相互独立（类型边界）', async () => {
    const types = await readFile(
        new URL('../packages/dsh-plugin/src/host/domain/types.ts', import.meta.url),
        'utf8',
    );
    const approvalBlock = /export type ApprovalAbortReason =([\s\S]*?);/.exec(types)?.[1] ?? '';
    assert.ok(approvalBlock.length > 0, '必须能定位 ApprovalAbortReason');
    assert.doesNotMatch(approvalBlock, /REBASE_CONFLICT/, '审批原因表不得包含 REBASE_CONFLICT');
    assert.doesNotMatch(approvalBlock, /BASE_UNCHANGED/, '审批原因表不得包含 BASE_UNCHANGED');
    const aiFixBlock = /export type AiFixAbortReason =([\s\S]*?);/.exec(types)?.[1] ?? '';
    assert.match(aiFixBlock, /REBASE_CONFLICT/);
    assert.match(aiFixBlock, /BASE_UNCHANGED/);
    assert.match(aiFixBlock, /DIRTY_WORKSPACE/);
});
