import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { API_PREFIX, ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { createGitFixture, fakeAuditAgentPath, runCommand } from './helpers.mjs';
import { patchFixture, sha256Hex, writeCandidate } from './fixtures/contract.mjs';

const servers = [];
after(async () => {
    await Promise.all(servers.map((server) => server.close()));
});

async function seedReviewers(root) {
    await mkdir(path.join(root, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(root, '.ai-review', 'reviewers.yml'),
        'default_owner: tester\nrules: []\n',
        'utf8',
    );
    runCommand('git', ['add', '.ai-review/reviewers.yml'], root);
    runCommand('git', ['commit', '-q', '-m', 'init reviewers'], root);
}

async function startApi(root, extraDeps = {}, settingsPatch = {}) {
    let settings = {
        ...DEFAULT_SETTINGS,
        repoRoot: root,
        owner: 'tester',
        vcsType: 'git',
        runner: 'external',
        externalCommand: `"${process.execPath}" "${fakeAuditAgentPath()}"`,
        syncBeforeApprove: false,
        ...settingsPatch,
    };
    const api = new ReviewApi({
        settings,
        saveSettings: async (next) => {
            settings = next;
            return next;
        },
        statePath: path.join(root, '.tmp', 'runtime-state.json'),
        ...extraDeps,
    });
    await api.init();
    const server = createServer((req, res) => {
        void api.handle(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const base = `http://127.0.0.1:${String(address.port)}${API_PREFIX}`;
    return {
        base,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

async function getJson(url, init) {
    const response = await fetch(url, init);
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}: ${text}`);
    return body;
}

async function waitForJob(base, jobId) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        const job = await getJson(`${base}/jobs/${encodeURIComponent(jobId)}`);
        if (job.status !== 'running') return job;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('audit job timed out');
}

test('API runs a full audit job and rejects abolished /audit/prompt endpoint', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const server = await startApi(root);
    servers.push(server);

    const promptRes = await fetch(`${server.base}/audit/prompt?targetPath=src&mode=session`);
    assert.equal(promptRes.status, 404);

    const started = await getJson(`${server.base}/audit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetPath: '', note: '关注正确性' }),
    });
    assert.equal(started.job.type, 'audit');
    const job = await waitForJob(server.base, started.jobId);
    assert.equal(job.status, 'succeeded', job.error ?? '');
    assert.equal(job.result.status, 'COMMITTED', JSON.stringify(job.result));
    assert.equal(job.result.created.length, 1);
    assert.equal(job.result.created[0].id, '2026-10/20261031-math-fix');
    assert.ok(job.result.report.path.startsWith('.ai-review/audits/'));

    const queue = await getJson(`${server.base}/queue`);
    assert.equal(queue.configured, true);
    assert.equal(queue.items.length, 1);
    assert.equal(queue.items[0].title, 'math: 修复加法实现');
    assert.equal(queue.items[0].owner, 'tester');

    const candidate = await getJson(
        `${server.base}/candidate?id=${encodeURIComponent('2026-10/20261031-math-fix')}`,
    );
    assert.equal(candidate.canAct, true);
    assert.deepEqual(candidate.validation, []);
    assert.match(candidate.patchText, /src\/math\.js/);
});

test('API creates a DSH audit session with the session prompt', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const calls = [];
    const server = await startApi(root, {
        createAuditSession: async (input) => {
            calls.push(input);
            return { sessionId: 'session-test' };
        },
    });
    servers.push(server);

    const response = await getJson(`${server.base}/audit/session?sessionId=session-owner`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetPath: 'src', note: '重点看边界条件' }),
    });

    assert.equal(response.sessionId, 'session-test');
    assert.ok(response.jobId, '应返回跟踪 jobId');
    assert.match(response.auditId, /^\d{8}-\d{6}-[a-z0-9][a-z0-9._-]*$/);
    assert.match(
        response.reportPath,
        new RegExp(`.ai-review/audits/${response.auditId}/audit.md$`),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cwd, root);
    assert.equal(calls[0].ownerSessionId, 'session-owner');
    assert.match(calls[0].title, /仓库审查/);
    assert.match(calls[0].title, /src/);
    assert.match(calls[0].prompt, /重点看边界条件/);
});

