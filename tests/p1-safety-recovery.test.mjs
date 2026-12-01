import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api.js';
import { RepoLock } from '../packages/dsh-plugin/dist/host/api-context.js';
import { FixSessionRegistry } from '../packages/dsh-plugin/dist/host/api-fix-session.js';
import { AuditLifecycle } from '../packages/dsh-plugin/dist/host/audit-lifecycle.js';
import {
    parseReviewMarkdown,
    serializeReviewMarkdown,
} from '../packages/dsh-plugin/dist/host/frontmatter.js';
import { assertAppendOnlyHistory } from '../packages/dsh-plugin/dist/host/history-guard.js';
import { finalizeIssueAudit } from '../packages/dsh-plugin/dist/host/issue-finalize.js';
import { RepoRecoveryStore } from '../packages/dsh-plugin/dist/host/recovery-store.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/settings.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store.js';
import { createVcs } from '../packages/dsh-plugin/dist/host/vcs.js';
import { createGitFixture, runCommand } from './helpers.mjs';
import {
    commitCandidate,
    guardFixture,
    patchFixture,
    sha256Hex,
    writeCandidate as writeSchemaCandidate,
} from './fixtures/contract.mjs';

const apisToClose = [];
after(async () => {
    await Promise.all(apisToClose.map((api) => api.closeAudit().catch(() => undefined)));
});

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
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-p1-safety-'));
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

function flipWindowsCase(p) {
    const resolved = path.resolve(p);
    if (process.platform !== 'win32') return resolved;
    const drive = resolved.slice(0, 2);
    const flippedDrive = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase();
    const rest = resolved.slice(2);
    const toggledRest = rest.replace(/[a-zA-Z]/, (ch) =>
        ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase(),
    );
    return flippedDrive + toggledRest;
}

function validObservationYaml(auditId, baseRevision) {
    return [
        '',
        `  - audit_id: ${auditId}`,
        `    base_revision: ${JSON.stringify(baseRevision)}`,
        '    at: "2026-11-10T10:00:00Z"',
        '    verdict: confirmed',
        '    reason: "src/math.js 加法误写为减法"',
        '    evidence:',
        '      - path: src/math.js',
        '        line: 1',
        '        excerpt: "export const add = (a, b) => a - b;"',
        '        reason: "函数 add 使用减号"',
    ].join('\n');
}

// ============================================================================
// P1-01：RECOVERY_REQUIRED 下阻断 /audit/release 且 /fix-session/release 禁调 revert
// ============================================================================

test('P1-01 / AC-RECOVERY-01：RECOVERY_REQUIRED 期间阻断 POST /audit/release 且不得破坏待排查业务现场', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    let revertCalls = 0;
    const { api } = await createApi(
        root,
        {},
        {
            decorateVcs(vcs) {
                const origRevert = vcs.revertBusinessWorkspace.bind(vcs);
                vcs.revertBusinessWorkspace = async () => {
                    revertCalls += 1;
                    return origRevert();
                };
                return vcs;
            },
        },
    );

    const manual = await api.invoke({
        method: 'POST',
        path: '/audit/manual',
        body: { targetPath: '', note: '' },
    });
    assert.equal(manual.status, 202);
    const { auditId, jobId } = manual.body;
    await api.invoke({ method: 'POST', path: `/jobs/${jobId}/cancel`, body: {} });
    assert.equal(api.leaseLookup(auditId)?.state, 'releasable');

    // 模拟残留脏现场并进入持久化 RECOVERY_REQUIRED
    await writeFile(path.join(root, 'src', 'math.js'), '// RECOVERY_SCENE_KEEP\n', 'utf8');
    await api.recoveryStore.markRecoveryRequired(root, {
        kind: 'audit',
        reason: 'COMMIT_OUTCOME_UNKNOWN',
        detail: '模拟恢复现场',
    });

    const rel = await api.invoke({
        method: 'POST',
        path: '/audit/release',
        body: { auditId, confirmStopped: true, confirmCommitChecked: true },
    });
    assert.equal(rel.status, 409, JSON.stringify(rel.body));
    assert.equal(rel.body.error.details.status, 'RECOVERY_REQUIRED');
    assert.equal(revertCalls, 0, 'RECOVERY_REQUIRED 期间严禁调用 revertBusinessWorkspace');
    assert.equal(
        await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
        '// RECOVERY_SCENE_KEEP\n',
        '待排查业务现场必须完整保留',
    );
});

