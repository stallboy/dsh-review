import test, { describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { API_PREFIX, ReviewApi } from '../packages/dsh-plugin/dist/host/api.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/settings.js';
import {
    buildCommitDetails,
    buildCommitSubject,
    composeCommitMessage,
    normalizeCommitDetail,
} from '../packages/dsh-plugin/dist/host/commit-message.js';
import { buildModeBPrompt } from '../packages/dsh-plugin/dist/host/runner.js';
import { createVcs } from '../packages/dsh-plugin/dist/host/vcs.js';
import { createGitFixture, runCommand, testConcurrency } from './helpers.mjs';
import {
    commitCandidate,
    commentFixture,
    guardFixture,
    patchFixture,
    sha256Hex,
} from './fixtures/contract.mjs';

function canRun(command) {
    const result = spawnSync(command, ['--version'], { encoding: 'utf8' });
    return !result.error && result.status === 0;
}

const hasSvn = canRun('svn') && canRun('svnadmin');

const servers = [];
after(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

async function startApi(root, settingsPatch = {}, depsPatch = {}) {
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
    const api = new ReviewApi({
        settings,
        saveSettings: async (next) => next,
        statePath,
        ...depsPatch,
    });
    await api.init();
    const server = createServer((req, res) => {
        void api.handle(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return { api, base: `http://127.0.0.1:${String(server.address().port)}${API_PREFIX}` };
}

function post(base, route, body) {
    return fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
}

async function waitJob(base, jobId, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    let job;
    while (Date.now() < deadline) {
        job = await (await fetch(`${base}/jobs/${encodeURIComponent(jobId)}`)).json();
        if (job.status !== 'running') return job;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`job 等待超时（${String(timeoutMs)}ms）：${JSON.stringify(job)}`);
}

async function approveAndWait(base, payload) {
    const response = await post(base, '/approve', { optionId: 'opt-a', patchId: 1, ...payload });
    const body = await response.json();
    if (response.status !== 202) return { httpStatus: response.status, body };
    return { httpStatus: 202, job: await waitJob(base, body.jobId) };
}

const PATCH_SHA = sha256Hex(patchFixture());

async function candidateFixture(root, slug, { review = {}, comments = [] } = {}) {
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    return commitCandidate(root, slug, {
        review: {
            baseRevision: base,
            bodyLines: ['# 需人工判断项', '', '- 无'],
            ...(comments.length > 0 ? { comments: commentFixture(comments) } : {}),
            ...review,
        },
    });
}

const fixReq = (id) => ({ ...guardFixture(id), optionId: 'opt-a', patchId: 1 });

describe('contract-accept-fix-session', { concurrency: testConcurrency(4) }, () => {
    test('§5.4：buildModeBPrompt 显式绑定方案与补丁且包含不可变账本与严禁运行修复门禁约束', () => {
        const candidate = {
            id: '2026-11/demo',
            month: '2026-11',
            slug: 'demo',
            dirPath: '/repo/.ai-review/2026-11/demo',
            reviewPath: '/repo/.ai-review/2026-11/demo/review.md',
            body: '',
            sections: {
                problem: '',
                rootCause: '',
                solution: '',
                humanJudgment: '',
                evidence: '',
                history: '',
            },
            humanJudgment: [],
            humanJudgmentDeclared: false,
            meta: {
                schemaVersion: 1,
                findingId: 'demo',
                title: 'net: demo',
                module: 'net',
                auditType: 'bugfix',
                issueKind: 'repair',
                dependsOn: null,
                priority: 'P1',
                baseRevision: 'abc',
                createdAt: '2026-11-01T10:00:00Z',
                updatedAt: '2026-11-01T10:00:00Z',
                owner: 'tester',
                tags: [],
                ticket: null,
                status: 'open',
                pause: null,
                verification: null,
                resolution: null,
                targetFiles: ['src/math.js'],
                recordRevision: 2,
                patches: [
                    {
                        id: 1,
                        patch: '001.patch',
                        optionId: 'opt-a',
                        baseRevision: 'abc',
                        author: 'ai',
                        sha256: PATCH_SHA,
                    },
                ],
                options: [
                    {
                        id: 'opt-a',
                        title: '方案 A',
                        tradeoff: '改动小',
                        confidence: 0.9,
                        currentPatch: 1,
                        gateChecks: ['node --version'],
                    },
                ],
                observations: [],
                decisions: [],
                repairAttempts: [],
                comments: [
                    {
                        id: 'c1',
                        revision: 1,
                        file: '',
                        line: 0,
                        author: 'tester',
                        content: '补充边界校验',
                        status: 'unresolved',
                        createdAt: '2026-11-01T10:05:00Z',
                    },
                ],
                humanDecisions: [],
                approval: null,
                approvalHistory: [],
                rejection: null,
                commitMessage: 'net: demo',
            },
        };
        const prompt = buildModeBPrompt({
            candidate,
            option: candidate.meta.options[0],
            patchEntry: candidate.meta.patches[0],
            patchText: patchFixture(),
            targetBase: 'abc',
            vcsType: 'git',
            intent: 'revise',
            mode: 'session',
        });
        assert.match(prompt, /opt-a/);
        assert.match(prompt, /002\.patch/);
        assert.match(prompt, /补充边界校验/);
        assert.match(prompt, /严禁|禁止/);
    });

    test('§4.5：提交信息规范单行由 Host 生成；人工补丁追加 @ patch 标记（严禁使用 record_revision）', () => {
        const base = {
            id: '2026-11/demo',
            month: '2026-11',
            slug: 'demo',
            dirPath: '/repo/.ai-review/2026-11/demo',
            reviewPath: '/repo/.ai-review/2026-11/demo/review.md',
            body: '',
            sections: {
                problem: '',
                rootCause: '',
                solution: '',
                humanJudgment: '',
                evidence: '',
                history: '',
            },
            humanJudgment: [],
            humanJudgmentDeclared: false,
        };
        const meta = (patches) => ({
            schemaVersion: 1,
            findingId: 'demo',
            title: 'net: 修复连接关闭竞态',
            module: 'net',
            auditType: 'bugfix',
            issueKind: 'repair',
            dependsOn: null,
            priority: 'P1',
            baseRevision: 'a1',
            createdAt: '2026-11-01T10:00:00Z',
            updatedAt: '2026-11-01T10:00:00Z',
            owner: 'tester',
            tags: [],
            ticket: null,
            status: 'open',
            pause: null,
            verification: null,
            resolution: null,
            targetFiles: ['src/math.js'],
            recordRevision: 9,
            patches,
            options: [
                {
                    id: 'opt-a',
                    title: 'A',
                    tradeoff: 't',
                    confidence: 0.9,
                    currentPatch: patches.at(-1).id,
                    gateChecks: ['node --version'],
                },
            ],
            observations: [],
            decisions: [],
            repairAttempts: [],
            comments: [],
            humanDecisions: [],
            approval: null,
            approvalHistory: [],
            rejection: null,
            commitMessage: 'net: 修复连接关闭竞态',
        });
        const aiOnly = {
            ...base,
            meta: meta([
                {
                    id: 1,
                    baseRevision: 'a1',
                    patch: '001.patch',
                    optionId: 'opt-a',
                    author: 'ai',
                    sha256: PATCH_SHA,
                },
            ]),
        };
        assert.equal(
            buildCommitSubject(aiOnly, 'opt-a'),
            'review(2026-11/demo): net: 修复连接关闭竞态',
        );
        const mixed = {
            ...base,
            meta: meta([
                {
                    id: 1,
                    baseRevision: 'a1',
                    patch: '001.patch',
                    optionId: 'opt-a',
                    author: 'ai',
                    sha256: PATCH_SHA,
                },
                {
                    id: 2,
                    baseRevision: 'a1',
                    patch: '002.patch',
                    optionId: 'opt-a',
                    author: 'human',
                    sha256: PATCH_SHA,
                },
            ]),
        };
        assert.equal(
            buildCommitSubject(mixed, 'opt-a'),
            'review(2026-11/demo): net: 修复连接关闭竞态 @ patch 2',
        );
        const dirtyTitle = {
            ...base,
            meta: { ...aiOnly.meta, title: 'net:   修复\n连接关闭竞态' },
        };
        assert.equal(
            composeCommitMessage(dirtyTitle, 'simple', '', 'opt-a'),
            'review(2026-11/demo): net: 修复 连接关闭竞态',
        );
    });

    test('§4.5：简略信息只提交单行；详细信息在单行后空行分隔追加正文', () => {
        const candidate = {
            id: '2026-11/mode',
            month: '2026-11',
            slug: 'mode',
            dirPath: 'd',
            reviewPath: 'r',
            body: '',
            sections: {
                problem: '',
                rootCause: '',
                solution: '',
                humanJudgment: '',
                evidence: '',
                history: '',
            },
            humanJudgment: [],
            humanJudgmentDeclared: false,
            meta: {
                schemaVersion: 1,
                findingId: 'mode',
                title: 'net: 模式',
                module: 'net',
                auditType: 'bugfix',
                issueKind: 'repair',
                dependsOn: null,
                priority: 'P1',
                baseRevision: 'a1',
                createdAt: '2026-11-01T10:00:00Z',
                updatedAt: '2026-11-01T10:00:00Z',
                owner: 'tester',
                tags: [],
                ticket: null,
                status: 'open',
                pause: null,
                verification: null,
                resolution: null,
                targetFiles: ['src/math.js'],
                recordRevision: 1,
                patches: [
                    {
                        id: 1,
                        baseRevision: 'a1',
                        patch: '001.patch',
                        optionId: 'opt-a',
                        author: 'ai',
                        sha256: PATCH_SHA,
                    },
                ],
                options: [
                    {
                        id: 'opt-a',
                        title: 'A',
                        tradeoff: 't',
                        confidence: 0.9,
                        currentPatch: 1,
                        gateChecks: [],
                    },
                ],
                observations: [],
                decisions: [],
                repairAttempts: [],
                comments: [],
                humanDecisions: [],
                approval: null,
                approvalHistory: [],
                rejection: null,
                commitMessage: 'net: 模式',
            },
        };
        assert.equal(
            composeCommitMessage(candidate, 'simple', '被忽略的正文', 'opt-a'),
            'review(2026-11/mode): net: 模式',
        );
        const detailed = composeCommitMessage(
            candidate,
            'detailed',
            '作者统计：A <a@x>：3 次提交',
            'opt-a',
        );
        const lines = detailed.split('\n');
        assert.equal(lines[0], 'review(2026-11/mode): net: 模式');
        assert.equal(lines[1], '');
        assert.equal(lines[2], '作者统计：A <a@x>：3 次提交');
        assert.equal(
            composeCommitMessage(candidate, 'detailed', '   ', 'opt-a'),
            'review(2026-11/mode): net: 模式',
        );
        const clamped = composeCommitMessage(candidate, 'detailed', 'x'.repeat(9000), 'opt-a');
        assert.ok(clamped.length < 6200);
        assert.match(clamped, /正文已截断/);
        assert.equal(normalizeCommitDetail('simple'), 'simple');
        assert.equal(normalizeCommitDetail('detailed'), 'detailed');
        assert.equal(normalizeCommitDetail('LONG'), undefined);
    });

    test('§4.5：详细正文区分历史作者统计与本次待提交，并如实标注统计不可用', async () => {
        const root = await createGitFixture();
        await writeFile(
            path.join(root, 'src', 'math.js'),
            'export const add = (a, b) => a - b;\n// 用户改动\n',
            'utf8',
        );
        const candidate = await candidateFixture(root, '20261112-detail-body', {
            comments: [{ id: 'c1', status: 'resolved' }],
        });
        const { api } = await startApi(root);
        const runtime = await api.runtimeFor(new URL('http://local/'));
        const detail = await runtime.store.get(candidate.id, null);
        const stats = await runtime.vcs.authorStats(['src/math.js']);
        const body = await buildCommitDetails(detail.candidate, {
            repoRoot: root,
            optionId: 'opt-a',
            patchId: 1,
            authorStats: stats,
            patchText: detail.patchText,
            vcsType: 'git',
        });
        assert.match(body, /作者统计（本问题触及文件）：/);
        assert.match(body, /audit-test <audit-test@example\.com>：1 次提交/);
        assert.match(body, /本次提交：1 个业务原子提交，涉及 1 个业务文件/);
        assert.match(body, /改动摘要：1 个文件，\+1 \/ -1 行/);
        assert.match(body, /门禁（本次批准实际执行 1 条）：/);
        assert.match(body, /审核评论：共 1 条，已处理 1 条/);

        const unavailable = await buildCommitDetails(detail.candidate, {
            repoRoot: root,
            authorStats: {
                buckets: [],
                historyCommits: 0,
                pendingFiles: 0,
                diagnostic: '浅克隆',
                scope: 'repo',
            },
            patchText: detail.patchText,
            vcsType: 'git',
        });
        assert.match(unavailable, /作者统计：不可用（浅克隆）/);
    });

    test('§4.5：authorStats 只统计触及路径的历史提交，脏文件计入本次待提交', async () => {
        const root = await createGitFixture();
        const { api } = await startApi(root);
        const runtime = await api.runtimeFor(new URL('http://local/'));
        await writeFile(
            path.join(root, 'src', 'math.js'),
            'export const add = (a, b) => a + b;\n',
            'utf8',
        );
        const scoped = await runtime.vcs.authorStats(['src/math.js']);
        assert.equal(scoped.scope, 'tracked');
        assert.equal(scoped.pendingFiles, 1);
        assert.equal(scoped.historyCommits, 1);
        assert.equal(scoped.buckets[0].name, 'audit-test');
        const repo = await runtime.vcs.authorStats([]);
        assert.equal(repo.scope, 'repo');
        assert.ok(repo.historyCommits >= 1);
    });

    test('§4.5：/approve commitDetail=simple 只提交规范单行（即使候选 commit_message 是多行）', async () => {
        const root = await createGitFixture();
        await candidateFixture(root, '20261112-simple', {
            review: { commitMessage: 'net: 20261112-simple\n\nAI 写的旧正文' },
        });
        const { base } = await startApi(root);
        const outcome = await approveAndWait(base, {
            ...guardFixture('2026-11/20261112-simple'),
            commitDetail: 'simple',
        });
        assert.equal(outcome.job.result.status, 'COMMITTED', JSON.stringify(outcome.job.result));
        const message = runCommand('git', ['log', '-1', '--format=%B'], root).stdout.trim();
        assert.equal(message, 'review(2026-11/20261112-simple): net: 20261112-simple');
    });

    test('§4.5：/approve commitDetail=detailed 提交「单行 + 空行 + 事实正文」', async () => {
        const root = await createGitFixture();
        await candidateFixture(root, '20261112-detailed', {
            comments: [{ id: 'c1', content: '请补充说明' }],
        });
        const { base } = await startApi(root);
        const blocked = await approveAndWait(base, {
            ...guardFixture('2026-11/20261112-detailed'),
            commitDetail: 'detailed',
        });
        assert.equal(blocked.httpStatus, 409);
        assert.equal(blocked.body.error.details?.reason, 'UNRESOLVED_COMMENTS');
        const outcome = await approveAndWait(base, {
            ...guardFixture('2026-11/20261112-detailed'),
            commitDetail: 'detailed',
            acknowledgeUnresolvedComments: true,
        });
        assert.equal(outcome.job.result.status, 'COMMITTED', JSON.stringify(outcome.job.result));
        const message = runCommand('git', ['log', '-1', '--format=%B'], root)
            .stdout.replace(/\r\n/g, '\n')
            .trimEnd();
        const lines = message.split('\n');
        assert.equal(lines[0], 'review(2026-11/20261112-detailed): net: 20261112-detailed');
        assert.equal(lines[1], '');
        assert.match(message, /改动摘要：1 个文件，\+1 \/ -1 行/);
        assert.match(message, /门禁（本次批准实际执行 1 条）：/);
        assert.match(message, /审核评论：共 1 条，已处理 0 条/);
    });

    test('§6.3：/approve commitDetail 非法取值必须 422，不得静默降级', async () => {
        const root = await createGitFixture();
        await candidateFixture(root, '20261112-bad-detail');
        const { base } = await startApi(root);
        for (const value of ['LONG', '', 1, null, true]) {
            const response = await post(base, '/approve', {
                ...guardFixture('2026-11/20261112-bad-detail'),
                optionId: 'opt-a',
                patchId: 1,
                commitDetail: value,
            });
            assert.equal(response.status, 422, `commitDetail=${JSON.stringify(value)} 必须 422`);
        }
    });

    test('§4.5：未提供 commitDetail 时保持旧语义（业务提交使用候选 commit_message 全文）', async () => {
        const root = await createGitFixture();
        await candidateFixture(root, '20261112-legacy', {
            review: { commitMessage: 'net: 20261112-legacy\n\n候选自带的正文' },
        });
        const { base } = await startApi(root);
        const outcome = await approveAndWait(base, guardFixture('2026-11/20261112-legacy'));
        assert.equal(outcome.job.result.status, 'COMMITTED', JSON.stringify(outcome.job.result));
        assert.match(
            runCommand('git', ['log', '-1', '--format=%B'], root).stdout,
            /候选自带的正文/,
        );
    });

    test('§5.5（回归）：commitDetail 不放宽首行校验——commitMessage 首行 ≠ title 时仍必须中止', async () => {
        const root = await createGitFixture();
        await candidateFixture(root, '20261112-bypass');
        const { base } = await startApi(root);
        for (const commitDetail of ['simple', 'detailed']) {
            const outcome = await approveAndWait(base, {
                ...guardFixture('2026-11/20261112-bypass'),
                commitMessage: '完全不同的标题\n\n正文',
                commitDetail,
            });
            assert.equal(outcome.job.result.status, 'ABORTED', JSON.stringify(outcome.job.result));
            assert.equal(outcome.job.result.reason, 'COMMIT_MESSAGE_MISMATCH');
        }
    });

    test('§5.5（回归）：详细正文由锁内同一快照生成，描述的就是被提交的补丁', async () => {
        const root = await createGitFixture();
        const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const twoFilePatch = [
            'diff --git a/src/math.js b/src/math.js',
            '--- a/src/math.js',
            '+++ b/src/math.js',
            '@@ -1 +1 @@',
            '-export const add = (a, b) => a - b;',
            '+export const add = (a, b) => a + b;',
            'diff --git a/src/extra.txt b/src/extra.txt',
            'new file mode 100644',
            '--- /dev/null',
            '+++ b/src/extra.txt',
            '@@ -0,0 +1 @@',
            '+hello',
            '',
        ].join('\n');
        await commitCandidate(root, '20261112-sync-body', {
            patchText: twoFilePatch,
            review: {
                baseRevision: baseRev,
                targetFiles: '[src/math.js, src/extra.txt]',
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const { base } = await startApi(root, { syncBeforeApprove: false });
        const outcome = await approveAndWait(base, {
            ...guardFixture('2026-11/20261112-sync-body'),
            commitDetail: 'detailed',
        });
        assert.equal(outcome.job.result.status, 'COMMITTED', JSON.stringify(outcome.job.result));
        const message = runCommand('git', ['log', '-1', '--format=%B'], root).stdout.replace(
            /\r\n/g,
            '\n',
        );
        assert.match(message, /改动摘要：2 个文件/);
        assert.match(message, /src\/extra\.txt/);
    });

    test('§4.5：SVN authorStats 用 svn log --xml 聚合作者，且正文不渲染空邮箱', {
        skip: !hasSvn,
    }, async () => {
        const base = await mkdtemp(path.join(os.tmpdir(), 'dcr-svn-stats-'));
        const repo = path.join(base, 'repo');
        const wc = path.join(base, 'wc');
        runCommand('svnadmin', ['create', repo], base);
        runCommand(
            'svn',
            ['--non-interactive', 'checkout', `file:///${repo.replaceAll('\\', '/')}`, wc],
            base,
        );
        await writeFile(path.join(wc, 'a.txt'), 'one\n', 'utf8');
        runCommand('svn', ['--non-interactive', 'add', 'a.txt'], wc);
        runCommand('svn', ['--non-interactive', 'commit', '-m', 'c1'], wc);
        await writeFile(path.join(wc, 'a.txt'), 'two\n', 'utf8');
        runCommand('svn', ['--non-interactive', 'commit', '-m', 'c2'], wc);
        await writeFile(path.join(wc, 'a.txt'), 'three\n', 'utf8');

        const vcs = createVcs('svn', wc);
        const stats = await vcs.authorStats(['a.txt']);
        assert.equal(stats.scope, 'tracked');
        assert.equal(stats.historyCommits, 2, JSON.stringify(stats));
        assert.equal(stats.pendingFiles, 1);
        assert.ok(stats.buckets.every((bucket) => bucket.email === ''));
        const text = await buildCommitDetails(
            {
                id: '2026-11/svn',
                month: '2026-11',
                slug: 'svn',
                dirPath: wc,
                reviewPath: path.join(wc, 'review.md'),
                body: '',
                sections: {
                    problem: '',
                    rootCause: '',
                    solution: '',
                    humanJudgment: '',
                    evidence: '',
                    history: '',
                },
                humanJudgment: [],
                humanJudgmentDeclared: false,
                meta: {
                    schemaVersion: 1,
                    findingId: 'svn',
                    title: 'net: svn',
                    module: 'net',
                    auditType: 'bugfix',
                    issueKind: 'repair',
                    dependsOn: null,
                    priority: 'P1',
                    baseRevision: '1',
                    createdAt: '2026-11-01T10:00:00Z',
                    updatedAt: '2026-11-01T10:00:00Z',
                    owner: 'tester',
                    tags: [],
                    ticket: null,
                    status: 'open',
                    pause: null,
                    verification: null,
                    resolution: null,
                    targetFiles: ['a.txt'],
                    recordRevision: 1,
                    patches: [
                        {
                            id: 1,
                            baseRevision: '1',
                            patch: '001.patch',
                            optionId: 'opt-a',
                            author: 'ai',
                            sha256: PATCH_SHA,
                        },
                    ],
                    options: [
                        {
                            id: 'opt-a',
                            title: 'A',
                            tradeoff: 't',
                            confidence: 0.9,
                            currentPatch: 1,
                            gateChecks: [],
                        },
                    ],
                    observations: [],
                    decisions: [],
                    repairAttempts: [],
                    comments: [],
                    humanDecisions: [],
                    approval: null,
                    approvalHistory: [],
                    rejection: null,
                    commitMessage: 'net: svn',
                },
            },
            { repoRoot: wc, authorStats: stats, vcsType: 'svn' },
        );
        assert.doesNotMatch(text, /<>/);
        assert.match(text, /次revision/);
        assert.match(text, /本次提交：1 个业务 revision/);
    });
});
