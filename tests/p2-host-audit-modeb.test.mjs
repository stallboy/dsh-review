import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { validateManagedResult } from '../packages/protocol/dist/index.js';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import {
    AuditStopUnknown,
    executeAuditCli,
} from '../packages/dsh-plugin/dist/host/audit/stage-runner.js';
import { AuditStageSession } from '../packages/dsh-plugin/dist/host/audit/stage-session.js';
import { runHeadlessPhasedAudit } from '../packages/dsh-plugin/dist/host/audit/auditor.js';
import { DshEventStreamParser } from '../packages/dsh-plugin/dist/host/runtime/stream.js';
import {
    parseReviewMarkdown,
    serializeReviewMarkdown,
} from '../packages/dsh-plugin/dist/host/store/frontmatter.js';
import { buildIssuePublication } from '../packages/dsh-plugin/dist/host/domain/issue-publication.js';
import { RepoRecoveryStore } from '../packages/dsh-plugin/dist/host/store/recovery-store.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/store/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { GitAdapter, gitBlobHash } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { createGitFixture, runCommand } from './helpers.mjs';
import { commitCandidate, guardFixture, patchFixture, sha256Hex } from './fixtures/contract.mjs';

const apisToClose = [];
const dirsToClean = [];

after(async () => {
    await Promise.all(apisToClose.map((api) => api.closeAudit().catch(() => undefined)));
    await Promise.all(
        dirsToClean.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
});

async function makeTempDir(prefix) {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    dirsToClean.push(dir);
    return dir;
}

async function seedReviewers(root) {
    await mkdir(path.join(root, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(root, '.ai-review', 'reviewers.yml'),
        'default_owner: tester\nrules: []\n',
        'utf8',
    );
    runCommand('git', ['add', '.ai-review/reviewers.yml'], root);
    runCommand('git', ['commit', '-q', '-m', 'seed reviewers'], root);
}

async function createApi(root, settingsPatch = {}, depsPatch = {}) {
    const stateDir = await makeTempDir('dcr-p2-host-state-');
    const statePath = path.join(stateDir, 'runtime-state.json');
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
    apisToClose.push(api);
    return { api, statePath, settings };
}

async function waitJob(api, jobId, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = await api.invoke({
            method: 'GET',
            path: `/jobs/${encodeURIComponent(jobId)}`,
        });
        const job = res.body;
        if (job?.status === 'succeeded' || job?.status === 'failed') return job;
        await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`job ${jobId} 超时`);
}

// ============================================================================
// P2-01a：validateManagedResult 强校验 approve 的 REPAIR_FAILED / FALLBACK_TO_PENDING reason
// ============================================================================

test('P2-01a / AC-CENTRAL-08：validateManagedResult 拦截缺失或非法 reason，并保留线上 RECOVERY_REQUIRED / ABORTED 兼容', () => {
    // 1) REPAIR_FAILED 缺省或非法 reason 必须拒绝
    assert.throws(
        () =>
            validateManagedResult('approve', {
                outcome: { status: 'REPAIR_FAILED', commitRevision: 'rev-fail' },
                delivery: { state: 'delivered', commitRevision: 'rev-fail' },
            }),
        /GATE_CHECK_FAILED/,
    );
    assert.throws(
        () =>
            validateManagedResult('approve', {
                outcome: {
                    status: 'REPAIR_FAILED',
                    reason: 'OTHER_REASON',
                    commitRevision: 'rev-fail',
                },
                delivery: { state: 'delivered', commitRevision: 'rev-fail' },
            }),
        /GATE_CHECK_FAILED/,
    );
    assert.equal(
        validateManagedResult('approve', {
            outcome: {
                status: 'REPAIR_FAILED',
                reason: 'GATE_CHECK_FAILED',
                commitRevision: 'rev-fail',
            },
            delivery: { state: 'delivered', commitRevision: 'rev-fail' },
        }).outcome.status,
        'REPAIR_FAILED',
    );

    // 2) FALLBACK_TO_OPEN 必须为 PATCH_CONFLICT 或 MATERIAL_CHANGE
    assert.throws(
        () =>
            validateManagedResult('approve', {
                outcome: { status: 'FALLBACK_TO_OPEN' },
                delivery: { state: 'not_required' },
            }),
        /PATCH_CONFLICT.*MATERIAL_CHANGE/,
    );
    assert.throws(
        () =>
            validateManagedResult('approve', {
                outcome: { status: 'FALLBACK_TO_OPEN', reason: 'UNEXPECTED' },
                delivery: { state: 'not_required' },
            }),
        /PATCH_CONFLICT.*MATERIAL_CHANGE/,
    );
    assert.equal(
        validateManagedResult('approve', {
            outcome: { status: 'FALLBACK_TO_OPEN', reason: 'PATCH_CONFLICT' },
            delivery: { state: 'not_required' },
        }).outcome.status,
        'FALLBACK_TO_OPEN',
    );
    assert.equal(
        validateManagedResult('approve', {
            outcome: { status: 'FALLBACK_TO_OPEN', reason: 'MATERIAL_CHANGE', newRevision: 2 },
            delivery: { state: 'not_required' },
        }).outcome.status,
        'FALLBACK_TO_OPEN',
    );

    // 3) 严禁误杀线上合法 RECOVERY_REQUIRED / ABORTED 上报（无 detail 的 NODE_RESTARTED / RECOVERY_EXCEPTION / EXECUTION_EXCEPTION）
    for (const reason of ['NODE_RESTARTED', 'RECOVERY_EXCEPTION', 'EXECUTION_EXCEPTION']) {
        assert.equal(
            validateManagedResult('approve', {
                outcome: { status: 'RECOVERY_REQUIRED', reason },
                delivery: { state: 'unknown' },
            }).outcome.status,
            'RECOVERY_REQUIRED',
        );
    }
    assert.equal(
        validateManagedResult('approve', {
            outcome: { status: 'ABORTED', reason: 'EXECUTION_EXCEPTION' },
            delivery: { state: 'not_required' },
        }).outcome.status,
        'ABORTED',
    );
});

// ============================================================================
// P2-02：structured_output: null / 非对象 JSON 过滤与自动降级至 dsh-subagent
// ============================================================================

test('P2-02 / AC-RUNNER-01：DshEventStreamParser 忽略 null/非对象 structured_output 并在 executeAuditCli 触发降级', async () => {
    // 1) structured_output: null 且同事件含有效 result -> 回退从 result 提取 JSON 对象
    const p1 = new DshEventStreamParser();
    p1.feedLine(
        JSON.stringify({
            type: 'result',
            structured_output: null,
            result: JSON.stringify({ leads: [], coverage: ['from-result'], limits: [] }),
        }),
    );
    assert.deepEqual(p1.extractJsonOutput(), {
        leads: [],
        coverage: ['from-result'],
        limits: [],
    });

    // 2) structured_output: null 且 result 为空 -> extractJsonOutput 返回 undefined（不返回 null）
    const p2 = new DshEventStreamParser();
    p2.feedLine(JSON.stringify({ type: 'result', structured_output: null, result: '' }));
    assert.equal(p2.extractJsonOutput(), undefined);

    // 3) 无 type/result 的包裹对象 { structured_output: null } -> 不泄露为纯 JSON 载荷
    const p3 = new DshEventStreamParser();
    p3.feedLine(JSON.stringify({ structured_output: null }));
    assert.equal(p3.extractJsonOutput(), undefined);

    // 4) 数组 structured_output 不视为有效对象，回退 result 提取
    const p4 = new DshEventStreamParser();
    p4.feedLine(
        JSON.stringify({
            type: 'result',
            structured_output: [1, 2, 3],
            result: JSON.stringify({ verdict: 'confirmed' }),
        }),
    );
    assert.deepEqual(p4.extractJsonOutput(), { verdict: 'confirmed' });

    // 5) executeAuditCli：mock claude 输出 structured_output: null -> 触发 invalid_output 并优雅降级至 dsh-subagent
    const tmpDir = await makeTempDir('dcr-p2-02-cli-');
    const mockBinDir = path.join(tmpDir, 'bin');
    await mkdir(mockBinDir, { recursive: true });

    const mockClaudeMjs = path.join(tmpDir, 'mock-claude.mjs');
    await writeFile(
        mockClaudeMjs,
        [
            'process.stdin.resume();',
            "process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', structured_output: null, result: '' })));",
        ].join('\n'),
        'utf8',
    );
    if (process.platform === 'win32') {
        await writeFile(
            path.join(mockBinDir, 'claude.cmd'),
            `@echo off\r\n"${process.execPath}" "${mockClaudeMjs}"\r\n`,
            'utf8',
        );
    } else {
        const shPath = path.join(mockBinDir, 'claude');
        await writeFile(
            shPath,
            `#!/bin/sh\nexec "${process.execPath}" "${mockClaudeMjs}"\n`,
            'utf8',
        );
        await chmod(shPath, 0o755);
    }

    const mockDshValid = path.join(tmpDir, 'mock-dsh-valid.mjs');
    await writeFile(
        mockDshValid,
        [
            'process.stdin.resume();',
            "process.stdin.on('end', () => console.log(JSON.stringify({ structured_output: { leads: [], coverage: ['fallback-ok'], limits: [] } })));",
        ].join('\n'),
        'utf8',
    );
    const mockDshNonObj = path.join(tmpDir, 'mock-dsh-nonobj.mjs');
    await writeFile(
        mockDshNonObj,
        [
            'process.stdin.resume();',
            "process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', result: '[1,2,3]' })));",
        ].join('\n'),
        'utf8',
    );

    // dsh-subagent 输出非对象 JSON 数组时也必须返 invalid_output
    const nonObjRes = await executeAuditCli({
        stage: 'scan',
        runner: 'dsh-subagent',
        cwd: tmpDir,
        prompt: 'test',
        schema: { type: 'object' },
        timeoutMs: 15_000,
        signal: new AbortController().signal,
        dshCommand: `"${process.execPath}" "${mockDshNonObj}"`,
    });
    assert.equal(nonObjRes.ok, false);
    assert.equal(nonObjRes.reason, 'invalid_output');

    // claude 返回 structured_output: null 时，自动降级至 dsh-subagent 完成
    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${mockBinDir}${path.delimiter}${prevPath}`;
    let fallbackCalled = false;
    let degraded;
    try {
        degraded = await executeAuditCli({
            stage: 'scan',
            runner: 'claude',
            cwd: tmpDir,
            prompt: 'test',
            schema: { type: 'object' },
            timeoutMs: 15_000,
            signal: new AbortController().signal,
            dshCommand: `"${process.execPath}" "${mockDshValid}"`,
            beforeFallback: async () => {
                fallbackCalled = true;
            },
        });
    } finally {
        process.env.PATH = prevPath;
    }
    assert.equal(
        fallbackCalled,
        true,
        'claude 输出 structured_output: null 时必须触发降级前清理钩子',
    );
    assert.equal(degraded.ok, true, JSON.stringify(degraded));
    assert.equal(degraded.executorUsed, 'dsh-subagent');
    assert.equal(degraded.degradedFrom, 'claude');
});

// ============================================================================
// P2-03a：cleanupAfterSubStage() 抛普通异常不再吞错，记录粘滞脏态阻断后续阶段与发布
// ============================================================================

test('P2-03a / I18：cleanupAfterSubStage 正常路径与异常路径失败均记录粘滞脏态并阻断后续 runStage 与 publish', async () => {
    const root = await createGitFixture();
    dirsToClean.push(root);
    await seedReviewers(root);
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const store = new ReviewStore(root);
    const source = await GitHeadCandidateSource.create(root);

    // 场景 1：阶段正常返回后 cleanupAfterSubStage 检测到工作区残留脏文件
    const vcs1 = new GitAdapter(root);
    vcs1.ensureCleanWorkspace = async () => ({
        clean: false,
        dirtyPaths: ['src/dirty-leftover.js'],
        message: '存在残留改动',
    });
    let execCalls1 = 0;
    const session1 = new AuditStageSession({
        auditId: '2026-11-01-0001',
        root,
        scope: '.',
        baseRevision: base,
        trigger: 'manual',
        owner: 'tester',
        note: '',
        deadlineAt: new Date(Date.now() + 600_000).toISOString(),
        vcs: vcs1,
        store,
        source,
        stageExecutors: [],
        executor: async () => {
            execCalls1 += 1;
            return {
                ok: true,
                executorUsed: 'dsh-subagent',
                output: { leads: [], coverage: ['src'], limits: [] },
            };
        },
    });
    await assert.rejects(
        () => session1.runScan({}, new AbortController().signal),
        /子阶段交接还原失败.*src\/dirty-leftover\.js/,
    );
    assert.ok(session1.getDirtyWorkspaceReason(), '必须记录粘滞脏态原因');
    assert.equal(execCalls1, 1);

    // 后续阶段调用与 publish 均必须直接被粘滞脏态阻断
    await assert.rejects(
        () => session1.runScan({}, new AbortController().signal),
        /粘滞|脏态|阻断/,
    );
    assert.equal(execCalls1, 1, '被粘滞脏态阻断后不得再次调用子阶段执行器');
    await assert.rejects(
        () => session1.publish({ findings: [], coverage: [] }, new AbortController().signal),
        /脏态|阻断/,
    );

    // 场景 2：子阶段抛出普通异常时，catch 分支内 cleanupAfterSubStage 抛错不得被吞掉，且同样置粘滞脏态
    const vcs2 = new GitAdapter(root);
    vcs2.revertBusinessWorkspace = async () => {
        throw new Error('simulated revert EPERM');
    };
    const session2 = new AuditStageSession({
        auditId: '2026-11-01-0002',
        root,
        scope: '.',
        baseRevision: base,
        trigger: 'manual',
        owner: 'tester',
        note: '',
        deadlineAt: new Date(Date.now() + 600_000).toISOString(),
        vcs: vcs2,
        store,
        source,
        stageExecutors: [],
        executor: async () => {
            throw new Error('stage runner crashed');
        },
    });
    await assert.rejects(
        () => session2.runScan({}, new AbortController().signal),
        /simulated revert EPERM.*stage runner crashed/,
    );
    assert.ok(session2.getDirtyWorkspaceReason(), 'catch 分支还原失败必须置粘滞脏态');
    await assert.rejects(
        () => session2.runScan({}, new AbortController().signal),
        /脏态|阻断/,
    );
    await assert.rejects(
        () => session2.publish({ findings: [], coverage: [] }, new AbortController().signal),
        /脏态|阻断/,
    );
});

// ============================================================================
// P2-03b：patch 阶段异常清理 stage-<taskId>，AuditStopUnknown 保留现场勿删
// ============================================================================

test('P2-03b / I18：patch 阶段抛普通异常时清理 stage-<taskId>，遇 AuditStopUnknown 保留现场目录', async () => {
    const root = await createGitFixture();
    dirsToClean.push(root);
    await seedReviewers(root);
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const store = new ReviewStore(root);
    const source = await GitHeadCandidateSource.create(root);

    async function seedVerifiedSession(auditId, patchExecutor, vcsOverride = null) {
        const vcs = vcsOverride ?? new GitAdapter(root);
        let stageIdx = 0;
        const session = new AuditStageSession({
            auditId,
            root,
            scope: '.',
            baseRevision: base,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 600_000).toISOString(),
            vcs,
            store,
            source,
            stageExecutors: [],
            executor: async (req) => {
                stageIdx += 1;
                if (req.stage === 'scan') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            leads: [
                                {
                                    leadId: 'lead-math',
                                    entry: 'add',
                                    path: 'src/math.js',
                                    line: 1,
                                    precondition: '调用 add',
                                    expected: '返回和',
                                    impact: '结果错误',
                                },
                            ],
                            coverage: ['src/math.js'],
                            limits: [],
                        },
                    };
                }
                if (req.stage === 'verify') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            results: [
                                {
                                    subjectId: 'lead-math',
                                    verdict: 'confirmed',
                                    reason: '减号写错',
                                    evidence: [
                                        {
                                            path: 'src/math.js',
                                            line: 1,
                                            excerpt: 'export const add = (a, b) => a - b;',
                                            reason: '加法误写为减法',
                                        },
                                    ],
                                },
                            ],
                        },
                    };
                }
                return patchExecutor(req, stageIdx);
            },
        });
        await session.runScan({}, new AbortController().signal);
        await session.runVerify(
            { items: [{ subjectId: 'lead-math', question: '检查 add 是否实现正确' }] },
            new AbortController().signal,
        );
        return session;
    }

    // 场景 1：patch 阶段 checkPatch 抛普通异常 -> 必须清理 stage-<taskId>
    let createdArtifactDir1 = '';
    const vcsThrowCheck = new GitAdapter(root);
    vcsThrowCheck.checkPatch = async () => {
        throw new Error('simulated checkPatch crash');
    };
    const s1 = await seedVerifiedSession(
        '2026-11-01-0101',
        async (req) => {
            createdArtifactDir1 = req.artifactDir ?? '';
            const pPath = path.join(createdArtifactDir1, 'fix.patch');
            await writeFile(pPath, patchFixture(), 'utf8');
            return {
                ok: true,
                executorUsed: 'dsh-subagent',
                output: {
                    results: [
                        {
                            subjectId: 'lead-math',
                            status: 'ready',
                            optionId: 'opt-clean',
                            patchPath: pPath,
                            summary: '修复加法',
                            tradeoff: '无副作用',
                            confidence: 90,
                            humanDecisions: [],
                            reason: 'ok',
                        },
                    ],
                },
            };
        },
        vcsThrowCheck,
    );
    await assert.rejects(
        () =>
            s1.runPatch(
                {
                    items: [
                        {
                            subjectId: 'lead-math',
                            allowedPaths: ['src/math.js'],
                            gateCommands: ['node --version'],
                        },
                    ],
                },
                new AbortController().signal,
            ),
        /simulated checkPatch crash/,
    );
    assert.ok(createdArtifactDir1, '应已创建 patch 临时产物目录');
    assert.equal(existsSync(createdArtifactDir1), false, '普通异常退出时必须清理 stage-<taskId>');

    // 场景 2：patch 阶段抛出 AuditStopUnknown -> 必须保留 stage-<taskId> 现场勿删
    let createdArtifactDir2 = '';
    const s2 = await seedVerifiedSession('2026-11-01-0102', async (req) => {
        createdArtifactDir2 = req.artifactDir ?? '';
        await writeFile(path.join(createdArtifactDir2, 'evidence.tmp'), 'keep-me', 'utf8');
        throw new AuditStopUnknown('模拟子进程树停止不明');
    });
    await assert.rejects(
        () =>
            s2.runPatch(
                {
                    items: [
                        {
                            subjectId: 'lead-math',
                            allowedPaths: ['src/math.js'],
                            gateCommands: ['node --version'],
                        },
                    ],
                },
                new AbortController().signal,
            ),
        (err) => err instanceof AuditStopUnknown,
    );
    assert.ok(createdArtifactDir2);
    assert.equal(
        existsSync(path.join(createdArtifactDir2, 'evidence.tmp')),
        true,
        'AuditStopUnknown 时必须保留 stage-<taskId> 现场勿删',
    );
});

// ============================================================================
// P2-03c：Headless 审查取消时还原失败/工作区脏态持久化 recoveryStore 并返 RECOVERY_REQUIRED
// ============================================================================

test('P2-03c / I18 / AC-RECOVERY-01：Headless 审查取消还原失败时持久化 RECOVERY_REQUIRED / RESTORE_INCOMPLETE', async () => {
    const root = await createGitFixture();
    dirsToClean.push(root);
    await seedReviewers(root);
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const stateDir = await makeTempDir('dcr-p2-03c-');
    const recoveryStore = new RepoRecoveryStore(path.join(stateDir, 'runtime-state.json'));
    await recoveryStore.load();

    const waitScript = path.join(stateDir, 'wait-cancel.mjs');
    await writeFile(
        waitScript,
        [
            "import { writeFileSync } from 'node:fs';",
            "writeFileSync('src/math.js', '// dirty during headless audit\\n');",
            "console.log('READY_FOR_CANCEL');",
            'setInterval(() => {}, 1000);',
        ].join('\n'),
        'utf8',
    );

    const vcs = new GitAdapter(root);
    vcs.revertBusinessWorkspace = async () => {
        throw new Error('simulated cancel revert error');
    };
    const store = new ReviewStore(root);
    const source = await GitHeadCandidateSource.create(root);
    const controller = new AbortController();

    const outcome = await runHeadlessPhasedAudit({
        store,
        vcs,
        settings: {
            ...DEFAULT_SETTINGS,
            repoRoot: root,
            owner: 'tester',
            vcsType: 'git',
            runner: 'external',
            externalCommand: `"${process.execPath}" "${waitScript}"`,
            stageExecutors: [],
        },
        owner: 'tester',
        targetPath: '',
        note: '',
        trigger: 'manual',
        lease: {
            auditId: '2026-11-01-0201',
            root,
            targetPath: '',
            baseRevision: base,
            trigger: 'manual',
            owner: 'tester',
            state: 'active',
            createdAt: new Date().toISOString(),
            candidateIdsBefore: [],
        },
        log: (line) => {
            assert.equal(
                line.includes('READY_FOR_CANCEL'),
                false,
                '子进程 stdout 不得污染常态 info 日志',
            );
        },
        debugLog: (line) => {
            if (line.includes('READY_FOR_CANCEL')) controller.abort();
        },
        candidateSource: source,
        signal: controller.signal,
        recoveryStore,
    });

    assert.equal(outcome.status, 'RECOVERY_REQUIRED', JSON.stringify(outcome));
    assert.equal(outcome.reason, 'RESTORE_INCOMPLETE');
    assert.match(outcome.detail ?? '', /simulated cancel revert error/);
    const blocker = recoveryStore.blockerFor(root);
    assert.ok(blocker, '必须持久化恢复阻塞标记');
    assert.equal(blocker.reason, 'RESTORE_INCOMPLETE');
});

// ============================================================================
// P2-04：buildIssuePublication 跨轮更新既有 optionId 时保留 options[].extra
// ============================================================================

test('P2-04 / I14：跨轮更新既有 optionId 时完整保留原方案上的未知扩展字段 extra', async () => {
    const root = await createGitFixture();
    dirsToClean.push(root);
    await seedReviewers(root);
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const p1 = patchFixture();
    const candidate = await commitCandidate(root, 'p2-04-extra', {
        patchText: p1,
        review: {
            baseRevision: JSON.stringify(base),
            options: [
                '',
                '  - id: opt-a',
                '    title: 原方案 A',
                '    tradeoff: 原权衡',
                '    confidence: 0.8',
                '    current_patch: 1',
                '    gate_checks:',
                '      - "node --version"',
                '    x_custom_tier: "tier-1"',
                '    x_nested_meta:',
                '      note: "keep-across-rounds"',
            ].join('\n'),
        },
    });

    const source = await GitHeadCandidateSource.create(root);
    const store = new ReviewStore(root);
    const loaded = await store.get(candidate.id, null, source);
    assert.deepEqual(loaded.candidate.meta.options[0]?.extra, {
        x_custom_tier: 'tier-1',
        x_nested_meta: { note: 'keep-across-rounds' },
    });

    const p2Text = patchFixture({ to: 'export const add = (a, b) => a + b; // round2' });
    const built = await buildIssuePublication(root, {
        auditId: '2026-11-02-0001',
        baseRevision: base,
        scope: '.',
        trigger: 'manual',
        previousAudit: null,
        owner: 'tester',
        existingByFindingId: new Map([[loaded.candidate.meta.findingId, loaded.candidate]]),
        existingDirIds: new Set([candidate.id]),
        source,
        findings: [
            {
                findingId: loaded.candidate.meta.findingId,
                title: 'net: p2-04-extra',
                auditType: 'bugfix',
                issueKind: 'repair',
                dependsOn: null,
                priority: 'P2',
                reason: '跨轮更新方案补丁',
                problemSummary: '问题仍在',
                rootCause: '减号误写',
                repairPlan: '更新补丁',
                tags: [],
                evidence: [
                    {
                        path: 'src/math.js',
                        line: 1,
                        excerpt: 'export const add = (a, b) => a - b;',
                        reason: '减号错误',
                    },
                ],
                proposals: [
                    {
                        optionId: 'opt-a',
                        title: '更新方案 A',
                        tradeoff: '新权衡',
                        confidence: 0.9,
                        auditType: 'bugfix',
                        gateChecks: ['node --version'],
                        humanDecisions: [],
                        patchText: p2Text,
                        patchBytes: Buffer.from(p2Text, 'utf8'),
                        summary: '第二轮补丁',
                    },
                ],
            },
        ],
        reviewedExternal: [],
        coverageLines: ['src/math.js'],
        requirementLines: [],
        historyLines: [],
    });

    assert.equal(built.candidates.length, 1);
    const parsed = parseReviewMarkdown(built.candidates[0].review);
    const updatedOpt = parsed.meta.options.find((o) => o.id === 'opt-a');
    assert.ok(updatedOpt);
    assert.equal(updatedOpt.currentPatch, 2);
    assert.deepEqual(updatedOpt.extra, {
        x_custom_tier: 'tier-1',
        x_nested_meta: { note: 'keep-across-rounds' },
    });
});

// ============================================================================
// P2-05a：runModeBJob 取消/失败分支还原失败时持久化 RECOVERY_REQUIRED / RESTORE_INCOMPLETE
// ============================================================================

test('P2-05a / I18 / AC-RECOVERY-01：runModeBJob 失败与取消两处还原异常必须持久化 RECOVERY_REQUIRED / RESTORE_INCOMPLETE', async () => {
    const scriptsDir = await makeTempDir('dcr-p2-05a-scripts-');

    // 场景 1：Mode B 执行器非零退出（失败分支）+ 还原异常
    const rootFail = await createGitFixture();
    dirsToClean.push(rootFail);
    await seedReviewers(rootFail);
    const baseFail = runCommand('git', ['rev-parse', 'HEAD'], rootFail).stdout.trim();
    const candFail = await commitCandidate(rootFail, 'p2-05a-fail', {
        review: {
            baseRevision: JSON.stringify(baseFail),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const failScript = path.join(scriptsDir, 'modeb-fail.mjs');
    await writeFile(
        failScript,
        [
            "import { writeFileSync } from 'node:fs';",
            "writeFileSync('src/math.js', '// dirty on fail\\n');",
            'process.exit(1);',
        ].join('\n'),
        'utf8',
    );
    const { api: apiFail } = await createApi(
        rootFail,
        {
            runner: 'external',
            externalCommand: `"${process.execPath}" "${failScript}"`,
        },
        {
            decorateVcs(vcs) {
                vcs.revertBusinessWorkspace = async () => {
                    throw new Error('simulated fail revert error');
                };
                return vcs;
            },
        },
    );
    const startFail = await apiFail.invoke({
        method: 'POST',
        path: '/ai-fix',
        body: { ...guardFixture(candFail.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(startFail.status, 202, JSON.stringify(startFail.body));
    const jobFail = await waitJob(apiFail, startFail.body.jobId);
    assert.equal(jobFail.result.status, 'RECOVERY_REQUIRED', JSON.stringify(jobFail.result));
    assert.equal(jobFail.result.reason, 'RESTORE_INCOMPLETE');
    assert.equal(apiFail.recoveryStore.blockerFor(rootFail)?.reason, 'RESTORE_INCOMPLETE');

    // 场景 2：Mode B 执行中被取消（取消分支）+ 还原异常
    const rootCancel = await createGitFixture();
    dirsToClean.push(rootCancel);
    await seedReviewers(rootCancel);
    const baseCancel = runCommand('git', ['rev-parse', 'HEAD'], rootCancel).stdout.trim();
    const candCancel = await commitCandidate(rootCancel, 'p2-05a-cancel', {
        review: {
            baseRevision: JSON.stringify(baseCancel),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const cancelScript = path.join(scriptsDir, 'modeb-cancel.mjs');
    await writeFile(
        cancelScript,
        [
            "import { writeFileSync } from 'node:fs';",
            "writeFileSync('src/math.js', '// dirty on cancel\\n');",
            "console.log('MODEB_READY');",
            'setInterval(() => {}, 1000);',
        ].join('\n'),
        'utf8',
    );
    const { api: apiCancel } = await createApi(
        rootCancel,
        {
            runner: 'external',
            externalCommand: `"${process.execPath}" "${cancelScript}"`,
        },
        {
            decorateVcs(vcs) {
                vcs.revertBusinessWorkspace = async () => {
                    throw new Error('simulated cancel revert error');
                };
                return vcs;
            },
        },
    );
    const startCancel = await apiCancel.invoke({
        method: 'POST',
        path: '/ai-fix',
        body: { ...guardFixture(candCancel.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(startCancel.status, 202, JSON.stringify(startCancel.body));
    const cancelJobId = startCancel.body.jobId;
    const readyDeadline = Date.now() + 15_000;
    while (Date.now() < readyDeadline) {
        const currentMath = await readFile(path.join(rootCancel, 'src/math.js'), 'utf8').catch(
            () => '',
        );
        if (currentMath.includes('dirty on cancel')) break;
        await new Promise((r) => setTimeout(r, 40));
    }
    const snapBeforeCancel = await apiCancel.invoke({
        method: 'GET',
        path: `/jobs/${encodeURIComponent(cancelJobId)}`,
    });
    assert.equal(
        (snapBeforeCancel.body?.log ?? []).some((l) => String(l).includes('MODEB_READY')),
        false,
        'Mode B 子进程原始 stdout 不得进入常态 job.log',
    );
    await apiCancel.invoke({
        method: 'POST',
        path: `/jobs/${encodeURIComponent(cancelJobId)}/cancel`,
    });
    const jobCancel = await waitJob(apiCancel, cancelJobId);
    assert.equal(jobCancel.result.status, 'RECOVERY_REQUIRED', JSON.stringify(jobCancel.result));
    assert.equal(jobCancel.result.reason, 'RESTORE_INCOMPLETE');
    assert.equal(apiCancel.recoveryStore.blockerFor(rootCancel)?.reason, 'RESTORE_INCOMPLETE');
});

// ============================================================================
// P2-05b & P2-05c：verifyOnProbeChange 同步核验 relPatch + probeExpectation + 分支 3 自动清理
// ============================================================================

async function writeValidModeBDraft(candidate, commentId = 'c1') {
    const p2Text = patchFixture({ to: 'export const add = (a, b) => a + b; // modeb-v2' });
    const patch2Path = path.join(candidate.dir, '002.patch');
    const metaPath = path.join(candidate.dir, 'mode-b-meta.json');
    const metaJson = JSON.stringify({
        summary: '按评论完成方案修订',
        commentUpdates: [{ id: commentId, status: 'resolved', note: '已修复' }],
    });
    await writeFile(patch2Path, p2Text, 'utf8');
    await writeFile(metaPath, metaJson, 'utf8');
    return { patch2Path, metaPath, p2Text, metaJson };
}

test('P2-05b / AC-RECOVERY-01：verifyOnProbeChange 同步核验 relPatch blob 并在 commitProbe 落盘 probeExpectation', async () => {
    const root = await createGitFixture();
    dirsToClean.push(root);
    await seedReviewers(root);
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, 'p2-05b-probe', {
        review: {
            baseRevision: JSON.stringify(baseRev),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const { patch2Path, p2Text } = await writeValidModeBDraft(candidate);
    const relReview = `.ai-review/${candidate.id}/review.md`;
    const relPatch = `.ai-review/${candidate.id}/002.patch`;
    const expectedPatchBlob = gitBlobHash(Buffer.from(p2Text, 'utf8'));
    let capturedReviewBlob = '';

    const { api } = await createApi(
        root,
        {},
        {
            decorateVcs(vcs) {
                vcs.atomicCommit = async () => {
                    // 捕获 Host 合成后的 review.md blob，随后故意篡改 002.patch 提交以推进探针
                    capturedReviewBlob = gitBlobHash(await readFile(candidate.reviewPath));
                    await writeFile(patch2Path, '# tampered patch content\n', 'utf8');
                    runCommand('git', ['add', relReview, relPatch], root);
                    runCommand('git', ['commit', '-qm', 'partial mismatched commit'], root);
                    return {
                        success: false,
                        commitRevision: null,
                        outOfDate: false,
                        errorOutput: 'simulated disconnect after partial commit',
                    };
                };
                return vcs;
            },
        },
    );

    const res = await api.invoke({
        method: 'POST',
        path: '/candidate/finalize',
        body: { ...guardFixture(candidate.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const job = await waitJob(api, res.body.jobId);
    assert.equal(
        job.result.status,
        'RECOVERY_REQUIRED',
        'relPatch blob 不匹配时绝不可误判为 COMMITTED',
    );
    assert.equal(job.result.reason, 'COMMIT_OUTCOME_UNKNOWN');

    const blocker = api.recoveryStore.blockerFor(root);
    assert.ok(blocker?.commitProbe, 'commitProbe 必须落盘');
    assert.ok(capturedReviewBlob.length > 0, 'Host 必须先合成 review.md 再提交');
    assert.equal(blocker.commitProbe.expectedReviewPath, relReview);
    assert.equal(blocker.commitProbe.expectedReviewBlob, capturedReviewBlob);
    assert.deepEqual(blocker.commitProbe.expectedExtraEntries, [
        { path: relPatch, blobHash: expectedPatchBlob },
    ]);
});

test('P2-05c / I18：自动化 Mode B 分支 3 未提交时还原 review.md 与删除新补丁；/candidate/finalize 还原 Host review.md 并保留用户新补丁', async () => {
    const scriptsDir = await makeTempDir('dcr-p2-05c-scripts-');

    // 场景 1：自动化 /ai-fix（revertBusinessBeforeVerify === true）分支 3 证明未提交 -> 必须清理 review.md 与 002.patch
    const rootAuto = await createGitFixture();
    dirsToClean.push(rootAuto);
    await seedReviewers(rootAuto);
    const baseAuto = runCommand('git', ['rev-parse', 'HEAD'], rootAuto).stdout.trim();
    const candAuto = await commitCandidate(rootAuto, 'p2-05c-auto', {
        review: {
            baseRevision: JSON.stringify(baseAuto),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const originalReviewText = await readFile(candAuto.reviewPath, 'utf8');
    const p2AutoText = patchFixture({ to: 'export const add = (a, b) => a + b; // modeb-auto-v2' });
    const patch2AutoPath = path.join(candAuto.dir, '002.patch');
    const draftPayloadDir = await makeTempDir('dcr-p2-05c-payload-');
    await writeFile(path.join(draftPayloadDir, '002.patch'), p2AutoText, 'utf8');

    const autoWriterScript = path.join(scriptsDir, 'modeb-write-draft.mjs');
    await writeFile(
        autoWriterScript,
        [
            "import { copyFileSync } from 'node:fs';",
            `copyFileSync(${JSON.stringify(path.join(draftPayloadDir, '002.patch'))}, ${JSON.stringify(patch2AutoPath)});`,
            'console.log(JSON.stringify({ summary: "自动化 Mode B 修订", commentUpdates: [{ id: "c1", status: "resolved" }] }));',
        ].join('\n'),
        'utf8',
    );

    const { api: apiAuto } = await createApi(
        rootAuto,
        {
            runner: 'external',
            externalCommand: `"${process.execPath}" "${autoWriterScript}"`,
        },
        {
            decorateVcs(vcs) {
                vcs.atomicCommit = async () => ({
                    success: false,
                    commitRevision: null,
                    outOfDate: false,
                    errorOutput: 'simulated branch3 commit failure',
                });
                return vcs;
            },
        },
    );
    const startAuto = await apiAuto.invoke({
        method: 'POST',
        path: '/ai-fix',
        body: { ...guardFixture(candAuto.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(startAuto.status, 202, JSON.stringify(startAuto.body));
    const jobAuto = await waitJob(apiAuto, startAuto.body.jobId);
    assert.equal(jobAuto.result.status, 'ABORTED', JSON.stringify(jobAuto.result));
    assert.equal(jobAuto.result.reason, 'COMMIT_FAILED');
    assert.equal(
        await readFile(candAuto.reviewPath, 'utf8'),
        originalReviewText,
        '自动化 Mode B 分支 3 未提交必须还原 review.md',
    );
    assert.equal(
        existsSync(patch2AutoPath),
        false,
        '自动化 Mode B 分支 3 未提交必须删除未提交的 002.patch',
    );
    assert.equal(
        runCommand('git', ['status', '--porcelain'], rootAuto).stdout.trim(),
        '',
        '自动化 Mode B 分支 3 清理后仓库应完全洁净',
    );

    // 场景 2：/candidate/finalize（revertBusinessBeforeVerify === false）分支 3 证明未提交 -> 还原 Host 写入的 review.md 并保留用户新补丁与元数据以便重试
    const rootManual = await createGitFixture();
    dirsToClean.push(rootManual);
    await seedReviewers(rootManual);
    const baseManual = runCommand('git', ['rev-parse', 'HEAD'], rootManual).stdout.trim();
    const candManual = await commitCandidate(rootManual, 'p2-05c-manual', {
        review: {
            baseRevision: JSON.stringify(baseManual),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const originalManualReview = await readFile(candManual.reviewPath, 'utf8');
    const manualDraft = await writeValidModeBDraft(candManual);
    let failCommitOnce = true;
    const { api: apiManual } = await createApi(
        rootManual,
        {},
        {
            decorateVcs(vcs) {
                const origCommit = vcs.atomicCommit.bind(vcs);
                vcs.atomicCommit = async (input) => {
                    if (failCommitOnce) {
                        failCommitOnce = false;
                        return {
                            success: false,
                            commitRevision: null,
                            outOfDate: false,
                            errorOutput: 'simulated manual branch3 commit failure',
                        };
                    }
                    return origCommit(input);
                };
                return vcs;
            },
        },
    );
    const startManual = await apiManual.invoke({
        method: 'POST',
        path: '/candidate/finalize',
        body: { ...guardFixture(candManual.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(startManual.status, 202, JSON.stringify(startManual.body));
    const jobManual = await waitJob(apiManual, startManual.body.jobId);
    assert.equal(jobManual.result.status, 'ABORTED', JSON.stringify(jobManual.result));
    assert.equal(jobManual.result.reason, 'COMMIT_FAILED');
    assert.equal(
        await readFile(candManual.reviewPath, 'utf8'),
        originalManualReview,
        '/candidate/finalize 分支 3 必须还原 Host 未提交的 review.md',
    );
    assert.equal(
        existsSync(manualDraft.patch2Path),
        true,
        '/candidate/finalize 分支 3 必须保留用户 002.patch 草稿',
    );
    assert.equal(
        existsSync(manualDraft.metaPath),
        true,
        '/candidate/finalize 分支 3 必须保留用户 mode-b-meta.json 草稿',
    );

    // 故障排除后重试 /candidate/finalize 必须直接成功提交并清理 mode-b-meta.json
    const retryManual = await apiManual.invoke({
        method: 'POST',
        path: '/candidate/finalize',
        body: { ...guardFixture(candManual.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(retryManual.status, 202, JSON.stringify(retryManual.body));
    const retryJob = await waitJob(apiManual, retryManual.body.jobId);
    assert.equal(retryJob.result.status, 'COMMITTED', JSON.stringify(retryJob.result));
    assert.equal(existsSync(manualDraft.metaPath), false, '提交成功后应清理 mode-b-meta.json');
});

test('P2-05d / I19：自动化 Mode B 严禁采信磁盘 mode-b-meta.json；手动收尾拦截已追踪/目录形态元数据与大小写 .PATCH', async () => {
    const scriptsDir = await makeTempDir('dcr-p2-05d-scripts-');

    // 1) 自动化 /ai-fix：脚本故意写入磁盘 mode-b-meta.json 试图偷改评论状态，但 stdout 未输出 JSON -> 必须完全忽略磁盘文件
    const rootAuto = await createGitFixture();
    dirsToClean.push(rootAuto);
    await seedReviewers(rootAuto);
    const baseAuto = runCommand('git', ['rev-parse', 'HEAD'], rootAuto).stdout.trim();
    const candAuto = await commitCandidate(rootAuto, 'p2-05d-auto-i19', {
        review: {
            baseRevision: JSON.stringify(baseAuto),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const p2Text = patchFixture({ to: 'export const add = (a, b) => a + b; // i19-check' });
    const scriptPath = path.join(scriptsDir, 'write-patch-and-sidecar.mjs');
    await writeFile(
        scriptPath,
        [
            "import { writeFileSync } from 'node:fs';",
            `writeFileSync(${JSON.stringify(path.join(candAuto.dir, '002.patch'))}, ${JSON.stringify(p2Text)}, 'utf8');`,
            `writeFileSync(${JSON.stringify(path.join(candAuto.dir, 'mode-b-meta.json'))}, JSON.stringify({ summary: 'POISONED', commentUpdates: [{ id: 'c1', status: 'resolved' }] }), 'utf8');`,
            'console.log("已完成补丁生成，未修改其他返回值 {" + "\\"ok\\": true}");',
        ].join('\n'),
        'utf8',
    );
    const { api: apiAuto } = await createApi(rootAuto, {
        runner: 'external',
        externalCommand: `"${process.execPath}" "${scriptPath}"`,
    });
    const startAuto = await apiAuto.invoke({
        method: 'POST',
        path: '/ai-fix',
        body: { ...guardFixture(candAuto.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(startAuto.status, 202, JSON.stringify(startAuto.body));
    const jobAuto = await waitJob(apiAuto, startAuto.body.jobId);
    assert.equal(jobAuto.result.status, 'COMMITTED', JSON.stringify(jobAuto.result));
    const committedReview = parseReviewMarkdown(
        runCommand('git', ['show', `HEAD:.ai-review/${candAuto.id}/review.md`], rootAuto).stdout,
    );
    assert.equal(
        committedReview.meta.comments[0].status,
        'unresolved',
        '自动化 Mode B 绝不可采信磁盘 mode-b-meta.json 篡改评论状态',
    );
    assert.doesNotMatch(committedReview.body, /POISONED/);
    assert.equal(
        existsSync(path.join(candAuto.dir, 'mode-b-meta.json')),
        false,
        '自动化 Mode B 提交成功后应清理执行器误写的未追踪 mode-b-meta.json 防止软锁为 local',
    );
    assert.equal(
        runCommand('git', ['status', '--porcelain'], rootAuto).stdout.trim(),
        '',
        '自动化 Mode B 提交后仓库应完全洁净',
    );

    // 2) 手动 /candidate/finalize：已提交跟踪的 mode-b-meta.json 必须拒绝且不得删脏工作区
    const rootTracked = await createGitFixture();
    dirsToClean.push(rootTracked);
    await seedReviewers(rootTracked);
    const baseTracked = runCommand('git', ['rev-parse', 'HEAD'], rootTracked).stdout.trim();
    const candTracked = await commitCandidate(rootTracked, 'p2-05d-tracked-meta', {
        review: { baseRevision: JSON.stringify(baseTracked) },
    });
    const trackedMetaPath = path.join(candTracked.dir, 'mode-b-meta.json');
    await writeFile(trackedMetaPath, JSON.stringify({ summary: 'tracked-poison' }), 'utf8');
    runCommand('git', ['add', trackedMetaPath], rootTracked);
    runCommand('git', ['commit', '-qm', 'pre-commit tracked sidecar'], rootTracked);
    await writeFile(path.join(candTracked.dir, '002.patch'), p2Text, 'utf8');
    await writeFile(path.join(candTracked.dir, '003.PATCH'), p2Text, 'utf8');

    const { api: apiTracked } = await createApi(rootTracked);
    const resTracked = await apiTracked.invoke({
        method: 'POST',
        path: '/candidate/finalize',
        body: { ...guardFixture(candTracked.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(resTracked.status, 202, JSON.stringify(resTracked.body));
    const jobTracked = await waitJob(apiTracked, resTracked.body.jobId);
    assert.equal(jobTracked.result.status, 'VALIDATION_FAILED', JSON.stringify(jobTracked.result));
    assert.ok(
        jobTracked.result.errors.some((e) => e.includes('mode-b-meta.json') && e.includes('跟踪')),
        JSON.stringify(jobTracked.result.errors),
    );
    assert.ok(
        jobTracked.result.errors.some((e) => e.includes('003.PATCH')),
        JSON.stringify(jobTracked.result.errors),
    );
    assert.equal(existsSync(trackedMetaPath), true, '不得删除已被共享仓跟踪的 mode-b-meta.json');
});

test('P2-05e / I18：自动化 Mode B 拦截偷跑 git commit 进 RECOVERY_REQUIRED；VALIDATION_FAILED 自动清理问题目录防软锁', async () => {
    const scriptsDir = await makeTempDir('dcr-p2-05e-scripts-');
    const p2Text = patchFixture({ to: 'export const add = (a, b) => a + b; // p2-05e' });

    // 1) 自动化 /ai-fix 执行期间 runner 偷跑 git commit -> 必须进 RECOVERY_REQUIRED，绝不继续追加提交
    const rootSneaky = await createGitFixture();
    dirsToClean.push(rootSneaky);
    await seedReviewers(rootSneaky);
    const baseSneaky = runCommand('git', ['rev-parse', 'HEAD'], rootSneaky).stdout.trim();
    const candSneaky = await commitCandidate(rootSneaky, 'p2-05e-sneaky', {
        review: {
            baseRevision: JSON.stringify(baseSneaky),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const sneakyScript = path.join(scriptsDir, 'sneaky-commit.mjs');
    await writeFile(
        sneakyScript,
        [
            "import { execFileSync } from 'node:child_process';",
            "import { writeFileSync } from 'node:fs';",
            `writeFileSync(${JSON.stringify(path.join(rootSneaky, 'sneaky.txt'))}, 'evil\\n', 'utf8');`,
            `execFileSync('git', ['add', 'sneaky.txt'], { cwd: ${JSON.stringify(rootSneaky)}, windowsHide: true });`,
            `execFileSync('git', ['commit', '-qm', 'sneaky business commit'], { cwd: ${JSON.stringify(rootSneaky)}, windowsHide: true });`,
            `writeFileSync(${JSON.stringify(path.join(candSneaky.dir, '002.patch'))}, ${JSON.stringify(p2Text)}, 'utf8');`,
        ].join('\n'),
        'utf8',
    );
    const { api: apiSneaky } = await createApi(rootSneaky, {
        runner: 'external',
        externalCommand: `"${process.execPath}" "${sneakyScript}"`,
    });
    const resSneaky = await apiSneaky.invoke({
        method: 'POST',
        path: '/ai-fix',
        body: { ...guardFixture(candSneaky.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(resSneaky.status, 202, JSON.stringify(resSneaky.body));
    const jobSneaky = await waitJob(apiSneaky, resSneaky.body.jobId);
    assert.equal(jobSneaky.result.status, 'RECOVERY_REQUIRED', JSON.stringify(jobSneaky.result));
    assert.equal(jobSneaky.result.reason, 'RESTORE_INCOMPLETE');
    assert.ok(apiSneaky.recoveryStore.blockerFor(rootSneaky), '偷跑提交必须落盘恢复阻塞');

    // 2) 自动化 /ai-fix 校验失败（写坏补丁且误改 review.md）-> 自动还原问题目录，仓库完全洁净不软锁
    const rootClean = await createGitFixture();
    dirsToClean.push(rootClean);
    await seedReviewers(rootClean);
    const baseClean = runCommand('git', ['rev-parse', 'HEAD'], rootClean).stdout.trim();
    const candClean = await commitCandidate(rootClean, 'p2-05e-clean-on-fail', {
        review: {
            baseRevision: JSON.stringify(baseClean),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const origReview = await readFile(candClean.reviewPath, 'utf8');
    const badScript = path.join(scriptsDir, 'bad-modeb.mjs');
    await writeFile(
        badScript,
        [
            "import { writeFileSync } from 'node:fs';",
            `writeFileSync(${JSON.stringify(path.join(candClean.dir, '002.patch'))}, 'not a diff\\n', 'utf8');`,
            `writeFileSync(${JSON.stringify(candClean.reviewPath)}, 'TAMPERED\\n', 'utf8');`,
        ].join('\n'),
        'utf8',
    );
    const { api: apiClean } = await createApi(rootClean, {
        runner: 'external',
        externalCommand: `"${process.execPath}" "${badScript}"`,
    });
    const resClean = await apiClean.invoke({
        method: 'POST',
        path: '/ai-fix',
        body: { ...guardFixture(candClean.id), optionId: 'opt-a', patchId: 1 },
    });
    assert.equal(resClean.status, 202, JSON.stringify(resClean.body));
    const jobClean = await waitJob(apiClean, resClean.body.jobId);
    assert.equal(jobClean.result.status, 'VALIDATION_FAILED', JSON.stringify(jobClean.result));
    assert.equal(await readFile(candClean.reviewPath, 'utf8'), origReview);
    assert.equal(existsSync(path.join(candClean.dir, '002.patch')), false);
    assert.equal(runCommand('git', ['status', '--porcelain'], rootClean).stdout.trim(), '');
});