test('P1-01 / AC-RECOVERY-01：RECOVERY_REQUIRED 期间 POST /fix-session/release 禁止调用 revertBusinessWorkspace，仅做只读洁净校验', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, 'p1-01-fix-session', {
        review: {
            baseRevision: JSON.stringify(baseRev),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });

    let revertCalls = 0;
    const { api } = await createApi(
        root,
        {},
        {
            createFixSession: async () => ({ sessionId: 'fix-sess-p101' }),
            stopAuditSession: async () => true,
            decorateVcs(vcs) {
                const origRevert = vcs.revertBusinessWorkspace.bind(vcs);
                vcs.revertBusinessWorkspace = async () => {
                    revertCalls += 1;
                    return origRevert();
                };
                return vcs;
            },
        },
    );

    const created = await api.invoke({
        method: 'POST',
        path: '/fix-session',
        body: {
            ...guardFixture(candidate.id),
            optionId: 'opt-a',
            patchId: 1,
        },
    });
    assert.equal(created.status, 202, JSON.stringify(created.body));

    // 写入脏现场并进入 RECOVERY_REQUIRED
    await writeFile(path.join(root, 'src', 'math.js'), '// FIX_SESSION_RECOVERY_SCENE\n', 'utf8');
    await api.recoveryStore.markRecoveryRequired(root, {
        kind: 'commit',
        reason: 'RESTORE_INCOMPLETE',
        detail: '模拟恢复态下的提案会话释放',
    });

    // 脏现场下 /fix-session/release 必须拒绝释放且零次调用 revertBusinessWorkspace
    const blockedRelease = await api.invoke({
        method: 'POST',
        path: '/fix-session/release',
        body: { confirmStopped: true },
    });
    assert.equal(blockedRelease.status, 409, JSON.stringify(blockedRelease.body));
    assert.equal(revertCalls, 0, '恢复态下 /fix-session/release 严禁盲目还原业务工作区');
    assert.equal(
        await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
        '// FIX_SESSION_RECOVERY_SCENE\n',
        '业务现场未被破坏',
    );

    // 人工清理工作区后，仅凭只读洁净校验即可释放占用（依然零次调用 revertBusinessWorkspace）
    runCommand('git', ['checkout', '--', 'src/math.js'], root);
    const okRelease = await api.invoke({
        method: 'POST',
        path: '/fix-session/release',
        body: { confirmStopped: true },
    });
    assert.equal(okRelease.status, 200, JSON.stringify(okRelease.body));
    assert.equal(revertCalls, 0);
});

// ============================================================================
// P1-07：3 处返回/抛出 RECOVERY_REQUIRED 前持久化 markRecoveryRequired
// ============================================================================

