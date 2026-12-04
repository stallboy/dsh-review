import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { runApprovalTransaction } from '../packages/dsh-plugin/dist/host/approval/transaction.js';
import { commitWithThreeBranchRecovery } from '../packages/dsh-plugin/dist/host/domain/commit-recovery.js';
import { RepoRecoveryStore } from '../packages/dsh-plugin/dist/host/store/recovery-store.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/store/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { GitAdapter, gitBlobHash } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { commitCandidate, patchFixture } from './fixtures/contract.mjs';
import { createGitFixture, runCommand, testConcurrency } from './helpers.mjs';

describe('spec-v1-batch2-regression', { concurrency: testConcurrency(4) }, () => {
    test('Batch 2: RepoRecoveryStore 重启后将未完成 active_write 升级为 RECOVERY_REQUIRED 阻塞写操作，清理后解除', async (t) => {
        const root = await createGitFixture();
        const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-b2-recovery-'));
        t.after(async () => {
            await rm(root, { recursive: true, force: true });
            await rm(stateDir, { recursive: true, force: true });
        });

        const statePath = path.join(stateDir, 'runtime-state.json');
        const recoveryPath = path.join(stateDir, 'runtime-state-recovery.json');

        // 模拟崩溃前打开写入窗口未关闭
        const storeBeforeCrash = new RepoRecoveryStore(recoveryPath);
        await storeBeforeCrash.beginWriteWindow(root, {
            kind: 'approve',
            reason: 'APPROVAL_WRITE_IN_PROGRESS',
            detail: '模拟进程在提交窗口崩溃',
            candidateId: '2026-11/sample',
        });

        // 模拟进程重启：加载后自动升级为 recovery_required 并阻塞 repo_write
        const api = new ReviewApi({
            settings: {
                ...DEFAULT_SETTINGS,
                repoRoot: root,
                owner: 'tester',
                vcsType: 'git',
                syncBeforeApprove: false,
            },
            saveSettings: async (v) => v,
            statePath,
        });
        await api.init();

        const blocked = await api.invoke({ method: 'POST', path: '/sync', body: {} });
        assert.equal(blocked.status, 409, JSON.stringify(blocked));
        assert.equal(blocked.body.error.details.status, 'RECOVERY_REQUIRED');
        assert.equal(blocked.body.error.details.reason, 'COMMIT_OUTCOME_UNKNOWN');

        // 制造脏工作区时 /recovery/clear 必须拒绝解除
        await writeFile(path.join(root, 'src', 'math.js'), '// dirty\n', 'utf8');
        const clearDirty = await api.invoke({ method: 'POST', path: '/recovery/clear', body: {} });
        assert.equal(clearDirty.status, 409);

        // 人工恢复工作区干净后 /recovery/clear 成功解除阻塞
        runCommand('git', ['checkout', '--', 'src/math.js'], root);
        const clearOk = await api.invoke({ method: 'POST', path: '/recovery/clear', body: {} });
        assert.equal(clearOk.status, 200, JSON.stringify(clearOk));
        assert.equal(clearOk.body.cleared, true);

        const syncAfter = await api.invoke({ method: 'POST', path: '/sync', body: {} });
        assert.equal(syncAfter.status, 200);
    });

    test('Batch 2: commitWithThreeBranchRecovery 精确区分探针证实已提交、结果不明与证实未提交还原三分支', async (t) => {
        const root = await createGitFixture();
        const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-b2-3branch-'));
        t.after(async () => {
            await rm(root, { recursive: true, force: true });
            await rm(stateDir, { recursive: true, force: true });
        });

        const vcs = new GitAdapter(root);
        const recoveryStore = new RepoRecoveryStore(path.join(stateDir, 'recovery.json'));

        // 分支 1：atomicCommit 抛错但探针变化且校验通过 -> 判 committed（绝不误还原）
        let restoreCalled = false;
        let probeSeq = 0;
        const fakeVcs1 = Object.assign(Object.create(Object.getPrototypeOf(vcs)), vcs, {
            getCommitProbe: async () => (probeSeq++ === 0 ? 'aaa' : 'bbb'),
        });
        const res1 = await commitWithThreeBranchRecovery({
            vcs: fakeVcs1,
            probePaths: ['src/math.js'],
            executeCommit: async () => {
                throw new Error('killed right after commit');
            },
            verifyOnProbeChange: async (rev) => rev === 'bbb',
            restoreOnProvenNotCommitted: async () => {
                restoreCalled = true;
            },
            recoveryStore,
            recoveryContext: { repoRoot: root, kind: 'commit' },
        });
        assert.equal(res1.status, 'committed');
        assert.equal(res1.commitRevision, 'bbb');
        assert.equal(restoreCalled, false);
        assert.equal(recoveryStore.blockerFor(root), undefined);

        // 分支 3：命令明确非零失败且探针未变 -> 证明未提交，执行还原并返 failed_restored
        let restored3 = false;
        const fakeVcs3 = Object.assign(Object.create(Object.getPrototypeOf(vcs)), vcs, {
            getCommitProbe: async () => 'same-rev',
        });
        const res3 = await commitWithThreeBranchRecovery({
            vcs: fakeVcs3,
            probePaths: ['src/math.js'],
            executeCommit: async () => ({
                success: false,
                commitRevision: null,
                outOfDate: true,
                errorOutput: 'lock conflict',
            }),
            verifyOnProbeChange: async () => false,
            restoreOnProvenNotCommitted: async () => {
                restored3 = true;
            },
            verifyRestored: async () => null,
            recoveryStore,
            recoveryContext: { repoRoot: root, kind: 'commit' },
        });
        assert.equal(res3.status, 'failed_restored');
        assert.equal(res3.outOfDate, true);
        assert.equal(restored3, true);
        assert.equal(recoveryStore.blockerFor(root), undefined);

        // 分支 2：探针不可读 -> 落盘持久化 RECOVERY_REQUIRED 阻塞
        const fakeVcs2 = Object.assign(Object.create(Object.getPrototypeOf(vcs)), vcs, {
            getCommitProbe: async () => null,
        });
        const res2 = await commitWithThreeBranchRecovery({
            vcs: fakeVcs2,
            probePaths: ['src/math.js'],
            executeCommit: async () => ({
                success: false,
                commitRevision: null,
                outOfDate: false,
                errorOutput: 'unknown io error',
            }),
            verifyOnProbeChange: async () => false,
            restoreOnProvenNotCommitted: async () => {},
            recoveryStore,
            recoveryContext: { repoRoot: root, kind: 'commit' },
        });
        assert.equal(res2.status, 'recovery_required');
        assert.equal(res2.reason, 'COMMIT_OUTCOME_UNKNOWN');
        assert.ok(recoveryStore.blockerFor(root));
    });

    test('Batch 2: GitAdapter ensureCleanWorkspace 放行被忽略业务 .tmp/、拦截 .ai-review/.tmp/ 与 -z 重命名；computeInterRevisionDiff 隔离工作区磁盘补丁篡改', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true }));
        const vcs = new GitAdapter(root);
        const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        // 业务仓库自带且被 .gitignore 忽略的根目录 .tmp/ 不视为脏工作区，且 revertBusinessWorkspace 绝不误删
        await writeFile(path.join(root, '.gitignore'), '.tmp/\n.ai-review/.tmp/\n', 'utf8');
        runCommand('git', ['add', '.gitignore'], root);
        runCommand('git', ['commit', '-qm', 'ignore tmp'], root);
        await mkdir(path.join(root, '.tmp'), { recursive: true });
        await writeFile(path.join(root, '.tmp', 'user-scratch.log'), 'keep-me', 'utf8');
        assert.equal((await vcs.ensureCleanWorkspace()).clean, true);

        // 插件专属临时目录 .ai-review/.tmp/ 即使被 .gitignore 忽略也必须报脏，且由 revertBusinessWorkspace 清空
        await mkdir(path.join(root, '.ai-review', '.tmp'), { recursive: true });
        await writeFile(path.join(root, '.ai-review', '.tmp', 'leftover.txt'), 'scratch', 'utf8');
        const dirtyTmp = await vcs.ensureCleanWorkspace();
        assert.equal(dirtyTmp.clean, false);
        assert.equal(dirtyTmp.dirtyPaths.includes('.ai-review/.tmp'), true);

        await vcs.revertBusinessWorkspace();
        assert.equal((await vcs.ensureCleanWorkspace()).clean, true);
        assert.equal(
            await readFile(path.join(root, '.tmp', 'user-scratch.log'), 'utf8'),
            'keep-me',
            'revertBusinessWorkspace 不得误删业务仓被忽略的根目录 .tmp/',
        );

        // computeInterRevisionDiff 必须使用入参共享补丁文本，忽略磁盘上被篡改的补丁路径
        const p1 = patchFixture({ to: 'export const add = (a, b) => a + b; // v1' });
        const p2 = patchFixture({ to: 'export const add = (a, b) => a + b; // v2' });
        const poisonedPath = path.join(root, 'poisoned.patch');
        await writeFile(poisonedPath, 'CORRUPT DISK PATCH\n', 'utf8');
        const diff = await vcs.computeInterRevisionDiff({
            fromRevision: 1,
            toRevision: 2,
            fromBase: base,
            toBase: base,
            fromPatchPath: poisonedPath,
            toPatchPath: poisonedPath,
            fromPatchText: p1,
            toPatchText: p2,
        });
        assert.equal(diff.resolutionMode, 'same_base_direct');
        assert.match(diff.unifiedDiff, /\/\/ v2/);
        await rm(poisonedPath, { force: true });
    });

    test('Batch 2: Git 基于 Base 临时索引合并拒绝非祖先 Base 且不唤起 Mode C', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true }));
        const vcs = new GitAdapter(root);
        const store = new ReviewStore(root);
        const mainBranch = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
        const rootBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        // 在侧分支制造一个非当前 HEAD 祖先的提交作为补丁的 base_revision
        runCommand('git', ['checkout', '-qb', 'other-branch', rootBase], root);
        await writeFile(
            path.join(root, 'src', 'math.js'),
            'export const add = (a, b) => a - b; // side\n',
            'utf8',
        );
        runCommand('git', ['add', 'src/math.js'], root);
        runCommand('git', ['commit', '-qm', 'side base'], root);
        const nonAncestorBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        runCommand('git', ['checkout', '-q', mainBranch], root);

        const candidate = await commitCandidate(root, '20261127-non-ancestor', {
            review: {
                findingId: 'non-ancestor',
                baseRevision: JSON.stringify(nonAncestorBase),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        // 让工作副本产生上下文变化使严格应用失败，触发 Base 祖先链检查
        await writeFile(
            path.join(root, 'src', 'math.js'),
            'export const add = (x, y) => x * y;\n',
            'utf8',
        );
        runCommand('git', ['add', 'src/math.js'], root);
        runCommand('git', ['commit', '-qm', 'diverge main'], root);

        const detail = await store.get(
            candidate.id,
            null,
            await GitHeadCandidateSource.create(root),
        );
        const guard = {
            expectedRevision: detail.candidate.meta.recordRevision,
            expectedOwner: detail.candidate.meta.owner,
            expectedUpdatedAt: detail.candidate.meta.updatedAt,
        };
        let modeCCalled = false;
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    runner: 'external',
                    autoFixOnFailure: true,
                    syncBeforeApprove: false,
                },
                jobId: 'job-non-ancestor',
                log: () => {},
                sharedSource: () => GitHeadCandidateSource.create(root),
                runModeC: async () => {
                    modeCCalled = true;
                    return {
                        ok: true,
                        assistantText: '{"verdict":"equivalent","summary":"should not run"}',
                        outputTail: '',
                    };
                },
            },
            {
                id: candidate.id,
                guard,
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );
        assert.equal(modeCCalled, false, '非祖先 Base 严禁唤起 Mode C');
        assert.equal(outcome.status, 'FALLBACK_TO_OPEN', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'PATCH_CONFLICT');
    });

    test('Batch 2: 批准步骤 8 门禁进程树未停止转 RECOVERY_REQUIRED；步骤 9 检测门禁期间本地 .ai-review 篡改', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true }));
        const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const candidate = await commitCandidate(root, '20261127-gate-guard', {
            review: {
                findingId: 'gate-guard',
                baseRevision: JSON.stringify(base),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const vcs = new GitAdapter(root);
        const store = new ReviewStore(root);
        const detail = await store.get(
            candidate.id,
            base,
            await GitHeadCandidateSource.create(root),
        );
        const guard = {
            expectedRevision: detail.candidate.meta.recordRevision,
            expectedOwner: detail.candidate.meta.owner,
            expectedUpdatedAt: detail.candidate.meta.updatedAt,
        };

        // 1) 门禁返回 processTreeStopped: false -> RECOVERY_REQUIRED / RESTORE_INCOMPLETE
        const resTree = await runApprovalTransaction(
            {
                store,
                vcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    syncBeforeApprove: false,
                },
                jobId: 'job-tree',
                log: () => {},
                sharedSource: () => GitHeadCandidateSource.create(root),
                runGates: async () => [
                    {
                        command: 'node --version',
                        exitCode: 1,
                        durationMs: 10,
                        passed: false,
                        processTreeStopped: false,
                    },
                ],
            },
            {
                id: candidate.id,
                guard,
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );
        assert.equal(resTree.status, 'RECOVERY_REQUIRED');
        assert.equal(resTree.reason, 'RESTORE_INCOMPLETE');
        // 清理第一步保留的现场
        await vcs.revertBusinessWorkspace();

        // 2) 门禁期间恶意篡改本地 .ai-review/review.md -> 步骤 9 拦截并还原，返 ABORTED / BUSINESS_CONTENT_CHANGED
        const originalReview = await readFile(candidate.reviewPath, 'utf8');
        const resTamper = await runApprovalTransaction(
            {
                store,
                vcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    syncBeforeApprove: false,
                },
                jobId: 'job-tamper',
                log: () => {},
                sharedSource: () => GitHeadCandidateSource.create(root),
                runGates: async () => {
                    await writeFile(
                        candidate.reviewPath,
                        `${originalReview}\n# TAMPERED\n`,
                        'utf8',
                    );
                    return [
                        {
                            command: 'node --version',
                            exitCode: 0,
                            durationMs: 5,
                            passed: true,
                            processTreeStopped: true,
                        },
                    ];
                },
            },
            {
                id: candidate.id,
                guard,
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );
        assert.equal(resTamper.status, 'ABORTED', JSON.stringify(resTamper));
        assert.equal(resTamper.reason, 'BUSINESS_CONTENT_CHANGED');
        assert.equal(await readFile(candidate.reviewPath, 'utf8'), originalReview);
    });

    test('Batch 2: deriveApprovalCommit 不采信侧分支未合并的伪造审批提交', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true }));
        const vcs = new GitAdapter(root);
        const mainBranch = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
        const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        // 在未合并的侧分支制造一个提交
        runCommand('git', ['checkout', '-qb', 'orphan-side', base], root);
        await writeFile(
            path.join(root, 'src', 'math.js'),
            'export const add = (a, b) => a + b;\n',
            'utf8',
        );
        runCommand('git', ['add', 'src/math.js'], root);
        runCommand('git', ['commit', '-qm', 'unmerged fix'], root);
        runCommand('git', ['checkout', '-q', mainBranch], root);

        const sha = gitBlobHash(patchFixture());
        const lookup = await vcs.deriveApprovalCommit({
            reviewPath: '.ai-review/2026-11/sample/review.md',
            patchPaths: [],
            targetFiles: ['src/math.js'],
            approvedPatchPaths: ['src/math.js'],
            approval: {
                approvedBy: 'tester',
                approvedAt: '2026-11-27T00:00:00Z',
                recordRevision: 1,
                optionId: 'opt-a',
                patchId: 1,
                patchSha256: sha.padEnd(64, '0'),
                repairAttemptId: 1,
                baseRevision: base,
                gateChecks: ['node --version'],
                gateResults: [{ command: 'node --version', exitCode: 0, durationMs: 1 }],
                confirmedDecisions: [],
                waivedDecisions: [],
            },
        });
        assert.equal(lookup.lookup, 'unknown');
    });

    test('Batch 4 (R07): 批准写入窗口与提交前探针持久化 attemptSnapshot 与 commitProbe，硬中断重启后完整保留', async (t) => {
        const root = await createGitFixture();
        const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-b4-r07-'));
        t.after(async () => {
            await rm(root, { recursive: true, force: true });
            await rm(stateDir, { recursive: true, force: true });
        });

        const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const branch = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
        const candidate = await commitCandidate(root, '20261130-r07-probe', {
            review: {
                findingId: 'r07-probe',
                baseRevision: JSON.stringify(base),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const preHead = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        const vcs = new GitAdapter(root);
        const store = new ReviewStore(root);
        const detail = await store.get(
            candidate.id,
            preHead,
            await GitHeadCandidateSource.create(root),
        );
        const expectedPatchSha = detail.candidate.meta.patches[0].sha256;
        const guard = {
            expectedRevision: detail.candidate.meta.recordRevision,
            expectedOwner: detail.candidate.meta.owner,
            expectedUpdatedAt: detail.candidate.meta.updatedAt,
        };

        const recoveryPath = path.join(stateDir, 'runtime-state-recovery.json');
        const crashedSnapshotPath = path.join(stateDir, 'crashed-recovery.json');
        const recoveryStore = new RepoRecoveryStore(recoveryPath);

        // 包装 atomicCommit：在刚进入提交时拷贝磁盘上的 recovery.json 模拟 SIGKILL 硬中断，
        // 随后返回探针不可读的异常验证运行时 markRecoveryRequired 同样保留两份证据。
        let commitEntered = false;
        const crashingVcs = Object.assign(Object.create(Object.getPrototypeOf(vcs)), vcs, {
            getCommitProbe: async (paths) => (commitEntered ? null : vcs.getCommitProbe(paths)),
            atomicCommit: async () => {
                commitEntered = true;
                const onDisk = await readFile(recoveryPath, 'utf8');
                await writeFile(crashedSnapshotPath, onDisk, 'utf8');
                throw new Error('simulated hard crash before commit completes');
            },
        });

        const outcome = await runApprovalTransaction(
            {
                store,
                vcs: crashingVcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    syncBeforeApprove: false,
                },
                jobId: 'job-r07-crash',
                log: () => {},
                recoveryStore,
                sharedSource: () => GitHeadCandidateSource.create(root),
                runGates: async () => [
                    {
                        command: 'node --version',
                        exitCode: 0,
                        durationMs: 5,
                        passed: true,
                        processTreeStopped: true,
                    },
                ],
            },
            {
                id: candidate.id,
                guard,
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );

        assert.equal(commitEntered, true);
        assert.equal(outcome.status, 'RECOVERY_REQUIRED', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'COMMIT_OUTCOME_UNKNOWN');

        // 1) 核验硬中断瞬间磁盘文件仍为 active_write 且不含业务源码全文
        const crashedRawText = await readFile(crashedSnapshotPath, 'utf8');
        assert.equal(
            crashedRawText.includes('export const add'),
            false,
            '持久化恢复记录不得包含源码全文',
        );
        const crashedJson = JSON.parse(crashedRawText);
        assert.equal(crashedJson.records.length, 1);
        assert.equal(crashedJson.records[0].state, 'active_write');
        assert.ok(crashedJson.records[0].attemptSnapshot);
        assert.ok(crashedJson.records[0].commitProbe);

        // 2) 模拟进程重启加载硬中断残留文件：自动升级为 recovery_required 并完整保留 attemptSnapshot 与 commitProbe
        const restarted = new RepoRecoveryStore(crashedSnapshotPath);
        await restarted.load();
        const blocker = restarted.blockerFor(root);
        assert.ok(blocker, '重启后 active_write 必须升级为 recovery_required');
        assert.equal(blocker.state, 'recovery_required');
        assert.equal(blocker.reason, 'COMMIT_OUTCOME_UNKNOWN');
        assert.equal(blocker.jobId, 'job-r07-crash');
        assert.equal(blocker.candidateId, candidate.id);

        assert.ok(blocker.attemptSnapshot);
        assert.equal(blocker.attemptSnapshot.optionId, 'opt-a');
        assert.equal(blocker.attemptSnapshot.patchId, 1);
        assert.equal(blocker.attemptSnapshot.patchSha256, expectedPatchSha);
        assert.equal(blocker.attemptSnapshot.baseRevision, base);
        assert.equal(blocker.attemptSnapshot.preHead, preHead);
        assert.equal(blocker.attemptSnapshot.preBranch, branch);
        assert.match(blocker.attemptSnapshot.preAiReviewDigest, /^[0-9a-f]{64}$/);
        assert.deepEqual(blocker.attemptSnapshot.approvedPatchPaths, ['src/math.js']);

        assert.ok(blocker.commitProbe);
        assert.deepEqual(blocker.commitProbe.probePaths, [
            `.ai-review/${candidate.id}/review.md`,
            'src/math.js',
        ]);
        assert.equal(blocker.commitProbe.probeBefore, preHead);
        assert.equal(
            blocker.commitProbe.expectedReviewPath,
            `.ai-review/${candidate.id}/review.md`,
        );
        assert.match(blocker.commitProbe.expectedReviewBlob ?? '', /^[0-9a-f]{40}$/);
        assert.equal(blocker.commitProbe.expectedBusinessEntries?.length, 1);
        assert.equal(blocker.commitProbe.expectedBusinessEntries?.[0]?.path, 'src/math.js');
        assert.match(
            blocker.commitProbe.expectedBusinessEntries?.[0]?.blobHash ?? '',
            /^[0-9a-f]{40}$/,
        );
        assert.deepEqual(blocker.commitProbe.expectedDeletions, []);
        assert.ok(blocker.commitProbe.recordedAt);

        // 3) 运行时通过 markRecoveryRequired 升级后的记录同样保留完整 attemptSnapshot 与 commitProbe
        const runtimeBlocker = recoveryStore.blockerFor(root);
        assert.ok(runtimeBlocker?.attemptSnapshot);
        assert.ok(runtimeBlocker?.commitProbe);
        assert.equal(runtimeBlocker.attemptSnapshot.patchSha256, expectedPatchSha);
        assert.equal(
            runtimeBlocker.commitProbe.expectedReviewBlob,
            blocker.commitProbe.expectedReviewBlob,
        );

        // 4) SVN 尝试快照字段（preSvnUrl / preSvnMaxWcRev / preSvnRemoteProbe）与 remoteBefore 同样在重启后完整保留
        const svnRecoveryPath = path.join(stateDir, 'svn-recovery.json');
        const svnStore = new RepoRecoveryStore(svnRecoveryPath);
        const fakeSvnRoot = path.join(stateDir, 'fake-svn-wc');
        await svnStore.beginWriteWindow(fakeSvnRoot, {
            kind: 'approve',
            reason: 'APPROVAL_WRITE_IN_PROGRESS',
            detail: 'svn approve write window',
            jobId: 'job-svn-r07',
            candidateId: '2026-11/svn-item',
            attemptSnapshot: {
                optionId: 'opt-a',
                patchId: 2,
                patchSha256: 'a'.repeat(64),
                baseRevision: '12',
                preHead: '15',
                preBranch: null,
                preSvnUrl: 'file:///svn/repo/trunk',
                preSvnMaxWcRev: '15',
                preSvnRemoteProbe: { head: '15', file: '14' },
                preAiReviewDigest: 'b'.repeat(64),
                approvedPatchPaths: ['src/app.js'],
            },
        });
        await svnStore.updateWriteWindowProbe(fakeSvnRoot, {
            probePaths: ['.ai-review/2026-11/svn-item/review.md', 'src/app.js'],
            probeBefore: '15',
            remoteBefore: { head: '15', file: '14' },
            expectedReviewPath: '.ai-review/2026-11/svn-item/review.md',
            expectedReviewBlob: 'c'.repeat(40),
            expectedBusinessEntries: [
                { path: 'src/app.js', blobHash: 'd'.repeat(40), mode: '100644' },
            ],
            expectedDeletions: [],
            recordedAt: '2026-11-30T10:00:00.000Z',
        });
        const svnRestarted = new RepoRecoveryStore(svnRecoveryPath);
        await svnRestarted.load();
        const svnBlocker = svnRestarted.blockerFor(fakeSvnRoot);
        assert.ok(svnBlocker);
        assert.equal(svnBlocker.attemptSnapshot?.preSvnUrl, 'file:///svn/repo/trunk');
        assert.equal(svnBlocker.attemptSnapshot?.preSvnMaxWcRev, '15');
        assert.deepEqual(svnBlocker.attemptSnapshot?.preSvnRemoteProbe, { head: '15', file: '14' });
        assert.deepEqual(svnBlocker.commitProbe?.remoteBefore, { head: '15', file: '14' });
    });

    test('Batch 4 (R07-P1): 提交撞车安全还原后重试须关闭旧写入窗口，第 2 次在 Step 6 SYNC_STATE_UNKNOWN 不继承旧 commitProbe', async (t) => {
        const root = await createGitFixture();
        const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-b4-r07-retry-'));
        t.after(async () => {
            await rm(root, { recursive: true, force: true });
            await rm(stateDir, { recursive: true, force: true });
        });

        const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const candidate = await commitCandidate(root, '20261130-r07-retry', {
            review: {
                findingId: 'r07-retry',
                baseRevision: JSON.stringify(base),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const preHead = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        const vcs = new GitAdapter(root);
        const store = new ReviewStore(root);
        const detail = await store.get(
            candidate.id,
            preHead,
            await GitHeadCandidateSource.create(root),
        );
        const guard = {
            expectedRevision: detail.candidate.meta.recordRevision,
            expectedOwner: detail.candidate.meta.owner,
            expectedUpdatedAt: detail.candidate.meta.updatedAt,
        };

        const recoveryPath = path.join(stateDir, 'retry-recovery.json');
        const recoveryStore = new RepoRecoveryStore(recoveryPath);

        let syncCalls = 0;
        let commitCalls = 0;
        let recoveryJsonOnSecondSync = '';
        const retryVcs = Object.assign(Object.create(Object.getPrototypeOf(vcs)), vcs, {
            syncAndGetLatestBase: async () => {
                syncCalls += 1;
                if (syncCalls === 1) {
                    return { failed: false, uncertain: false, message: 'ok' };
                }
                recoveryJsonOnSecondSync = await readFile(recoveryPath, 'utf8');
                return {
                    failed: true,
                    uncertain: true,
                    message: 'simulated sync uncertain on retry #2',
                };
            },
            atomicCommit: async () => {
                commitCalls += 1;
                return {
                    success: false,
                    commitRevision: null,
                    outOfDate: true,
                    errorOutput: 'simulated out-of-date race on attempt #1',
                };
            },
        });

        const outcome = await runApprovalTransaction(
            {
                store,
                vcs: retryVcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    syncBeforeApprove: true,
                },
                jobId: 'job-r07-retry-clean-window',
                log: () => {},
                recoveryStore,
                sharedSource: () => GitHeadCandidateSource.create(root),
                runGates: async () => [
                    {
                        command: 'node --version',
                        exitCode: 0,
                        durationMs: 5,
                        passed: true,
                        processTreeStopped: true,
                    },
                ],
            },
            {
                id: candidate.id,
                guard,
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );

        assert.equal(commitCalls, 1);
        assert.equal(syncCalls, 2);
        assert.equal(outcome.status, 'RECOVERY_REQUIRED', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'SYNC_STATE_UNKNOWN');

        // 第 2 次进入 Step 6 sync 前，第 1 次尝试的 active_write 窗口必须已经关闭
        const beforeSecondSync = JSON.parse(recoveryJsonOnSecondSync);
        assert.deepEqual(
            beforeSecondSync.records,
            [],
            '重试进入下一轮 Step 1–6 前必须清空上一轮已还原的 active_write 记录',
        );

        // 最终落盘的 SYNC_STATE_UNKNOWN 恢复记录不得残留/继承第 1 次尝试的 attemptSnapshot 或 commitProbe
        const blocker = recoveryStore.blockerFor(root);
        assert.ok(blocker);
        assert.equal(blocker.reason, 'SYNC_STATE_UNKNOWN');
        assert.equal(
            blocker.attemptSnapshot,
            undefined,
            '第 2 次 Step 6 失败不得继承第 1 次尝试的 attemptSnapshot',
        );
        assert.equal(
            blocker.commitProbe,
            undefined,
            '第 2 次 Step 6 失败不得继承第 1 次尝试的 commitProbe',
        );
    });
});