test('API rejects an audit request with a target outside the repository', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const server = await startApi(root);
    servers.push(server);

    const response = await fetch(`${server.base}/audit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetPath: '../outside' }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.match(body.error.message, /越界|仓库/);
});

async function writeQueueCandidate(root, slug, status, baseRevision) {
    const p = patchFixture();
    const sha = sha256Hex(p);
    await writeCandidate(root, slug, {
        month: '2026-10',
        patchText: p,
        review: {
            findingId: slug,
            title: `${slug}: 队列过滤夹具`,
            module: slug,
            baseRevision: JSON.stringify(baseRevision),
            createdAt: '2026-10-31T20:00:00+08:00',
            updatedAt: '2026-10-31T20:00:00+08:00',
            tags: '[queue]',
            status,
            commitMessage: `${slug}: 队列过滤夹具`,
            ...(status === 'closed'
                ? {
                      resolution: 'approved',
                      recordRevision: 2,
                      repairAttempts: `[{id: 1, option_id: opt-a, patch_id: 1, base_revision: ${JSON.stringify(baseRevision)}, actor: tester, at: "2026-10-31T21:00:00+08:00", apply_mode: program_strict, result: applied, restored: false, evidence: "ok"}]`,
                      approval: `{option_id: opt-a, patch_id: 1, record_revision: 1, repair_attempt_id: 1, base_revision: ${JSON.stringify(baseRevision)}, patch_sha256: "${sha}", approved_by: tester, approved_at: "2026-10-31T21:00:00+08:00", gate_checks: ["node --version"], gate_results: [{command: "node --version", exit_code: 0, duration_ms: 1}], confirmed_decisions: [], waived_decisions: []}`,
                  }
                : {}),
        },
    });
}

test('API queue filters items but keeps owner-wide status counts', async () => {
    const root = await createGitFixture();
    const baseRevision = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    await writeQueueCandidate(root, 'pending-one', 'open', baseRevision);
    await writeQueueCandidate(root, 'approved-one', 'closed', baseRevision);
    runCommand('git', ['add', '.ai-review'], root);
    runCommand('git', ['commit', '-q', '-m', 'fixture'], root);
    const server = await startApi(root);
    servers.push(server);

    const filtered = await getJson(`${server.base}/queue?statuses=open`);
    assert.deepEqual(
        filtered.items.map((item) => item.id),
        ['2026-10/pending-one'],
    );
    assert.equal(filtered.counts.open, 1);
    assert.equal(filtered.counts.closed, 1);

    const all = await getJson(`${server.base}/queue`);
    assert.equal(all.items.length, 2);
    assert.deepEqual(all.errors, []);
});

test('API rejects autoFix on comments and runs ai-fix explicitly after comment', async () => {
    const root = await createGitFixture();
    const baseRevision = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    await writeQueueCandidate(root, 'pending-one', 'open', baseRevision);
    runCommand('git', ['add', '.ai-review'], root);
    runCommand('git', ['commit', '-q', '-m', 'fixture candidate'], root);
    const server = await startApi(root, {}, { runner: 'manual' });
    servers.push(server);

    const rejectedSingle = await fetch(`${server.base}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            id: '2026-10/pending-one',
            expectedRevision: 1,
            expectedOwner: 'tester',
            expectedUpdatedAt: '2026-10-31T20:00:00+08:00',
            content: '请补充边界测试',
            optionId: 'opt-a',
            patchId: 1,
            autoFix: true,
        }),
    });
    assert.equal(rejectedSingle.status, 422);

    const rejectedBatch = await fetch(`${server.base}/comments/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            id: '2026-10/pending-one',
            expectedRevision: 1,
            expectedOwner: 'tester',
            expectedUpdatedAt: '2026-10-31T20:00:00+08:00',
            optionId: 'opt-a',
            patchId: 1,
            autoFix: true,
            comments: [{ content: '请补充边界测试' }],
        }),
    });
    assert.equal(rejectedBatch.status, 422);

    const commented = await getJson(`${server.base}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            id: '2026-10/pending-one',
            expectedRevision: 1,
            expectedOwner: 'tester',
            expectedUpdatedAt: '2026-10-31T20:00:00+08:00',
            content: '请补充边界测试',
        }),
    });
    assert.equal(commented.job, undefined);
    assert.equal(commented.autoFixError, undefined);
    assert.equal(commented.candidate.meta.recordRevision, 2);

    const aiFix = await getJson(`${server.base}/ai-fix`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            id: '2026-10/pending-one',
            expectedRevision: commented.candidate.meta.recordRevision,
            expectedOwner: 'tester',
            expectedUpdatedAt: commented.candidate.meta.updatedAt,
            optionId: 'opt-a',
            patchId: 1,
        }),
    });
    assert.equal(aiFix.job.type, 'ai_fix');

    const job = await waitForJob(server.base, aiFix.job.id);
    assert.equal(job.status, 'succeeded', job.error ?? '');
    assert.equal(job.result.status, 'MANUAL_REQUIRED', JSON.stringify(job.result));
    assert.match(job.result.prompt, /请补充边界测试/);

    const detail = await getJson(
        `${server.base}/candidate?id=${encodeURIComponent('2026-10/pending-one')}`,
    );
    assert.equal(detail.candidate.meta.status, 'open');
    assert.equal(detail.candidate.meta.comments.length, 1);
    assert.equal(detail.candidate.meta.recordRevision, 2);
});