test('P1-07a / AC-RECOVERY-01：自动化 Mode B 还原不完整时持久化 RECOVERY_REQUIRED 且重启后持续阻塞写操作', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, 'p1-07-mode-b-restore', {
        review: {
            baseRevision: JSON.stringify(baseRev),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });

    const scriptDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-p107-runner-'));
    const script = path.join(scriptDir, 'dirty-runner.mjs');
    await writeFile(
        script,
        `import { writeFile } from 'node:fs/promises';
import path from 'node:path';
await writeFile(path.join(process.cwd(), 'src', 'math.js'), '// DIRTY_LEFT_BY_MODE_B\\n', 'utf8');
`,
        'utf8',
    );

    const { api, statePath, settings } = await createApi(
        root,
        {
            runner: 'external',
            externalCommand: `"${process.execPath}" "${script}"`,
        },
        {
            decorateVcs(vcs) {
                // 模拟 revertBusinessWorkspace 无法清干净工作区
                vcs.revertBusinessWorkspace = async () => undefined;
                return vcs;
            },
        },
    );

    const started = await api.invoke({
        method: 'POST',
        path: '/ai-fix',
        body: {
            ...guardFixture(candidate.id),
            optionId: 'opt-a',
            patchId: 1,
        },
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const job = await waitJob(api, started.body.jobId);
    assert.equal(job.result.status, 'RECOVERY_REQUIRED', JSON.stringify(job.result));
    assert.equal(job.result.reason, 'RESTORE_INCOMPLETE');
    assert.ok(api.recoveryStore.blockerFor(root), '内存 recoveryStore 必须登记阻塞');

    // 重启新 ReviewApi 实例读取同一持久化文件，仍须阻塞后续写操作
    const restarted = new ReviewApi({
        settings,
        saveSettings: async (next) => next,
        statePath,
    });
    await restarted.init();
    apisToClose.push(restarted);
    assert.equal(restarted.recoveryStore.blockerFor(root)?.reason, 'RESTORE_INCOMPLETE');
    const syncBlocked = await restarted.invoke({ method: 'POST', path: '/sync', body: {} });
    assert.equal(syncBlocked.status, 409);
    assert.equal(syncBlocked.body.error.details.status, 'RECOVERY_REQUIRED');
});

test('P1-07b / AC-RECOVERY-01：/candidate/finalize 会话停止不明时持久化 RECOVERY_REQUIRED 并通过 /health 暴露', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, 'p1-07-finalize-stop', {
        review: {
            baseRevision: JSON.stringify(baseRev),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });

    const { api } = await createApi(
        root,
        {},
        {
            createFixSession: async () => ({ sessionId: 'fix-sess-unstoppable' }),
            stopAuditSession: async () => false,
        },
    );

    const fixStart = await api.invoke({
        method: 'POST',
        path: '/fix-session',
        body: {
            ...guardFixture(candidate.id),
            optionId: 'opt-a',
            patchId: 1,
        },
    });
    assert.equal(fixStart.status, 202, JSON.stringify(fixStart.body));

    const fin = await api.invoke({
        method: 'POST',
        path: '/candidate/finalize',
        body: {
            ...guardFixture(candidate.id),
            optionId: 'opt-a',
            patchId: 1,
        },
    });
    assert.equal(fin.status, 202, JSON.stringify(fin.body));
    const job = await waitJob(api, fin.body.jobId);
    assert.equal(job.result.status, 'RECOVERY_REQUIRED', JSON.stringify(job.result));
    assert.equal(job.result.reason, 'SYNC_STATE_UNKNOWN');

    const blocker = api.recoveryStore.blockerFor(root);
    assert.ok(blocker, '必须持久化 RECOVERY_REQUIRED 标记');
    assert.equal(blocker.reason, 'SYNC_STATE_UNKNOWN');

    const health = await api.invoke({ method: 'GET', path: '/health' });
    assert.equal(health.status, 200);
    assert.equal(health.body.recoveryBlocker?.reason, 'SYNC_STATE_UNKNOWN');
});

test('P1-07c / AC-RECOVERY-01：定时审查同步状态不明抛出 RECOVERY_REQUIRED 前持久化恢复阻塞', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const branch = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
    // 配置本地 bare remote 使 git fetch/merge-base 成功，再在同步后破坏确保洁净检查以触发 uncertain
    const remoteDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-p107-remote-'));
    runCommand('git', ['init', '--bare', '-q'], remoteDir);
    runCommand('git', ['remote', 'add', 'origin', remoteDir], root);
    runCommand('git', ['push', '-q', 'origin', branch], root);

    let cleanChecks = 0;
    const { api } = await createApi(
        root,
        {},
        {
            decorateVcs(vcs) {
                const origClean = vcs.ensureCleanWorkspace.bind(vcs);
                vcs.ensureCleanWorkspace = async () => {
                    cleanChecks += 1;
                    // 第 1 次在 prepareAuditRun 前置检查放行，第 2 次在 syncScheduledAudit 同步后复查模拟状态不可读
                    if (cleanChecks >= 2) throw new Error('simulated post-sync status failure');
                    return origClean();
                };
                return vcs;
            },
        },
    );

    const res = await api.invoke({
        method: 'POST',
        path: '/audit',
        body: { targetPath: '', note: '' },
        actor: {
            userId: 'system',
            reviewIdentity: 'tester',
            scheduledAudit: {
                planId: 'plan-1',
                scheduledAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                target: branch,
                signal: new AbortController().signal,
            },
        },
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error.details.status, 'RECOVERY_REQUIRED');
    assert.equal(res.body.error.details.reason, 'SYNC_STATE_UNKNOWN');
    assert.equal(
        api.recoveryStore.blockerFor(root)?.reason,
        'SYNC_STATE_UNKNOWN',
        '定时审查同步不明必须持久化写入 recoveryStore',
    );
});

// ============================================================================
// P1-08：锁内复查 assertNotBlocked（防 TOCTOU）+ Windows 路径键大小写归一化
// ============================================================================

