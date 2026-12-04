import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { runApprovalTransaction } from '../packages/dsh-plugin/dist/host/approval/transaction.js';
import {
    detectPatchStrip,
    hasConflictMarkers,
} from '../packages/dsh-plugin/dist/host/approval/merge.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/store/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { GitAdapter, parseSvnStatusEntries } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { createGitFixture, passGatesStub, runCommand, testConcurrency } from './helpers.mjs';
import { commitCandidate, reviewFixture, sha256Hex } from './fixtures/contract.mjs';

describe('phase2a-git-merge-mode-c', { concurrency: testConcurrency(4) }, () => {
    test('Phase 2A: detectPatchStrip 正确识别无 diff --git 头的 -p1 与 SVN -p0，hasConflictMarkers 识别冲突块', () => {
        assert.equal(
            detectPatchStrip('--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-a\n+b\n'),
            '-p1',
        );
        assert.equal(
            detectPatchStrip('--- /dev/null\n+++ b/src/new.js\n@@ -0,0 +1 @@\n+x\n'),
            '-p1',
        );
        assert.equal(
            detectPatchStrip(
                'Index: a/foo.js\n===\n--- a/foo.js\t(revision 1)\n+++ a/foo.js\t(working copy)\n',
            ),
            '-p0',
        );
        assert.equal(detectPatchStrip('--- a/foo.js\n+++ a/foo.js\n@@ -1 +1 @@\n-a\n+b\n'), '-p0');

        assert.equal(
            hasConflictMarkers(Buffer.from('<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>> abc\n')),
            true,
        );
        assert.equal(
            hasConflictMarkers(Buffer.from('<<<<<<<\r\nfoo\r\n=======\r\nbar\r\n>>>>>>>\r\n')),
            true,
        );
        assert.equal(hasConflictMarkers(Buffer.from('Heading\n=======\nNot a conflict\n')), false);
        assert.equal(hasConflictMarkers(Buffer.from([0, 1, 2, 3])), false);
    });

    test('Phase 2A: Git 基于 Base 临时索引合并支持新增文件/删除文件/二进制补丁并输出单父线性提交', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
        await writeFile(path.join(root, 'src', 'legacy.js'), 'export const old = 1;\n', 'utf8');
        await writeFile(
            path.join(root, 'src', 'shared.js'),
            'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n',
            'utf8',
        );
        runCommand('git', ['add', '.'], root);
        runCommand('git', ['commit', '-qm', 'add baseline files'], root);
        const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        // 生成包含修改、新增文本、删除旧文件、新增二进制文件的补丁（基于 base）
        await writeFile(
            path.join(root, 'src', 'shared.js'),
            'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8-patched\n',
            'utf8',
        );
        await writeFile(path.join(root, 'src', 'added.js'), 'export const added = true;\n', 'utf8');
        await writeFile(
            path.join(root, 'src', 'icon.bin'),
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
        );
        await rm(path.join(root, 'src', 'legacy.js'));
        runCommand('git', ['add', '-A'], root);
        const fullPatch = runCommand('git', ['diff', '--cached', '--binary'], root).stdout;
        runCommand('git', ['reset', '--hard', base], root);
        runCommand('git', ['clean', '-fdq'], root);

        const dir = path.join(root, '.ai-review', '2026-11', 'phase2a-multi-op');
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, '001.patch'), fullPatch, 'utf8');
        const patchSha = sha256Hex(fullPatch);
        const ts = '2026-11-27T01:00:00Z';
        await writeFile(
            path.join(dir, 'review.md'),
            reviewFixture('phase2a-multi-op', {
                findingId: 'phase2a-multi-op',
                title: 'core: 多操作与二进制补丁基于 Base 合并',
                module: 'core',
                baseRevision: base,
                createdAt: ts,
                updatedAt: ts,
                targetFiles: '[src/shared.js, src/added.js, src/legacy.js, src/icon.bin]',
                patches: `\n  - id: 1\n    patch: 001.patch\n    option_id: opt-a\n    base_revision: "${base}"\n    author: ai\n    sha256: "${patchSha}"`,
                gateChecks: '["node --version"]',
                commitMessage: 'core: 多操作与二进制补丁基于 Base 合并',
            }),
            'utf8',
        );
        runCommand('git', ['add', '.ai-review'], root);
        runCommand('git', ['commit', '-qm', 'add candidate'], root);

        // 在当前基线修改 src/shared.js 顶部相邻行以触发上下文偏移（严格应用失败，转基于 Base 三方合并）
        await writeFile(
            path.join(root, 'src', 'shared.js'),
            'line1-upstream\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n',
            'utf8',
        );
        runCommand('git', ['add', 'src/shared.js'], root);
        runCommand('git', ['commit', '-qm', 'upstream edit line1'], root);
        const preHead = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        const vcs = new GitAdapter(root);
        const store = new ReviewStore(root);
        const stages = [];
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    runner: 'manual',
                    autoFixOnFailure: false,
                    syncBeforeApprove: false,
                },
                jobId: 'phase2a-multi',
                log: () => {},
                runGates: passGatesStub,
                onStage: (stage, status) => stages.push(`${stage}:${status}`),
                sharedSource: () => GitHeadCandidateSource.create(root),
            },
            {
                id: '2026-11/phase2a-multi-op',
                guard: { expectedRevision: 1, expectedOwner: 'tester', expectedUpdatedAt: ts },
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );

        assert.equal(outcome.status, 'COMMITTED', JSON.stringify(outcome));
        const parents = runCommand(
            'git',
            ['show', '-s', '--format=%P', outcome.commitRevision],
            root,
        )
            .stdout.trim()
            .split(/\s+/)
            .filter(Boolean);
        assert.deepEqual(parents, [preHead], '必须落地为单父线性原子提交');
        assert.equal(await vcs.hasActiveGitOperation(), false);
        assert.equal(
            await readFile(path.join(root, 'src', 'shared.js'), 'utf8'),
            'line1-upstream\nline2\nline3\nline4\nline5\nline6\nline7\nline8-patched\n',
        );
        assert.equal(
            await readFile(path.join(root, 'src', 'added.js'), 'utf8'),
            'export const added = true;\n',
        );
        assert.deepEqual(
            await readFile(path.join(root, 'src', 'icon.bin')),
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
        );
        await assert.rejects(readFile(path.join(root, 'src', 'legacy.js')), { code: 'ENOENT' });
        assert.ok(stages.includes('workspace_check:completed'));
        assert.ok(stages.includes('apply:completed'));
        assert.ok(stages.includes('gate_checks:completed'));
        assert.ok(stages.includes('commit:completed'));
    });

    test('Phase 2A: 补丁连自身 Base 都无法应用返 INVALID_CANDIDATE；detached HEAD 返 SYNC_FAILED', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
        const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const brokenPatch = [
            'diff --git a/src/math.js b/src/math.js',
            '--- a/src/math.js',
            '+++ b/src/math.js',
            '@@ -1 +1 @@',
            '-THIS LINE NEVER EXISTED AT BASE',
            '+export const add = (a, b) => a + b;',
            '',
        ].join('\n');
        const candidate = await commitCandidate(root, '20261127-invalid-base-patch', {
            patchText: brokenPatch,
            review: {
                findingId: 'invalid-base-patch',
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

        let modeCCalled = false;
        const invalidOutcome = await runApprovalTransaction(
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
                jobId: 'job-invalid-base',
                log: () => {},
                sharedSource: () => GitHeadCandidateSource.create(root),
                runModeC: async () => {
                    modeCCalled = true;
                    return {
                        ok: true,
                        assistantText: '{"verdict":"equivalent","summary":"x"}',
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
        assert.equal(modeCCalled, false, '无法应用到自身 Base 的坏补丁严禁唤起 Mode C');
        assert.equal(invalidOutcome.status, 'ABORTED', JSON.stringify(invalidOutcome));
        assert.equal(invalidOutcome.reason, 'INVALID_CANDIDATE');

        // detached HEAD 必须在步骤 5 拒绝
        runCommand('git', ['checkout', '--detach', '-q', 'HEAD'], root);
        const detachedOutcome = await runApprovalTransaction(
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
                jobId: 'job-detached',
                log: () => {},
                sharedSource: () => GitHeadCandidateSource.create(root),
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
        assert.equal(detachedOutcome.status, 'ABORTED', JSON.stringify(detachedOutcome));
        assert.equal(detachedOutcome.reason, 'SYNC_FAILED');
        assert.match(detachedOutcome.message, /detached HEAD/);
    });

    test('Phase 2A: Mode C processTreeStopped=false 保留现场进 RECOVERY_REQUIRED；material_change 含未追踪新文件完整导出并还原', async (t) => {
        // 1) processTreeStopped: false -> 不盲目还原，返回 RECOVERY_REQUIRED / RESTORE_INCOMPLETE
        {
            const root = await createGitFixture();
            t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
            const oldBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
            const candidate = await commitCandidate(root, '20261127-modec-tree', {
                review: {
                    findingId: 'modec-tree',
                    baseRevision: JSON.stringify(oldBase),
                    bodyLines: ['# 需人工判断项', '', '- 无'],
                },
            });
            await writeFile(
                path.join(root, 'src', 'math.js'),
                'export const add = (x, y) => x * y;\n',
                'utf8',
            );
            runCommand('git', ['add', 'src/math.js'], root);
            runCommand('git', ['commit', '-qm', 'conflict'], root);

            const vcs = new GitAdapter(root);
            const store = new ReviewStore(root);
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
                    jobId: 'job-modec-tree',
                    log: () => {},
                    sharedSource: () => GitHeadCandidateSource.create(root),
                    runModeC: async ({ cwd }) => {
                        await writeFile(
                            path.join(cwd, 'src', 'math.js'),
                            'export const add = (x, y) => x + y; // preserved\n',
                            'utf8',
                        );
                        return {
                            ok: false,
                            exitCode: 1,
                            timedOut: false,
                            aborted: false,
                            processTreeStopped: false,
                            assistantText: '',
                            outputTail: '',
                            errorMessage: 'tree still running',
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
            assert.equal(outcome.status, 'RECOVERY_REQUIRED', JSON.stringify(outcome));
            assert.equal(outcome.reason, 'RESTORE_INCOMPLETE');
            // 保留现场：未盲目还原
            assert.match(await readFile(path.join(root, 'src', 'math.js'), 'utf8'), /preserved/);
        }

        // 2) material_change 包含新建未追踪业务文件 -> 导出完整 diff（含新文件），再彻底还原删除该新文件
        {
            const root = await createGitFixture();
            t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
            const oldBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
            const candidate = await commitCandidate(root, '20261127-modec-untracked', {
                review: {
                    findingId: 'modec-untracked',
                    baseRevision: JSON.stringify(oldBase),
                    bodyLines: ['# 需人工判断项', '', '- 无'],
                },
            });
            await writeFile(
                path.join(root, 'src', 'math.js'),
                'export const add = (x, y) => x * y;\n',
                'utf8',
            );
            runCommand('git', ['add', 'src/math.js'], root);
            runCommand('git', ['commit', '-qm', 'conflict'], root);
            const preHead = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

            const vcs = new GitAdapter(root);
            const store = new ReviewStore(root);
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
                    jobId: 'job-modec-untracked',
                    log: () => {},
                    sharedSource: () => GitHeadCandidateSource.create(root),
                    runModeC: async ({ cwd }) => {
                        await writeFile(
                            path.join(cwd, 'src', 'math.js'),
                            'import { check } from "./helper.js";\nexport const add = (x, y) => check(x) + check(y);\n',
                            'utf8',
                        );
                        await writeFile(
                            path.join(cwd, 'src', 'helper.js'),
                            'export const check = (v) => Number(v);\n',
                            'utf8',
                        );
                        return {
                            ok: true,
                            exitCode: 0,
                            timedOut: false,
                            aborted: false,
                            processTreeStopped: true,
                            assistantText: JSON.stringify({
                                verdict: 'material_change',
                                summary: '拆出新文件 src/helper.js 做参数校验',
                            }),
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
            assert.equal(outcome.status, 'FALLBACK_TO_OPEN', JSON.stringify(outcome));
            assert.equal(outcome.reason, 'MATERIAL_CHANGE');
            assert.equal((await vcs.ensureCleanWorkspace()).clean, true);
            await assert.rejects(readFile(path.join(root, 'src', 'helper.js')), { code: 'ENOENT' });
            const shared = (
                await store.get(candidate.id, null, await GitHeadCandidateSource.create(root))
            ).candidate;
            assert.equal(shared.meta.patches.length, 2);
            assert.equal(shared.meta.patches[1].baseRevision, preHead);
            const newPatchText = await readFile(
                path.join(root, '.ai-review', candidate.id, '002.patch'),
                'utf8',
            );
            assert.match(newPatchText, /src\/helper\.js/);
            assert.ok(shared.meta.targetFiles.includes('src/helper.js'));
        }
    });

    test('Phase 2A: Job.stage / Job.stages 6 步进度、Git baseBranch 对齐校验与 SVN 树冲突状态行过滤', async (t) => {
        // 1) SVN parseSvnStatusEntries 忽略树冲突详情行
        const svnStatusSample = [
            'M       src/app.js',
            '      C src/conflict.js',
            '      >   local file edit, incoming file delete upon update',
            'Summary of conflicts:',
            '  Tree conflicts: 1',
            '?       src/new@file.js',
        ].join('\n');
        const parsed = parseSvnStatusEntries(svnStatusSample);
        assert.deepEqual(
            parsed.map((e) => e.path),
            ['src/app.js', 'src/conflict.js', 'src/new@file.js'],
        );

        // 2) Git syncAndGetLatestBase: 检出分支与 baseBranch 不一致时明确报错不静默漂移；支持非 origin 远端
        const root = await createGitFixture();
        const remote = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase2a-remote-'));
        t.after(async () => {
            await rm(root, { recursive: true, force: true, maxRetries: 3 });
            await rm(remote, { recursive: true, force: true, maxRetries: 3 });
        });
        const mainBranch = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
        runCommand('git', ['init', '--bare', '-q', remote], root);
        runCommand('git', ['remote', 'add', 'upstream', remote], root);
        runCommand('git', ['push', '-qu', 'upstream', mainBranch], root);

        const vcsSame = new GitAdapter(root, mainBranch);
        const syncOk = await vcsSame.syncAndGetLatestBase();
        assert.equal(syncOk.failed, undefined, JSON.stringify(syncOk));

        runCommand('git', ['checkout', '-qb', 'feature-other'], root);
        const syncMismatch = await vcsSame.syncAndGetLatestBase();
        assert.equal(syncMismatch.failed, true);
        assert.match(syncMismatch.message, /不一致/);

        // 3) POST /approve 通过 JobManager 暴露 6 步结构化 stage / stages
        runCommand('git', ['checkout', '-q', mainBranch], root);
        const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const candidate = await commitCandidate(root, '20261127-job-stages', {
            review: {
                findingId: 'job-stages',
                baseRevision: JSON.stringify(base),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase2a-state-'));
        t.after(() => rm(stateDir, { recursive: true, force: true, maxRetries: 3 }));
        const api = new ReviewApi({
            settings: {
                ...DEFAULT_SETTINGS,
                repoRoot: root,
                owner: 'tester',
                vcsType: 'git',
                syncBeforeApprove: false,
            },
            statePath: path.join(stateDir, 'runtime-state.json'),
            saveSettings: async () => {},
        });
        const store = new ReviewStore(root);
        const detail = await store.get(
            candidate.id,
            base,
            await GitHeadCandidateSource.create(root),
        );
        const reqBody = JSON.stringify({
            id: candidate.id,
            expectedRevision: detail.candidate.meta.recordRevision,
            expectedOwner: detail.candidate.meta.owner,
            expectedUpdatedAt: detail.candidate.meta.updatedAt,
            optionId: 'opt-a',
            patchId: 1,
            confirmedDecisions: [],
            waivedDecisions: [],
        });
        let status = 0;
        let bodyText = '';
        const { Readable } = await import('node:stream');
        await api.handle(
            Object.assign(Readable.from([reqBody]), {
                method: 'POST',
                url: `/approve?expectedRepoRoot=${encodeURIComponent(root)}`,
                headers: {},
            }),
            {
                statusCode: 200,
                setHeader() {},
                end(chunk) {
                    status = this.statusCode;
                    bodyText = String(chunk ?? '');
                },
            },
        );
        assert.equal(status, 202, bodyText);
        const { jobId } = JSON.parse(bodyText);
        let job;
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
            job = api.jobManager.get(jobId);
            if (job && job.status !== 'running') break;
            await new Promise((r) => setTimeout(r, 30));
        }
        assert.equal(job?.result?.status, 'COMMITTED', JSON.stringify(job));
        assert.equal(job?.stage, 'commit');
        assert.equal(job?.stages?.length, 6);
        assert.deepEqual(
            job?.stages?.map((s) => [s.stage, s.status]),
            [
                ['workspace_check', 'completed'],
                ['sync', 'skipped'],
                ['apply', 'completed'],
                ['agent_assist', 'skipped'],
                ['gate_checks', 'completed'],
                ['commit', 'completed'],
            ],
        );
    });

    test('Phase 2A 复核回归: Mode C 写回 preHead（空净 diff）被拦截，且回退时不误删无关本地 .ai-review/ 改动', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
        const oldBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const candidate = await commitCandidate(root, '20261127-keep-ours', {
            review: {
                findingId: 'keep-ours',
                baseRevision: JSON.stringify(oldBase),
                bodyLines: ['# 需人工判断项', '', '- 无'],
            },
        });
        // 额外提交一个无关 .ai-review 文件并在工作区留下本地改动，验证 Mode C 回滚不会用 git reset --hard 覆盖它
        await writeFile(path.join(root, '.ai-review', 'notes.txt'), 'tracked v1\n', 'utf8');
        runCommand('git', ['add', '.ai-review/notes.txt'], root);
        runCommand('git', ['commit', '-qm', 'add unrelated ai-review file'], root);
        await writeFile(
            path.join(root, 'src', 'math.js'),
            'export const add = (x, y) => x * y;\n',
            'utf8',
        );
        runCommand('git', ['add', 'src/math.js'], root);
        runCommand('git', ['commit', '-qm', 'conflict'], root);
        const preHead = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        await writeFile(
            path.join(root, '.ai-review', 'notes.txt'),
            'local unrelated edit\n',
            'utf8',
        );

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

        // Mode C 把冲突文件还原成 preHead 原文（keep ours，无业务改动）-> 必须拦截返回 ABORTED / RUNNER_FAILED 且保留本地 .ai-review/notes.txt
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
                jobId: 'job-keep-ours',
                log: () => {},
                runGates: passGatesStub,
                sharedSource: () => GitHeadCandidateSource.create(root),
                runModeC: async ({ cwd }) => {
                    await writeFile(
                        path.join(cwd, 'src', 'math.js'),
                        'export const add = (x, y) => x * y;\n',
                        'utf8',
                    );
                    return {
                        ok: true,
                        exitCode: 0,
                        timedOut: false,
                        aborted: false,
                        processTreeStopped: true,
                        assistantText: JSON.stringify({
                            verdict: 'equivalent',
                            summary: '保留原实现',
                        }),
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
        assert.equal(outcome.status, 'ABORTED', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'RUNNER_FAILED');
        assert.match(outcome.message, /净 diff 为空|未产生任何业务代码修改/);
        assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), preHead);
        assert.equal(
            await readFile(path.join(root, '.ai-review', 'notes.txt'), 'utf8'),
            'local unrelated edit\n',
        );
    });
});
