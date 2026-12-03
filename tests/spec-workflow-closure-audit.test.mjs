import test, { describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { API_PREFIX, ReviewApi } from '../packages/dsh-plugin/dist/host/api.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/settings.js';
import {
    parseReviewMarkdown,
    serializeReviewMarkdown,
} from '../packages/dsh-plugin/dist/host/frontmatter.js';
import { quickReviewInvariants } from '../packages/dsh-plugin/dist/host/invariants.js';
import { AuditLifecycle } from '../packages/dsh-plugin/dist/host/audit-lifecycle.js';
import { SvnAdapter, createVcs } from '../packages/dsh-plugin/dist/host/vcs.js';
import { previewAuditPrompt } from '../packages/dsh-plugin/dist/host/auditor.js';
import { finalizeIssueAudit } from '../packages/dsh-plugin/dist/host/issue-finalize.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/shared-facts.js';
import { assertAppendOnlyHistory } from '../packages/dsh-plugin/dist/host/history-guard.js';
import { ManagedJournal } from '../packages/dsh-plugin/dist/managed/managed-journal.js';
import { ManagedOperations } from '../packages/dsh-plugin/dist/managed/managed-operations.js';
import { createGitFixture, runCommand, testConcurrency } from './helpers.mjs';
import {
    commitCandidate,
    guardFixture,
    patchFixture,
    reviewFixture,
    sha256Hex,
} from './fixtures/contract.mjs';

const servers = [];
after(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

async function seedReviewers(root) {
    await mkdir(path.join(root, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(root, '.ai-review', 'reviewers.yml'),
        'default_owner: tester\nrules: []\n',
        'utf8',
    );
    runCommand('git', ['add', '.ai-review/reviewers.yml'], root);
    runCommand('git', ['commit', '-q', '-m', 'reviewer routing'], root);
}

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

async function waitJob(base, jobId, attempts = 400) {
    let job;
    for (let index = 0; index < attempts; index += 1) {
        job = await (await fetch(`${base}/jobs/${encodeURIComponent(jobId)}`)).json();
        if (job.status !== 'running') return job;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return job;
}

async function prepareTwoOptionIssue(root) {
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const p1 = patchFixture();
    const p2 = patchFixture({ to: 'export const add = (a, b) => Number(a) + Number(b);' });
    const dir = path.join(root, '.ai-review', '2026-11', 'parallel-options');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, '001.patch'), p1, 'utf8');
    await writeFile(path.join(dir, '002.patch'), p2, 'utf8');
    const meta = {
        schemaVersion: 1,
        findingId: 'parallel-options',
        title: 'math: 并行方案测试',
        module: 'math',
        auditType: 'bugfix',
        issueKind: 'repair',
        dependsOn: null,
        priority: 'P1',
        baseRevision: baseRev,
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
                patch: '001.patch',
                optionId: 'opt-a',
                baseRevision: baseRev,
                author: 'ai',
                sha256: sha256Hex(p1),
            },
            {
                id: 2,
                patch: '002.patch',
                optionId: 'opt-b',
                baseRevision: baseRev,
                author: 'ai',
                sha256: sha256Hex(p2),
            },
        ],
        options: [
            {
                id: 'opt-a',
                title: '方案 A',
                tradeoff: '直接修正',
                confidence: 0.9,
                currentPatch: 1,
                gateChecks: ['node --version'],
            },
            {
                id: 'opt-b',
                title: '方案 B',
                tradeoff: '数值转换',
                confidence: 0.85,
                currentPatch: 2,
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
        commitMessage: 'math: 并行方案测试',
    };
    await writeFile(
        path.join(dir, 'review.md'),
        serializeReviewMarkdown(meta, '# 问题与影响\n测试\n\n# 需人工判断项\n- 无\n'),
        'utf8',
    );
    runCommand('git', ['add', '-A', '.ai-review'], root);
    runCommand('git', ['commit', '-qm', 'publish two options'], root);
    return { id: '2026-11/parallel-options', meta };
}

describe('spec-workflow-closure-audit', { concurrency: testConcurrency(4) }, () => {
    test('§7.6：已确认空闲的会话复用跟踪 Job，自动收尾并发布纯索引档案', async () => {
        const root = await createGitFixture();
        await seedReviewers(root);
        let ready;
        let request;
        const { base } = await startApi(
            root,
            {},
            {
                createAuditSession: async (input) => {
                    request = input.requestId;
                    return { sessionId: 'audit-idle-session' };
                },
                withAuditSessionIdle: async (sessionId, requestId, signal, finalize) => {
                    assert.equal(sessionId, 'audit-idle-session');
                    assert.equal(requestId, request);
                    await new Promise((resolve) => {
                        ready = resolve;
                    });
                    await finalize(signal);
                    return true;
                },
            },
        );
        const response = await post(base, '/audit/session', { targetPath: '', note: '' });
        assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
        const started = await response.json();
        assert.equal(typeof ready, 'function');
        ready();
        const job = await waitJob(base, started.jobId, 240);
        assert.equal(job.status, 'succeeded', JSON.stringify(job));
        assert.equal(job.result?.status, 'COMMITTED', JSON.stringify(job.result));
        const audits = await (await fetch(`${base}/audits`)).json();
        assert.equal(audits.audits.length, 1);
        assert.equal(audits.audits[0].auditId, started.auditId);
    });

    test('AC-SCHEDULE-01：并发会话审查在同一 repo 锁内取得租约，只创建一个会话', async () => {
        const root = await createGitFixture();
        await seedReviewers(root);
        const calls = [];
        const { api, base } = await startApi(
            root,
            {},
            {
                createAuditSession: async (input) => {
                    calls.push(input);
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    return { sessionId: `manual-${calls.length}` };
                },
            },
        );
        const responses = await Promise.all([
            post(base, '/audit/session', { targetPath: '', note: '' }),
            post(base, '/audit/session', { targetPath: '', note: '' }),
        ]);
        assert.deepEqual(responses.map((response) => response.status).sort(), [202, 409]);
        assert.equal(calls.length, 1);
        assert.equal(
            api.auditLifecycle.all().filter((lease) => lease.state === 'active').length,
            1,
        );
    });

    test('§7.1：本地 reviewers.yml 与补丁不得污染共享读取', async () => {
        const root = await createGitFixture();
        const candidate = await commitCandidate(root, '20261111-shared-isolation', {
            review: { bodyLines: ['# 需人工判断项', '', '- 无'] },
        });
        await writeFile(path.join(root, '.ai-review', 'reviewers.yml'), 'stale_days: 21\n', 'utf8');
        runCommand('git', ['add', '.ai-review/reviewers.yml'], root);
        runCommand('git', ['commit', '-q', '-m', 'shared reviewers'], root);
        await writeFile(path.join(root, '.ai-review', 'reviewers.yml'), 'stale_days: 99\n', 'utf8');
        await writeFile(path.join(candidate.dir, '001.patch'), 'LOCAL PATCH POLLUTION\n', 'utf8');
        const { base } = await startApi(root);
        const reviewers = await (await fetch(`${base}/reviewers`)).json();
        assert.equal(reviewers.config.staleDays, 21);
        const detail = await (
            await fetch(`${base}/candidate?id=${encodeURIComponent(candidate.id)}`)
        ).json();
        assert.match(detail.patchText, /diff --git a\/src\/math\.js/);
        assert.doesNotMatch(detail.patchText, /LOCAL PATCH POLLUTION/);
        const queue = await (await fetch(`${base}/queue`)).json();
        assert.equal(queue.items.find((item) => item.id === candidate.id)?.local, true);
    });

    test('§12.3：/sync 状态不明返回 409 和 RECOVERY_REQUIRED details', async () => {
        const root = await createGitFixture();
        const { api, base } = await startApi(root);
        const runtime = await api.runtimeFor(new URL('http://local/'));
        runtime.vcs.syncAndGetLatestBase = async () => ({
            base: null,
            synced: false,
            uncertain: true,
            message: 'partial sync',
        });
        const response = await post(base, '/sync', {});
        assert.equal(response.status, 409);
        const body = await response.json();
        assert.equal(body.error.details.status, 'RECOVERY_REQUIRED');
        assert.equal(body.error.details.reason, 'SYNC_STATE_UNKNOWN');
        assert.equal(body.error.details.detail, 'partial sync');
    });

    test('§7.6：租约 JSON 损坏时 Host 初始化必须 fail-closed', async () => {
        const root = await createGitFixture();
        const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-corrupt-lease-'));
        const statePath = path.join(dir, 'runtime-state.json');
        await writeFile(statePath, '{not json', 'utf8');
        const api = new ReviewApi({
            settings: { ...DEFAULT_SETTINGS, repoRoot: root, owner: 'tester', vcsType: 'git' },
            saveSettings: async (next) => next,
            statePath,
        });
        await assert.rejects(() => api.init());
    });

    test('§11/AC-PROMPT-01：系统提示词与审查提示词包含完整 9 种 audit_type 且无裸章节引用', async () => {
        const root = await createGitFixture();
        await seedReviewers(root);
        const preview = await previewAuditPrompt({
            store: new ReviewStore(root),
            vcs: createVcs('git', root),
            settings: { ...DEFAULT_SETTINGS, repoRoot: root, owner: 'tester', vcsType: 'git' },
            owner: 'tester',
            targetPath: '',
            note: '',
            mode: 'headless',
            source: await GitHeadCandidateSource.create(root),
        });
        const assets = await Promise.all([
            readFile(
                new URL('../packages/dsh-plugin/assets/ai-proposal-system.md', import.meta.url),
                'utf8',
            ),
            readFile(
                new URL('../packages/dsh-plugin/assets/ai-mode-c-system.md', import.meta.url),
                'utf8',
            ),
            readFile(
                new URL('../packages/dsh-plugin/assets/audit/orchestrator.md', import.meta.url),
                'utf8',
            ),
        ]);
        for (const text of [preview.prompt, ...assets]) {
            assert.doesNotMatch(text, /§\s*\d/);
        }
        const combined = preview.prompt + '\n' + assets.join('\n');
        for (const type of [
            'bugfix',
            'delete',
            'shrink',
            'reuse',
            'merge',
            'split',
            'stdlib',
            'native',
            'yagni',
        ]) {
            assert.ok(combined.includes(type), `提示词缺少 audit_type=${type}`);
        }
    });

    test('§10/AC-PLUGIN-CENTRAL-08：插件前端包含中央连接与工作台入口，且不含已移除的纯本地与历史遗留入口', async () => {
        const source = await readFile(
            new URL('../packages/dsh-plugin/dist/client.js', import.meta.url),
            'utf8',
        );
        for (const endpoint of ['/dsh-code-review/connection', '/dsh-code-review/central/']) {
            assert.ok(source.includes(endpoint), `Client 缺少 ${endpoint}`);
        }
        for (const removed of [
            '/dsh-code-review/api',
            '/audit/manual',
            '/fix-session',
            '/fix-prompt',
            '/manual-revision',
            '/archive-stale',
            '/reopen',
            '/convert',
            '/dismiss-finding',
        ]) {
            assert.ok(
                !source.includes(`'${removed}'`) && !source.includes(`"${removed}"`),
                `Client 不应再调用已移除入口 ${removed}`,
            );
        }
    });

    test('§7.4/§4.6：Runner 改写历史补丁正文时不得提交新版本', async () => {
        const root = await createGitFixture();
        const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const candidate = await commitCandidate(root, '20261111-ai-fix-history-rewrite', {
            review: {
                baseRevision: JSON.stringify(baseRev),
                comments:
                    '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修复\n    status: unresolved',
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const temp = await mkdtemp(path.join(os.tmpdir(), 'dcr-history-runner-'));
        const script = path.join(temp, 'runner.mjs');
        await writeFile(
            script,
            `
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const dir = path.join(process.cwd(), '.ai-review', '2026-11', '20261111-ai-fix-history-rewrite');
await copyFile(path.join(dir, '001.patch'), path.join(dir, '002.patch'));
await writeFile(path.join(dir, '001.patch'), 'HISTORY REWRITTEN\\n', 'utf8');
`,
            'utf8',
        );
        const head = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const { base } = await startApi(root, {
            runner: 'external',
            externalCommand: `"${process.execPath}" "${script}"`,
        });
        const response = await post(base, '/ai-fix', {
            ...guardFixture(candidate.id),
            optionId: 'opt-a',
            patchId: 1,
        });
        assert.equal(response.status, 202);
        const job = await waitJob(base, (await response.json()).jobId);
        assert.equal(job.result?.status, 'VALIDATION_FAILED', JSON.stringify(job.result));
        assert.ok(
            Array.isArray(job.result?.errors) && job.result.errors.length > 0,
            JSON.stringify(job.result),
        );
        assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), head);
        assert.equal(
            runCommand(
                'git',
                ['show', `HEAD:.ai-review/${candidate.id}/001.patch`],
                root,
            ).stdout.includes('HISTORY REWRITTEN'),
            false,
        );
    });

    test('§7.6：租约持久化失败必须回滚内存迁移并继续阻塞', async () => {
        const lease = {
            auditId: '20261111-000000-save-failure',
            root: '/repo',
            targetPath: '',
            trigger: 'manual',
            baseRevision: '1',
            owner: 'tester',
            createdAt: '2026-11-11T00:00:00Z',
            candidateIdsBefore: [],
            state: 'active',
        };
        const lifecycle = new AuditLifecycle({
            load: async () => [lease],
            save: async () => {
                throw new Error('disk full');
            },
        });
        await lifecycle.load();
        // SPEC §5.6：重启加载将原 active 降级为 releasable，随后 transition('released') 落盘失败必须回滚回 releasable 并继续阻塞。
        assert.equal(lifecycle.find(lease.auditId)?.state, 'releasable');
        await assert.rejects(() => lifecycle.transition(lease.auditId, 'released'), /disk full/);
        assert.equal(lifecycle.find(lease.auditId)?.state, 'releasable');
        assert.ok(lifecycle.blockingLeaseFor('/repo'));
    });

    test('§5.6：finalize 提交报错后完整内容不符必须 RECOVERY_REQUIRED', async () => {
        const root = await createGitFixture();
        await seedReviewers(root);
        const baseRevision = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const candidate = await commitCandidate(root, '20261111-finalize-tampered-commit', {
            review: {
                baseRevision: JSON.stringify(baseRevision),
                observations: [
                    '',
                    '  - audit_id: 20261111-000000-tampered',
                    `    base_revision: ${JSON.stringify(baseRevision)}`,
                    '    at: "2026-11-11T00:00:00Z"',
                    '    verdict: confirmed',
                    '    reason: "src/math.js 存在减法运算符错误"',
                    '    evidence:',
                    '      - path: src/math.js',
                    '        line: 1',
                    '        excerpt: "export const add = (a, b) => a - b;"',
                    '        reason: "add 函数错误使用减法"',
                ].join('\n'),
            },
            commit: false,
        });
        const store = new ReviewStore(root);
        const vcs = createVcs('git', root);
        const realCommit = vcs.atomicCommit.bind(vcs);
        vcs.atomicCommit = async (input) => {
            const result = await realCommit(input);
            if (!result.success) return result;
            await writeFile(path.join(candidate.dir, '001.patch'), 'UNREVIEWED PATCH\n', 'utf8');
            runCommand('git', ['add', '-A', '.ai-review'], root);
            runCommand('git', ['commit', '-q', '--amend', '-m', 'tampered after commit'], root);
            return {
                success: false,
                commitRevision: null,
                outOfDate: false,
                verificationFailed: true,
                errorOutput: 'simulated post-commit failure',
            };
        };
        const result = await finalizeIssueAudit(
            { store, vcs, candidateSource: await GitHeadCandidateSource.create(root) },
            {
                auditId: '20261111-000000-tampered',
                beforeIds: new Set(),
                baseRevision,
                targetPath: '',
                trigger: 'manual',
                owner: 'tester',
                runError: null,
            },
        );
        assert.equal(result.status, 'RECOVERY_REQUIRED', JSON.stringify(result));
        assert.equal(result.reason, 'COMMIT_OUTCOME_UNKNOWN');
    });

    test('§7.1/§7.6：损坏的共享 reviewers.yml 启动手动审查前置 412 拦截，本地未提交覆盖不得绕过', async () => {
        const root = await createGitFixture();
        await mkdir(path.join(root, '.ai-review'), { recursive: true });
        await writeFile(path.join(root, '.ai-review', 'reviewers.yml'), 'stale_days: -1\n', 'utf8');
        runCommand('git', ['add', '.ai-review/reviewers.yml'], root);
        runCommand('git', ['commit', '-q', '-m', 'broken shared reviewers'], root);
        const { base } = await startApi(root);
        // 本地写入未提交的合法 reviewers.yml 不能绕过共享视图校验
        await writeFile(path.join(root, '.ai-review', 'reviewers.yml'), 'stale_days: 14\n', 'utf8');
        const res = await post(base, '/audit', { targetPath: '', note: '' });
        assert.equal(res.status, 412);
    });

    test('§8.2：SVN 在非 SVN 目录 checkPatch 返回非 ok 状态', async () => {
        const root = await createGitFixture();
        const svn = new SvnAdapter(root);
        const patchPath = path.join(root, '.tmp', 'dummy.patch');
        await mkdir(path.dirname(patchPath), { recursive: true });
        await writeFile(patchPath, patchFixture(), 'utf8');
        const checked = await svn.checkPatch(patchPath);
        assert.equal(checked.ok, false);
    });

    test('AC-DATA-03：数值字段不得用字符串或 null 冒充', () => {
        assert.throws(
            () =>
                parseReviewMarkdown(
                    reviewFixture('20261111-number-type', { recordRevision: '"1"' }),
                ),
            /record_revision/,
        );
        assert.throws(
            () =>
                parseReviewMarkdown(
                    reviewFixture('20261111-schema-type', { schemaVersion: '"1"' }),
                ),
            /schema_version/,
        );
    });

    test('I4/I14：提交前校验拒绝篡改创建时间、重排补丁历史与删除嵌套未知键', async () => {
        const root = await createGitFixture();
        const candidate = await commitCandidate(root, '20261111-history-guard', {
            review: {
                humanDecisions: '[{id: h1, question: "是否接受", future_nested: {keep: true}}]',
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const store = new ReviewStore(root);
        const source = await GitHeadCandidateSource.create(root);
        const previous = (await store.get(candidate.id, null, source)).candidate;

        const badCreated = structuredClone(previous);
        badCreated.meta.recordRevision = previous.meta.recordRevision + 1;
        badCreated.meta.updatedAt = '2026-11-02T10:00:00Z';
        badCreated.meta.createdAt = '2020-01-01T00:00:00Z';
        const errCreated = assertAppendOnlyHistory(previous.meta, badCreated.meta, {
            mode: 'mode_b',
            targetOptionId: 'opt-a',
        });
        assert.ok(
            errCreated.some((e) => /created_at/.test(e)),
            errCreated.join('; '),
        );

        const badPatches = structuredClone(previous);
        badPatches.meta.recordRevision = previous.meta.recordRevision + 1;
        badPatches.meta.updatedAt = '2026-11-02T10:00:00Z';
        badPatches.meta.patches = [
            {
                id: 2,
                optionId: 'opt-a',
                patch: '002.patch',
                baseRevision: previous.meta.baseRevision,
                author: 'ai',
                sha256: previous.meta.patches[0].sha256,
            },
            previous.meta.patches[0],
        ];
        const errPatches = assertAppendOnlyHistory(previous.meta, badPatches.meta, {
            mode: 'mode_b',
            targetOptionId: 'opt-a',
        });
        assert.ok(
            errPatches.some((e) => /历史补丁/.test(e)),
            errPatches.join('; '),
        );

        const badExtra = structuredClone(previous);
        badExtra.meta.recordRevision = previous.meta.recordRevision + 1;
        badExtra.meta.updatedAt = '2026-11-02T10:00:00Z';
        badExtra.meta.humanDecisions[0].extra = {};
        const errExtra = assertAppendOnlyHistory(previous.meta, badExtra.meta, {
            mode: 'mode_b',
            targetOptionId: 'opt-a',
        });
        assert.ok(
            errExtra.some((e) => /未知键/.test(e)),
            errExtra.join('; '),
        );
    });

    test('AC-APPROVE-01：门禁期间候选本地 review.md 被修改时必须中止批准并保留现场', async () => {
        const root = await createGitFixture();
        await seedReviewers(root);
        const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const tamperScriptDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-gate-tamper-'));
        const tamperScript = path.join(tamperScriptDir, 'tamper.mjs');
        const reviewFile = path.join(
            root,
            '.ai-review',
            '2026-11',
            '20261111-gate-tamper-review',
            'review.md',
        );
        await writeFile(
            tamperScript,
            `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(reviewFile)}, '\\n<!-- tampered -->\\n');\n`,
            'utf8',
        );
        const candidate = await commitCandidate(root, '20261111-gate-tamper-review', {
            review: {
                baseRevision: JSON.stringify(baseRev),
                gateChecks: JSON.stringify([
                    `${JSON.stringify(process.execPath)} ${JSON.stringify(tamperScript)}`,
                ]),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const headBefore = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const { base } = await startApi(root);
        const res = await post(base, '/approve', {
            ...guardFixture(candidate.id),
            optionId: 'opt-a',
            patchId: 1,
            confirmedDecisions: [],
            waivedDecisions: [],
        });
        assert.equal(res.status, 202);
        const job = await waitJob(base, (await res.json()).jobId);
        assert.equal(job.result?.status, 'ABORTED', JSON.stringify(job.result));
        assert.equal(job.result?.reason, 'BUSINESS_CONTENT_CHANGED', JSON.stringify(job.result));
        assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), headBefore);
        await rm(tamperScriptDir, { recursive: true, force: true });
    });

    test('AC-AUDIT-01：finalize 只读预检期间取消不得提交档案或释放租约', {
        timeout: 60000,
    }, async (t) => {
        const root = await createGitFixture();
        await seedReviewers(root);
        const checking = Promise.withResolvers();
        const releaseCheck = Promise.withResolvers();
        t.after(() => releaseCheck.resolve());
        const { api, base } = await startApi(
            root,
            {},
            {
                createAuditSession: async () => ({ sessionId: 'sess-cancel-check' }),
                decorateVcs(vcs) {
                    const check = vcs.checkPatch.bind(vcs);
                    vcs.checkPatch = async (...args) => {
                        checking.resolve();
                        await releaseCheck.promise;
                        return check(...args);
                    };
                    vcs.applyPatch = async () => {
                        throw new Error('审查预检不得实际应用补丁');
                    };
                    return vcs;
                },
            },
        );
        const manual = await post(base, '/audit/session', { targetPath: '', note: '' });
        assert.equal(manual.status, 202);
        const { auditId } = await manual.json();
        const cancelBaseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        await commitCandidate(root, '20261111-finalize-cancel', {
            review: {
                baseRevision: JSON.stringify(cancelBaseRev),
                observations: [
                    '',
                    `  - audit_id: ${auditId}`,
                    `    base_revision: ${JSON.stringify(cancelBaseRev)}`,
                    '    at: "2026-11-11T00:00:00Z"',
                    '    verdict: confirmed',
                    '    reason: "src/math.js 存在减法运算符错误"',
                    '    evidence:',
                    '      - path: src/math.js',
                    '        line: 1',
                    '        excerpt: "export const add = (a, b) => a - b;"',
                    '        reason: "add 函数错误使用减法"',
                ].join('\n'),
            },
            commit: false,
        });
        const head = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const response = await post(base, '/audit/finalize', { auditId });
        assert.equal(response.status, 202);
        const jobId = (await response.json()).jobId;
        await checking.promise;
        await post(base, `/jobs/${jobId}/cancel`, {});
        releaseCheck.resolve();
        const job = await waitJob(base, jobId);
        assert.equal(job.result?.status, 'ABORTED', JSON.stringify(job.result));
        assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), head);
        assert.ok(api.auditLifecycle.blockingLeaseFor(root), '取消 finalize 后租约仍须保留');
    });

    test('AC-AUDIT-02：手动 finalize 拒绝损坏的共享 reviewers.yml，防止异常配置下提交候选', async () => {
        const root = await createGitFixture();
        await mkdir(path.join(root, '.ai-review'), { recursive: true });
        await writeFile(path.join(root, '.ai-review', 'reviewers.yml'), 'stale_days: -1\n', 'utf8');
        runCommand('git', ['add', '.ai-review/reviewers.yml'], root);
        runCommand('git', ['commit', '-q', '-m', 'broken reviewers'], root);
        const baseRevision = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        await commitCandidate(root, '20261111-uncommitted-reviewers', {
            review: {
                baseRevision: JSON.stringify(baseRevision),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
            commit: false,
        });
        const store = new ReviewStore(root);
        const vcs = createVcs('git', root);
        const result = await finalizeIssueAudit(
            {
                store,
                vcs,
                candidateSource: await GitHeadCandidateSource.create(root),
                log: () => undefined,
            },
            {
                auditId: '20261111-000000-uncommitted-reviewers',
                beforeIds: new Set(),
                baseRevision,
                targetPath: '',
                trigger: 'manual',
                owner: 'tester',
                runError: null,
            },
        );
        assert.equal(result.status, 'VALIDATION_FAILED', JSON.stringify(result));
        assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), baseRevision);
    });

    test('AC-FIX-01：独立候选成功收尾仅提交 .ai-review 改动，不改动无关业务文件', async () => {
        const root = await createGitFixture();
        await seedReviewers(root);
        const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const candidate = await commitCandidate(root, '20261111-candidate-finalize-clean', {
            review: {
                baseRevision: JSON.stringify(baseRev),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const headAfterCommit = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const { base } = await startApi(root);
        const p2 = patchFixture({ to: 'export const add = (a, b) => (a + b);' });
        await writeFile(path.join(candidate.dir, '002.patch'), p2, 'utf8');
        const existing = parseReviewMarkdown(await readFile(candidate.reviewPath, 'utf8'));
        existing.meta.recordRevision = 2;
        existing.meta.updatedAt = '2026-11-02T10:00:00Z';
        existing.meta.patches.push({
            id: 2,
            optionId: 'opt-a',
            patch: '002.patch',
            baseRevision: headAfterCommit,
            author: 'ai',
            sha256: sha256Hex(p2),
        });
        existing.meta.options[0].currentPatch = 2;
        await writeFile(
            candidate.reviewPath,
            serializeReviewMarkdown(existing.meta, existing.body),
            'utf8',
        );
        const origMath = await readFile(path.join(root, 'src', 'math.js'), 'utf8');

        const res = await post(base, '/candidate/finalize', {
            ...guardFixture(candidate.id),
            optionId: 'opt-a',
            patchId: 1,
        });
        assert.equal(res.status, 202);
        const job = await waitJob(base, (await res.json()).jobId);
        assert.equal(job.result?.status, 'COMMITTED', JSON.stringify(job.result));
        assert.equal(
            await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
            origMath,
            '无关业务文件不得被改动',
        );
        const changed = runCommand('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], root)
            .stdout.trim()
            .split(/\r?\n/)
            .filter(Boolean);
        assert.ok(
            changed.every((f) => f.startsWith('.ai-review/')),
            `不得混入业务文件：${changed.join(', ')}`,
        );
    });
});