test('P1-08a / AC-RECOVERY-01：/audit/manual 与 /fix-session 在等待写锁期间进入恢复态时，锁内复查必须阻断穿透', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, 'p1-08-toctou', {
        review: {
            baseRevision: JSON.stringify(baseRev),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 请修订\n    status: unresolved',
        },
    });
    const { api } = await createApi(
        root,
        {},
        {
            createFixSession: async () => ({ sessionId: 'should-not-create' }),
        },
    );

    const lockHeld = Promise.withResolvers();
    const releaseLock = Promise.withResolvers();
    const holder = api.withWriteLock(root, async () => {
        lockHeld.resolve();
        await releaseLock.promise;
        await api.recoveryStore.markRecoveryRequired(root, {
            kind: 'sync',
            reason: 'SYNC_STATE_UNKNOWN',
            detail: '并发同步在锁内进入恢复态',
        });
    });
    await lockHeld.promise;

    // 两个请求在锁外预检时均未被阻塞，随即排队等待 withWriteLock
    const manualPending = api.invoke({
        method: 'POST',
        path: '/audit/manual',
        body: { targetPath: '', note: '' },
    });
    const fixPending = api.invoke({
        method: 'POST',
        path: '/fix-session',
        body: {
            ...guardFixture(candidate.id),
            optionId: 'opt-a',
            patchId: 1,
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseLock.resolve();
    await holder;

    const [manualRes, fixRes] = await Promise.all([manualPending, fixPending]);
    assert.equal(manualRes.status, 409, JSON.stringify(manualRes.body));
    assert.equal(manualRes.body.error.details.status, 'RECOVERY_REQUIRED');
    assert.equal(fixRes.status, 409, JSON.stringify(fixRes.body));
    assert.equal(fixRes.body.error.details.status, 'RECOVERY_REQUIRED');
    assert.equal(api.auditLifecycle.blockingLeaseFor(root), undefined);
    assert.equal(api.fixSessionRegistry.activeFor(root), undefined);
});

test('P1-08b / AC-RECOVERY-01：finalizeIssueAudit 与 /audit/finalize 在执行 revertBusinessWorkspace 前复查恢复阻塞，严禁破坏现场', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-p108-fin-'));
    const recoveryStore = new RepoRecoveryStore(path.join(stateDir, 'recovery.json'));
    await recoveryStore.markRecoveryRequired(root, {
        kind: 'audit',
        reason: 'COMMIT_OUTCOME_UNKNOWN',
        detail: '待核验现场',
    });

    await writeFile(path.join(root, 'src', 'math.js'), '// DO_NOT_REVERT_ME\n', 'utf8');
    let revertCalls = 0;
    const vcs = createVcs('git', root);
    const origRevert = vcs.revertBusinessWorkspace.bind(vcs);
    vcs.revertBusinessWorkspace = async () => {
        revertCalls += 1;
        return origRevert();
    };

    const result = await finalizeIssueAudit(
        {
            store: new ReviewStore(root),
            vcs,
            candidateSource: await GitHeadCandidateSource.create(root),
            recoveryStore,
        },
        {
            auditId: '20261110-100000-blocked',
            baseRevision: baseRev,
            targetPath: '',
            trigger: 'manual',
            beforeIds: new Set(),
            runError: null,
        },
    );
    assert.equal(result.status, 'RECOVERY_REQUIRED');
    assert.equal(result.reason, 'COMMIT_OUTCOME_UNKNOWN');
    assert.equal(revertCalls, 0, '恢复态下 finalizeIssueAudit 严禁调用 revertBusinessWorkspace');
    assert.equal(
        await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
        '// DO_NOT_REVERT_ME\n',
    );
});

