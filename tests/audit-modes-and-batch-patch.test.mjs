import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { testConcurrency } from './helpers.mjs';
import { DEFAULT_AUDIT_MODE, validateCommand } from '../packages/protocol/dist/index.js';
import {
    AuditStageSession,
    ECONOMY_BATCH_STAGE_TIMEOUT_MS,
    PATCH_BATCH_LIMIT,
    STAGE_MAX_TIMEOUT_MS,
    VERIFY_BATCH_LIMIT,
} from '../packages/dsh-plugin/dist/host/audit/stage-session.js';
import { GitAdapter } from '../packages/dsh-plugin/dist/host/vcs/git.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { CentralDatabase } from '../apps/server/dist/database.js';
import { AuditSchedules } from '../apps/server/dist/audit-schedule.js';

function runGit(cwd, args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function createSampleGitRepo() {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'dcr-audit-modes-')));
    runGit(dir, ['init']);
    runGit(dir, ['config', 'user.name', 'Test']);
    runGit(dir, ['config', 'user.email', 'test@example.com']);
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await mkdir(path.join(dir, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(dir, '.ai-review', 'reviewers.yml'),
        'default_owner: tester\nrules: []\n',
        'utf8',
    );
    await writeFile(path.join(dir, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
    await writeFile(path.join(dir, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
    await writeFile(path.join(dir, 'src', 'c.js'), 'export const c = 3;\n', 'utf8');
    await writeFile(path.join(dir, 'src', 'd.js'), 'export const d = 4;\n', 'utf8');
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'init']);
    const baseRevision = runGit(dir, ['rev-parse', 'HEAD']);
    return { dir, baseRevision };
}

describe('audit-modes-and-batch-patch', { concurrency: testConcurrency(4) }, () => {
    test('超时上限翻倍与双模式批量上限常量契约', () => {
        assert.equal(DEFAULT_AUDIT_MODE, 'economy');
        assert.equal(STAGE_MAX_TIMEOUT_MS.scan, 40 * 60_000);
        assert.equal(STAGE_MAX_TIMEOUT_MS.verify, 16 * 60_000);
        assert.equal(STAGE_MAX_TIMEOUT_MS.patch, 20 * 60_000);
        assert.equal(ECONOMY_BATCH_STAGE_TIMEOUT_MS.verify, 30 * 60_000);
        assert.equal(ECONOMY_BATCH_STAGE_TIMEOUT_MS.patch, 40 * 60_000);
        assert.equal(VERIFY_BATCH_LIMIT.deep, 3);
        assert.equal(VERIFY_BATCH_LIMIT.economy, 20);
        assert.equal(PATCH_BATCH_LIMIT.deep, 1);
        assert.equal(PATCH_BATCH_LIMIT.economy, 10);
    });

    test('协议 validateCommand 校验 audit.payload.auditMode 并拒绝非法值', () => {
        const baseCmd = {
            commandId: 'cmd-1',
            requestHash: 'a'.repeat(64),
            projectId: 'proj-1',
            nodeId: 'node-1',
            bindingGeneration: 1,
            projectConfigRevision: 1,
            actor: { userId: 'u1', reviewIdentity: 'tester' },
            operation: 'audit',
            createdAt: '2026-12-02T10:00:00Z',
        };
        assert.equal(
            validateCommand({
                ...baseCmd,
                payload: { targetPath: '.', note: '', auditMode: 'economy' },
            }).payload.auditMode,
            'economy',
        );
        assert.equal(
            validateCommand({
                ...baseCmd,
                payload: { targetPath: '.', note: '', auditMode: 'deep' },
            }).payload.auditMode,
            'deep',
        );
        assert.doesNotThrow(() =>
            validateCommand({ ...baseCmd, payload: { targetPath: '.', note: '' } }),
        );
        assert.throws(
            () =>
                validateCommand({
                    ...baseCmd,
                    payload: { targetPath: '.', note: '', auditMode: 'turbo' },
                }),
            /payload\.auditMode/,
        );
    });

    test('经济模式支持大批量 verify（>3 条）与批量 patch（部分成功不作废合格补丁）且超时分档正确', async () => {
        const { dir, baseRevision } = await createSampleGitRepo();
        try {
            const vcs = new GitAdapter(dir);
            const store = new ReviewStore(dir);
            const recorded = [];

            const session = new AuditStageSession({
                auditId: '20261202-190000-repo',
                root: dir,
                scope: '.',
                baseRevision,
                trigger: 'manual',
                auditMode: 'economy',
                owner: 'tester',
                note: '',
                deadlineAt: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
                vcs,
                store,
                stageExecutors: ['codex', 'claude'],
                executor: async (req) => {
                    recorded.push({
                        stage: req.stage,
                        runner: req.runner,
                        timeoutMs: req.timeoutMs,
                        prompt: req.prompt,
                    });
                    if (req.stage === 'scan') {
                        return {
                            ok: true,
                            executorUsed: 'codex',
                            output: {
                                leads: [
                                    {
                                        leadId: 'L1',
                                        entry: 'src/a.js',
                                        path: 'src/a.js',
                                        line: 1,
                                        precondition: 'always',
                                        expected: '2',
                                        impact: 'wrong value',
                                    },
                                    {
                                        leadId: 'L2',
                                        entry: 'src/b.js',
                                        path: 'src/b.js',
                                        line: 1,
                                        precondition: 'always',
                                        expected: '3',
                                        impact: 'wrong value',
                                    },
                                    {
                                        leadId: 'L3',
                                        entry: 'src/c.js',
                                        path: 'src/c.js',
                                        line: 1,
                                        precondition: 'always',
                                        expected: '4',
                                        impact: 'wrong value',
                                    },
                                    {
                                        leadId: 'L4',
                                        entry: 'src/d.js',
                                        path: 'src/d.js',
                                        line: 1,
                                        precondition: 'always',
                                        expected: '5',
                                        impact: 'wrong value',
                                    },
                                ],
                                coverage: ['src/'],
                                limits: [],
                            },
                        };
                    }
                    if (req.stage === 'verify') {
                        return {
                            ok: true,
                            executorUsed: 'claude',
                            output: {
                                results: [
                                    {
                                        subjectId: 'L1',
                                        verdict: 'confirmed',
                                        reason: 'a 应为 10',
                                        evidence: [
                                            {
                                                path: 'src/a.js',
                                                line: 1,
                                                excerpt: 'export const a = 1;',
                                                reason: '常量错误',
                                            },
                                        ],
                                    },
                                    {
                                        subjectId: 'L2',
                                        verdict: 'confirmed',
                                        reason: 'b 应为 20',
                                        evidence: [
                                            {
                                                path: 'src/b.js',
                                                line: 1,
                                                excerpt: 'export const b = 2;',
                                                reason: '常量错误',
                                            },
                                        ],
                                    },
                                    {
                                        subjectId: 'L3',
                                        verdict: 'confirmed',
                                        reason: 'c 需人工拍板',
                                        evidence: [
                                            {
                                                path: 'src/c.js',
                                                line: 1,
                                                excerpt: 'export const c = 3;',
                                                reason: '常量待定',
                                            },
                                        ],
                                    },
                                    {
                                        subjectId: 'L4',
                                        verdict: 'refuted',
                                        reason: 'd 符合预期',
                                        evidence: [],
                                    },
                                ],
                            },
                        };
                    }
                    if (req.stage === 'patch') {
                        assert.ok(req.artifactDir);
                        const goodPatch = [
                            'diff --git a/src/a.js b/src/a.js',
                            '--- a/src/a.js',
                            '+++ b/src/a.js',
                            '@@ -1 +1 @@',
                            '-export const a = 1;',
                            '+export const a = 10;',
                            '',
                        ].join('\n');
                        // 故意触及 L2 allowedPaths 之外的 src/d.js 以测试单条失败不影响同批 L1 登记
                        const outOfScopePatch = [
                            'diff --git a/src/d.js b/src/d.js',
                            '--- a/src/d.js',
                            '+++ b/src/d.js',
                            '@@ -1 +1 @@',
                            '-export const d = 4;',
                            '+export const d = 40;',
                            '',
                        ].join('\n');
                        await writeFile(
                            path.join(req.artifactDir, 'fix-a.patch'),
                            goodPatch,
                            'utf8',
                        );
                        await writeFile(
                            path.join(req.artifactDir, 'fix-b.patch'),
                            outOfScopePatch,
                            'utf8',
                        );
                        const relDir = path
                            .relative(dir, req.artifactDir)
                            .split(path.sep)
                            .join('/');
                        return {
                            ok: true,
                            executorUsed: 'claude',
                            output: {
                                results: [
                                    {
                                        subjectId: 'L1',
                                        status: 'ready',
                                        optionId: 'fix-a',
                                        title: '修正 a',
                                        patchPath: `${relDir}/fix-a.patch`,
                                        summary: '把 a 改为 10',
                                        tradeoff: '无副作用',
                                        confidence: 95,
                                        humanDecisions: [],
                                        reason: '直接修复',
                                    },
                                    {
                                        subjectId: 'L2',
                                        status: 'ready',
                                        optionId: 'fix-b',
                                        title: '越界补丁',
                                        patchPath: `${relDir}/fix-b.patch`,
                                        summary: '误改 d.js',
                                        tradeoff: '越界',
                                        confidence: 70,
                                        humanDecisions: [],
                                        reason: '误改路径',
                                    },
                                    {
                                        subjectId: 'L3',
                                        status: 'blocked',
                                        optionId: '',
                                        title: '',
                                        patchPath: '',
                                        summary: '需要业务确认',
                                        tradeoff: '需决策',
                                        confidence: 50,
                                        humanDecisions: [],
                                        reason: '语义需人工确认',
                                    },
                                ],
                            },
                        };
                    }
                    throw new Error(`unexpected stage ${req.stage}`);
                },
            });

            const prompt = await session.buildOrchestratorPrompt('headless');
            assert.match(prompt, /auditVerify/);
            assert.match(prompt, /auditPatch/);
            assert.doesNotMatch(prompt, /"auditMode"/);

            const ac = new AbortController();
            await session.runScan(
                { taskScope: ['.'], scenarios: ['基础检查'], questions: [], constraints: [] },
                ac.signal,
            );
            assert.equal(recorded[0].timeoutMs, 40 * 60_000);

            // 经济模式自动按 ≤20 条合批复核（一次提交 4 条 -> 1 次子代理调用）
            const verifyRes = await session.runVerify(
                {
                    items: [
                        {
                            subjectId: 'L1',
                            question: '检查 src/a.js 常量是否正确',
                            navigation: [{ path: 'src/a.js', line: 1 }],
                            requirementIndexes: [],
                        },
                        {
                            subjectId: 'L2',
                            question: '检查 src/b.js 常量是否正确',
                            navigation: [{ path: 'src/b.js', line: 1 }],
                            requirementIndexes: [],
                        },
                        {
                            subjectId: 'L3',
                            question: '检查 src/c.js 常量是否正确',
                            navigation: [{ path: 'src/c.js', line: 1 }],
                            requirementIndexes: [],
                        },
                        {
                            subjectId: 'L4',
                            question: '检查 src/d.js 常量是否正确',
                            navigation: [{ path: 'src/d.js', line: 1 }],
                            requirementIndexes: [],
                        },
                    ],
                },
                ac.signal,
            );
            assert.equal(verifyRes.ok, true);
            assert.equal(verifyRes.completedResults.length, 4);
            assert.equal(recorded[1].runner, 'claude');
            assert.equal(recorded[1].timeoutMs, 30 * 60_000);

            // 全量不存在于基线的 allowedPaths 在逐条前置校验中仅拦截该条且不调用子代理
            const badPatchRes = await session.runPatch(
                {
                    items: [
                        {
                            subjectId: 'L1',
                            auditType: 'bugfix',
                            allowedPaths: ['src/non-existent.test.ts'],
                            acceptance: ['ok'],
                            gateCommands: ['node --version'],
                        },
                    ],
                },
                ac.signal,
            );
            assert.equal(badPatchRes.ok, false);
            assert.equal(badPatchRes.completedResults[0].reason, 'invalid_input');
            assert.match(badPatchRes.completedResults[0].diagnostic, /没有任何文件存在于审查基线/);

            // 经济模式批量 patch（含 1 个不存在的测试路径，应标记在 newPaths 中；1 成功 + 1 越界失败 + 1 blocked）
            const patchRes = await session.runPatch(
                {
                    items: [
                        {
                            subjectId: 'L1',
                            auditType: 'bugfix',
                            allowedPaths: ['src/a.js', 'tests/new-a.test.js'],
                            acceptance: ['a === 10'],
                            gateCommands: ['node --version'],
                            optionId: 'fix-a',
                        },
                        {
                            subjectId: 'L2',
                            auditType: 'bugfix',
                            allowedPaths: ['src/b.js'],
                            acceptance: ['b === 20'],
                            gateCommands: ['node --version'],
                            optionId: 'fix-b',
                        },
                        {
                            subjectId: 'L3',
                            auditType: 'bugfix',
                            allowedPaths: ['src/c.js'],
                            acceptance: ['c confirmed'],
                            gateCommands: ['node --version'],
                            optionId: 'fix-c',
                        },
                    ],
                },
                ac.signal,
            );
            assert.equal(patchRes.ok, true);
            assert.equal(patchRes.registeredTotal, 1);
            assert.equal(patchRes.failedTotal, 1);
            assert.equal(patchRes.blockedTotal, 1);
            assert.equal(recorded[2].timeoutMs, 40 * 60_000);
            assert.match(recorded[2].prompt, /"newPaths"/);
            assert.match(recorded[2].prompt, /tests\/new-a\.test\.js/);

            const l2Entry = patchRes.completedResults.find((r) => r.subjectId === 'L2');
            assert.equal(l2Entry.ok, false);
            assert.match(l2Entry.diagnostic, /允许范围之外/);

            // 发布并验证 audit.md 包含审查模式声明且 L1 补丁已入库
            const pubRes = await session.publish(
                {
                    findings: [
                        {
                            subjectId: 'L1',
                            title: 'a 常量错误',
                            priority: 'P2',
                            kind: 'repair',
                            repairPlan: '修改 src/a.js 常量值',
                        },
                        {
                            subjectId: 'L3',
                            title: 'c 常量待定',
                            priority: 'P3',
                            kind: 'confirm',
                            repairPlan: '请人工确认 c 的业务语义后再修改',
                        },
                    ],
                    coverage: ['已覆盖 src/ 全部 4 个文件'],
                    requirements: [],
                    history: [],
                },
                ac.signal,
            );
            assert.equal(pubRes.ok, true);
            const auditMd = await readFile(path.join(dir, pubRes.reportPath), 'utf8');
            assert.match(auditMd, /审查模式：经济模式（economy/);
        } finally {
            await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
                () => undefined,
            );
        }
    });

    test('重度模式透明保序拆批：同文件相邻 ≤3 条静默微合批、不同文件拆批、patch 严格逐条执行且超时分档生效', async () => {
        const { dir, baseRevision } = await createSampleGitRepo();
        try {
            const vcs = new GitAdapter(dir);
            const store = new ReviewStore(dir);
            const timeouts = [];
            const verifyBatchSizes = [];
            const patchBatchSizes = [];
            const session = new AuditStageSession({
                auditId: '20261202-191000-repo',
                root: dir,
                scope: '.',
                baseRevision,
                trigger: 'manual',
                auditMode: 'deep',
                owner: 'tester',
                note: '',
                deadlineAt: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
                vcs,
                store,
                stageExecutors: ['codex', 'claude'],
                executor: async (req) => {
                    timeouts.push({ stage: req.stage, timeoutMs: req.timeoutMs });
                    if (req.stage === 'scan') {
                        return {
                            ok: true,
                            executorUsed: 'codex',
                            output: {
                                leads: ['a', 'a', 'a', 'a'].map((n, i) => ({
                                    leadId: `L${i + 1}`,
                                    entry: `src/${n}.js`,
                                    path: `src/${n}.js`,
                                    line: 1,
                                    precondition: 'always',
                                    expected: 'ok',
                                    impact: 'bug',
                                })),
                                coverage: ['src/'],
                                limits: [],
                            },
                        };
                    }
                    const jsonMatch = req.prompt.match(/```json\s*\n([\s\S]*?)\n```/);
                    const taskObj = JSON.parse(jsonMatch[1]);
                    if (req.stage === 'verify') {
                        verifyBatchSizes.push(taskObj.items.length);
                        return {
                            ok: true,
                            executorUsed: 'claude',
                            output: {
                                results: taskObj.items.map((item) => ({
                                    subjectId: item.subjectId,
                                    verdict: 'confirmed',
                                    reason: 'a 错误',
                                    evidence: [
                                        {
                                            path: 'src/a.js',
                                            line: 1,
                                            excerpt: 'export const a = 1;',
                                            reason: '错误',
                                        },
                                    ],
                                })),
                            },
                        };
                    }
                    patchBatchSizes.push(taskObj.items.length);
                    return {
                        ok: true,
                        executorUsed: 'codex',
                        output: {
                            results: taskObj.items.map((item) => ({
                                subjectId: item.subjectId,
                                status: 'blocked',
                                optionId: '',
                                title: '',
                                patchPath: '',
                                summary: 'blocked',
                                tradeoff: 'blocked',
                                confidence: 50,
                                humanDecisions: [],
                                reason: 'blocked',
                            })),
                        },
                    };
                },
            });

            const ac = new AbortController();
            await session.runScan(
                { taskScope: ['.'], scenarios: ['s'], questions: [], constraints: [] },
                ac.signal,
            );
            // 重度模式提交 4 条同文件项：Host 自动保序拆为 [3, 1] 两批，绝不报错打回
            const verifyRes = await session.runVerify(
                {
                    items: ['L1', 'L2', 'L3', 'L4'].map((id) => ({
                        subjectId: id,
                        question: `检查 ${id} 常量定义`,
                        navigation: [{ path: 'src/a.js', line: 1 }],
                        requirementIndexes: [],
                    })),
                },
                ac.signal,
            );
            assert.equal(verifyRes.ok, true);
            assert.equal(verifyRes.completedResults.length, 4);
            assert.deepEqual(verifyBatchSizes, [3, 1]);

            // 重度模式提交 2 条 patch.items：Host 自动按严格逐条（[1, 1]）分别执行且每次超时为 20m
            const patchRes = await session.runPatch(
                {
                    items: ['L1', 'L2'].map((id) => ({
                        subjectId: id,
                        auditType: 'bugfix',
                        allowedPaths: ['src/a.js'],
                        acceptance: ['ok'],
                        gateCommands: ['node --version'],
                    })),
                },
                ac.signal,
            );
            assert.equal(patchRes.ok, true);
            assert.deepEqual(patchBatchSizes, [1, 1]);
            assert.deepEqual(timeouts, [
                { stage: 'scan', timeoutMs: 40 * 60_000 },
                { stage: 'verify', timeoutMs: 16 * 60_000 },
                { stage: 'verify', timeoutMs: 16 * 60_000 },
                { stage: 'patch', timeoutMs: 20 * 60_000 },
                { stage: 'patch', timeoutMs: 20 * 60_000 },
            ]);
        } finally {
            await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
                () => undefined,
            );
        }
    });

    test('中央定时审查计划持久化 auditMode（默认 economy，支持切换 deep 并随到期任务下发）', async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'dcr-sched-mode-'));
        let db;
        let dbLater;
        try {
            db = new CentralDatabase(dir, () => new Date('2026-12-02T02:05:00Z'));
            const user = db.createUser({
                username: 'tester',
                password: 'password-123456',
                reviewIdentity: 'tester',
            });
            const created = db.createNode('node-a');
            db.registerNode(created.nodeId, {
                protocolVersion: 1,
                instanceId: 'inst-1',
                pluginVersion: '0.3.0',
                dshVersion: '0.1.0',
                platform: 'win32',
                workspaces: [
                    {
                        workspaceId: 'ws-1',
                        label: 'demo',
                        vcsType: 'git',
                        target: '/repo',
                        supportsScheduledAudit: true,
                        scheduledAuditNotes: true,
                    },
                ],
            });
            const project = db.bindProject({
                name: 'demo',
                nodeId: created.nodeId,
                workspaceId: 'ws-1',
            });
            const schedules = new AuditSchedules(db);

            // 缺省默认 economy
            const p1 = schedules.createPlan(
                project,
                {
                    name: '每日经济审查',
                    enabled: true,
                    startTime: '02:00',
                    timeZone: 'UTC',
                    recurrence: { kind: 'daily' },
                    note: '',
                },
                user,
                'key-1',
            );
            assert.equal(p1.auditMode, 'economy');

            // 更新为 deep 应递增版本并持久化
            const p1Updated = schedules.updatePlan(
                project,
                p1.planId,
                {
                    name: '每日经济审查',
                    enabled: true,
                    startTime: '02:00',
                    timeZone: 'UTC',
                    recurrence: { kind: 'daily' },
                    note: '',
                    auditMode: 'deep',
                    expectedVersion: p1.version,
                },
                user,
            );
            assert.equal(p1Updated.auditMode, 'deep');
            assert.equal(p1Updated.version, p1.version + 1);
            db.close();
            db = undefined;

            // 模拟服务重启，验证到期列表携带持久化的 auditMode: 'deep'
            dbLater = new CentralDatabase(dir, () => new Date('2026-12-03T02:05:00Z'));
            const due = new AuditSchedules(dbLater).due(created.nodeId, new Set(['ws-1']), true);
            assert.equal(due.length, 1);
            assert.equal(due[0].auditMode, 'deep');
        } finally {
            db?.close();
            dbLater?.close();
            await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
    });

    test('audit-stage-runner 调用 claude -p 时不再传递多余的位置参数 "-"', async () => {
        const src = await readFile(
            path.resolve('packages/dsh-plugin/src/host/audit/stage-runner.ts'),
            'utf8',
        );
        const match = src.match(/const args =\s*executor === 'codex'[\s\S]*?\];/);
        assert.ok(match, '应找到外部执行器参数构造段');
        const claudeBranch = match[0].split(':')[1] ?? '';
        assert.match(claudeBranch, /'-p'/);
        assert.match(claudeBranch, /'--json-schema'/);
        assert.doesNotMatch(claudeBranch, /,\s*'-'\s*,?\s*\]/);
    });
});