test('P1-08c：Windows 路径大小写差异在 RepoLock / AuditLifecycle / FixSessionRegistry / runtimeCache / audit 路由中严格归一化', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const altRoot = flipWindowsCase(root);

    // 1) RepoLock 跨大小写必须严格串行，不可并发穿透
    const lock = new RepoLock();
    const events = [];
    const firstEntered = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    const p1 = lock.withWriteLock(root, async () => {
        events.push('p1-start');
        firstEntered.resolve();
        await releaseFirst.promise;
        events.push('p1-end');
    });
    await firstEntered.promise;
    const p2 = lock.withWriteLock(altRoot, async () => {
        events.push('p2-start');
        events.push('p2-end');
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(events, ['p1-start'], '不同大小写路径必须命中同一写锁队列');
    releaseFirst.resolve();
    await Promise.all([p1, p2]);
    assert.deepEqual(events, ['p1-start', 'p1-end', 'p2-start', 'p2-end']);

    // 2) AuditLifecycle 跨大小写正确识别活动租约
    const lifecycle = new AuditLifecycle({
        load: async () => [],
        save: async () => undefined,
    });
    await lifecycle.create({
        auditId: '20261110-100000-case',
        root,
        targetPath: '',
        trigger: 'manual',
        baseRevision: 'abc',
        owner: 'tester',
        createdAt: new Date().toISOString(),
        candidateIdsBefore: [],
        state: 'active',
    });
    assert.equal(lifecycle.blockingLeaseFor(altRoot)?.auditId, '20261110-100000-case');

    // 3) FixSessionRegistry 跨大小写共享同一占用键
    const regDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-p108-reg-'));
    const registry = new FixSessionRegistry(path.join(regDir, 'state.json'));
    await registry.acquire({
        root,
        candidateId: '2026-11/x',
        optionId: 'opt-a',
        patchId: 1,
        sessionId: 'sess-1',
        owner: 'tester',
        createdAt: new Date().toISOString(),
        state: 'active',
    });
    assert.equal(registry.activeFor(altRoot)?.sessionId, 'sess-1');
    await assert.rejects(
        () =>
            registry.acquire({
                root: altRoot,
                candidateId: '2026-11/y',
                optionId: 'opt-a',
                patchId: 1,
                sessionId: 'sess-2',
                owner: 'tester',
                createdAt: new Date().toISOString(),
                state: 'active',
            }),
        /占用/,
    );

    // 4) ReviewApi 经不同大小写 sessionCwd 共享 runtimeCache 且 /audit/release 不误报 404
    let currentCwd = root;
    const { api } = await createApi(
        root,
        {},
        {
            resolveSessionCwd: () => currentCwd,
        },
    );
    const rt1 = await api.runtimeFor(new URL('http://localhost/health?sessionId=s1'));
    currentCwd = altRoot;
    const rt2 = await api.runtimeFor(new URL('http://localhost/health?sessionId=s1'));
    assert.equal(rt1, rt2, '不同大小写路径应复用同一 runtimeCache 实例');

    currentCwd = root;
    const manual = await api.invoke({
        method: 'POST',
        path: '/audit/manual',
        query: { sessionId: 's1' },
        body: { targetPath: '', note: '' },
    });
    assert.equal(manual.status, 202);
    await api.invoke({ method: 'POST', path: `/jobs/${manual.body.jobId}/cancel`, body: {} });

    // 切换为异大小写 sessionCwd 释放原租约，不得返回 404
    currentCwd = altRoot;
    const released = await api.invoke({
        method: 'POST',
        path: '/audit/release',
        query: { sessionId: 's1' },
        body: { auditId: manual.body.auditId, confirmStopped: true },
    });
    assert.equal(released.status, 200, JSON.stringify(released.body));
});

// ============================================================================
// P1-10：history-guard 禁伪造新增评论、禁跨方案篡改评论状态、禁复活历史旧方案
// ============================================================================

test('P1-10 / I11 / I14：assertAppendOnlyHistory 阻断伪造新增评论、跨方案篡改评论状态与复活旧方案', () => {
    const p1 = patchFixture();
    const p2 = patchFixture({ to: 'export const add = (a, b) => Number(a) + Number(b);' });
    const p3 = patchFixture({ to: 'export const add = (a, b) => a + b + 0;' });
    const oldMeta = {
        schemaVersion: 1,
        findingId: 'p1-10-guard',
        title: 'math: history guard test',
        module: 'math',
        auditType: 'bugfix',
        issueKind: 'repair',
        dependsOn: null,
        priority: 'P1',
        baseRevision: 'base-1',
        createdAt: '2026-11-01T10:00:00Z',
        updatedAt: '2026-11-01T10:00:00Z',
        owner: 'tester',
        tags: [],
        ticket: null,
        status: 'pending',
        targetFiles: ['src/math.js'],
        recordRevision: 1,
        patches: [
            {
                id: 1,
                patch: '001.patch',
                optionId: 'opt-a',
                baseRevision: 'base-1',
                author: 'ai',
                sha256: sha256Hex(p1),
            },
            {
                id: 2,
                patch: '002.patch',
                optionId: 'opt-b',
                baseRevision: 'base-1',
                author: 'ai',
                sha256: sha256Hex(p2),
            },
            {
                id: 3,
                patch: '003.patch',
                optionId: 'opt-legacy',
                baseRevision: 'base-1',
                author: 'ai',
                sha256: sha256Hex(p3),
            },
        ],
        options: [
            {
                id: 'opt-a',
                title: '方案 A',
                tradeoff: '直接修复',
                confidence: 0.9,
                currentPatch: 1,
                gateChecks: ['node --version'],
            },
            {
                id: 'opt-b',
                title: '方案 B',
                tradeoff: '类型转换',
                confidence: 0.85,
                currentPatch: 2,
                gateChecks: ['node --version'],
            },
        ],
        observations: [],
        decisions: [],
        repairAttempts: [],
        comments: [
            {
                id: 'c-gen',
                revision: 1,
                file: '',
                line: 0,
                author: 'tester',
                content: '总体意见',
                status: 'unresolved',
            },
            {
                id: 'c-opt-a',
                revision: 1,
                optionId: 'opt-a',
                patchId: 1,
                file: 'src/math.js',
                line: 1,
                side: 'RIGHT',
                author: 'tester',
                content: '方案 A 行内意见',
                status: 'unresolved',
            },
            {
                id: 'c-opt-b',
                revision: 1,
                optionId: 'opt-b',
                patchId: 2,
                file: 'src/math.js',
                line: 1,
                side: 'RIGHT',
                author: 'tester',
                content: '方案 B 行内意见',
                status: 'unresolved',
            },
        ],
        humanDecisions: [],
        approval: null,
        approvalHistory: [],
        rejection: null,
        commitMessage: 'math: history guard test',
    };

    const cloneNext = () => ({
        ...structuredClone(oldMeta),
        recordRevision: 2,
        updatedAt: '2026-11-01T10:01:00Z',
    });

    // 1) 正例：Mode B 修订 opt-a 时仅更新总体评论与 opt-a 行内评论 status，opt-b 评论与方案保持不变 -> 通过
    const validModeB = cloneNext();
    validModeB.comments[0].status = 'resolved';
    validModeB.comments[1].status = 'resolved';
    assert.deepEqual(
        assertAppendOnlyHistory(oldMeta, validModeB, {
            mode: 'mode_b',
            targetOptionId: 'opt-a',
        }),
        [],
    );

    // 2) 反例：Mode B 与 audit 模式追加伪造人类评论均被拒绝（I14）
    const forgedComment = cloneNext();
    forgedComment.comments.push({
        id: 'c-forged',
        revision: 1,
        file: '',
        line: 0,
        author: 'tester',
        content: 'AI 伪造的 LGTM',
        status: 'resolved',
    });
    for (const mode of ['mode_b', 'audit']) {
        const errs = assertAppendOnlyHistory(oldMeta, forgedComment, {
            mode,
            ...(mode === 'mode_b' ? { targetOptionId: 'opt-a' } : {}),
        });
        assert.ok(
            errs.some((e) => e.includes('伪造') || e.includes('comments')),
            `${mode} 必须拒绝新增伪造评论：${errs.join('；')}`,
        );
    }

    // 3) 反例：Mode B 修订 opt-a 时篡改 opt-b 行内评论 status -> 拒绝（I11）
    const crossOptionStatus = cloneNext();
    crossOptionStatus.comments[2].status = 'resolved';
    const crossErrs = assertAppendOnlyHistory(oldMeta, crossOptionStatus, {
        mode: 'mode_b',
        targetOptionId: 'opt-a',
    });
    assert.ok(
        crossErrs.some((e) => e.includes('c-opt-b')),
        `Mode B 不得篡改非目标方案评论状态：${crossErrs.join('；')}`,
    );

    // 4) 反例：Mode B 复活历史旧方案 opt-legacy（newMeta.options.length !== oldMeta.options.length）-> 拒绝
    const resurrected = cloneNext();
    resurrected.options.push({
        id: 'opt-legacy',
        title: '复活旧方案',
        tradeoff: '非法复活',
        confidence: 0.7,
        currentPatch: 3,
        gateChecks: ['node --version'],
    });
    const resErrs = assertAppendOnlyHistory(oldMeta, resurrected, {
        mode: 'mode_b',
        targetOptionId: 'opt-a',
    });
    assert.ok(
        resErrs.some((e) => e.includes('options[]') || e.includes('opt-legacy')),
        `Mode B 必须拒绝复活旧方案：${resErrs.join('；')}`,
    );
});

test('P1-10 / I11 / I14：端到端 /candidate/finalize 拦截伪造新增评论与跨方案篡改评论状态', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const p1 = patchFixture();
    const p2 = patchFixture({ to: 'export const add = (a, b) => Number(a) + Number(b);' });
    const dir = path.join(root, '.ai-review', '2026-11', 'p1-10-e2e');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, '001.patch'), p1, 'utf8');
    await writeFile(path.join(dir, '002.patch'), p2, 'utf8');
    const initialMeta = {
        schemaVersion: 1,
        findingId: 'p1-10-e2e',
        title: 'math: e2e comment guard',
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
        status: 'pending',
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
                tradeoff: '直接修复',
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
        comments: [
            {
                id: 'c-a',
                revision: 1,
                optionId: 'opt-a',
                patchId: 1,
                file: 'src/math.js',
                line: 1,
                side: 'RIGHT',
                author: 'tester',
                content: '改一下 A',
                status: 'unresolved',
            },
            {
                id: 'c-b',
                revision: 1,
                optionId: 'opt-b',
                patchId: 2,
                file: 'src/math.js',
                line: 1,
                side: 'RIGHT',
                author: 'tester',
                content: '改一下 B',
                status: 'unresolved',
            },
        ],
        humanDecisions: [],
        approval: null,
        approvalHistory: [],
        rejection: null,
        commitMessage: 'math: e2e comment guard',
    };
    const body = '# 问题与影响\n测试\n\n# 需人工判断项\n- 无\n';
    await writeFile(
        path.join(dir, 'review.md'),
        serializeReviewMarkdown(initialMeta, body),
        'utf8',
    );
    runCommand('git', ['add', '-A', '.ai-review'], root);
    runCommand('git', ['commit', '-qm', 'seed two options with comments'], root);
    const headBefore = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

    // 模拟外部 Mode B 修订 opt-a 时追加补丁 003.patch，但偷偷把 opt-b 的评论 c-b 标为 resolved 并伪造一条新评论
    const p3 = patchFixture({ to: 'export const add = (a, b) => a + b; // v3' });
    await writeFile(path.join(dir, '003.patch'), p3, 'utf8');
    const tamperedMeta = structuredClone(initialMeta);
    tamperedMeta.recordRevision = 2;
    tamperedMeta.updatedAt = '2026-11-01T10:05:00Z';
    tamperedMeta.patches.push({
        id: 3,
        patch: '003.patch',
        optionId: 'opt-a',
        baseRevision: baseRev,
        author: 'ai',
        sha256: sha256Hex(p3),
    });
    tamperedMeta.options[0].currentPatch = 3;
    tamperedMeta.comments[0].status = 'resolved';
    tamperedMeta.comments[1].status = 'resolved';
    tamperedMeta.comments.push({
        id: 'c-fake',
        revision: 1,
        file: '',
        line: 0,
        author: 'tester',
        content: '伪造批准评论',
        status: 'resolved',
    });
    await writeFile(
        path.join(dir, 'review.md'),
        serializeReviewMarkdown(tamperedMeta, body),
        'utf8',
    );

    const { api } = await createApi(root);
    const res = await api.invoke({
        method: 'POST',
        path: '/candidate/finalize',
        body: {
            id: '2026-11/p1-10-e2e',
            expectedRevision: 1,
            expectedOwner: 'tester',
            expectedUpdatedAt: initialMeta.updatedAt,
            optionId: 'opt-a',
            patchId: 1,
        },
    });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const job = await waitJob(api, res.body.jobId);
    assert.equal(job.result.status, 'VALIDATION_FAILED', JSON.stringify(job.result));
    assert.ok(
        job.result.errors.some((e) => e.includes('c-b')),
        JSON.stringify(job.result.errors),
    );
    assert.ok(
        job.result.errors.some((e) => e.includes('伪造') || e.includes('comments')),
        JSON.stringify(job.result.errors),
    );
    assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), headBefore);
});

// ============================================================================
// P1-11：手动收尾（无 stageSeal）禁止空观察/空证据绕过 scopeCovers 与基线核验
// ============================================================================

test('P1-11 / I15：手动收尾拒绝 observations=[] 或仅 unverified+空证据的新建 repair/confirm 问题，放行带真实基线证据及 deferred 问题', async () => {
    const root = await createGitFixture();
    await seedReviewers(root);
    // 在 scope='src' 外创建真实基线文件，确保补丁与 target_files 自身合法，仅由 P1-11 拦截空观察绕过 scopeCovers
    await mkdir(path.join(root, 'outside'), { recursive: true });
    await writeFile(
        path.join(root, 'outside', 'fake.js'),
        'export const sub = (a, b) => a + b;\n',
        'utf8',
    );
    runCommand('git', ['add', 'outside/fake.js'], root);
    runCommand('git', ['commit', '-qm', 'add outside file'], root);
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const { api } = await createApi(root);

    // 1) 新建 repair 且 observations: [] -> 手动 /audit/finalize 必须 VALIDATION_FAILED 且不提交
    const m1 = await api.invoke({
        method: 'POST',
        path: '/audit/manual',
        body: { targetPath: 'src', note: '' },
    });
    assert.equal(m1.status, 202);
    await writeSchemaCandidate(root, 'p1-11-empty-obs', {
        patchText: patchFixture({
            file: 'outside/fake.js',
            from: 'export const sub = (a, b) => a + b;',
            to: 'export const sub = (a, b) => a - b;',
        }),
        review: {
            baseRevision: baseRev,
            targetFiles: '["outside/fake.js"]',
            observations: '[]',
        },
    });
    const f1 = await api.invoke({
        method: 'POST',
        path: '/audit/finalize',
        body: { auditId: m1.body.auditId },
    });
    const j1 = await waitJob(api, f1.body.jobId);
    assert.equal(j1.result.status, 'VALIDATION_FAILED', JSON.stringify(j1.result));
    assert.ok(
        j1.result.created[0].errors.some((e) => e.includes('基线代码证据')),
        JSON.stringify(j1.result.created[0].errors),
    );
    await api.invoke({ method: 'POST', path: `/jobs/${m1.body.jobId}/cancel`, body: {} });
    await api.invoke({
        method: 'POST',
        path: '/audit/release',
        body: { auditId: m1.body.auditId, confirmStopped: true },
    });
    runCommand('git', ['clean', '-fd', '.ai-review'], root);

    // 2) 新建 confirm 且仅含 verdict: unverified + evidence: [] -> 手动 /audit/finalize 必须 VALIDATION_FAILED
    const m2 = await api.invoke({
        method: 'POST',
        path: '/audit/manual',
        body: { targetPath: 'src', note: '' },
    });
    await writeSchemaCandidate(root, 'p1-11-unverified-confirm', {
        review: {
            baseRevision: baseRev,
            issueKind: 'confirm',
            commitMessage: 'null',
            targetFiles: '["outside/fake.js"]',
            observations: [
                '',
                `  - audit_id: ${m2.body.auditId}`,
                `    base_revision: ${JSON.stringify(baseRev)}`,
                '    at: "2026-11-10T10:00:00Z"',
                '    verdict: unverified',
                '    reason: "未核验"',
                '    evidence: []',
            ].join('\n'),
        },
    });
    const f2 = await api.invoke({
        method: 'POST',
        path: '/audit/finalize',
        body: { auditId: m2.body.auditId },
    });
    const j2 = await waitJob(api, f2.body.jobId);
    assert.equal(j2.result.status, 'VALIDATION_FAILED', JSON.stringify(j2.result));
    assert.ok(
        j2.result.created[0].errors.some((e) => e.includes('基线代码证据')),
        JSON.stringify(j2.result.created[0].errors),
    );
    await api.invoke({ method: 'POST', path: `/jobs/${m2.body.jobId}/cancel`, body: {} });
    await api.invoke({
        method: 'POST',
        path: '/audit/release',
        body: { auditId: m2.body.auditId, confirmStopped: true },
    });
    runCommand('git', ['clean', '-fd', '.ai-review'], root);

    // 3) 正例：带有效 confirmed + 基线证据的 repair 问题 + 依赖它的 deferred 问题（无证据）-> COMMITTED
    const m3 = await api.invoke({
        method: 'POST',
        path: '/audit/manual',
        body: { targetPath: 'src', note: '' },
    });
    await writeSchemaCandidate(root, 'p1-11-valid-repair', {
        review: {
            baseRevision: baseRev,
            observations: validObservationYaml(m3.body.auditId, baseRev),
        },
    });
    await writeSchemaCandidate(root, 'p1-11-valid-deferred', {
        review: {
            baseRevision: baseRev,
            issueKind: 'deferred',
            dependsOn: JSON.stringify('p1-11-valid-repair'),
            commitMessage: 'null',
            observations: '[]',
        },
    });
    const f3 = await api.invoke({
        method: 'POST',
        path: '/audit/finalize',
        body: { auditId: m3.body.auditId },
    });
    const j3 = await waitJob(api, f3.body.jobId);
    assert.equal(j3.result.status, 'COMMITTED', JSON.stringify(j3.result));
    assert.equal(j3.result.issues.length, 2);

    // 确认无状态读校验未破坏既有 observations: [] 夹具
    const deferredText = await readFile(
        path.join(root, '.ai-review', '2026-11', 'p1-11-valid-deferred', 'review.md'),
        'utf8',
    );
    assert.deepEqual(parseReviewMarkdown(deferredText).meta.observations, []);
});
