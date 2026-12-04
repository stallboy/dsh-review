import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { describe } from 'node:test';
import { runApprovalTransaction } from '../packages/dsh-plugin/dist/host/approval/transaction.js';
import { readSvnApprovalBinding } from '../packages/dsh-plugin/dist/host/vcs/svn-approval-source.js';
import { parsePatch } from '../packages/dsh-plugin/dist/host/domain/patch.js';
import { RepoRecoveryStore } from '../packages/dsh-plugin/dist/host/store/recovery-store.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { SvnBaseCandidateSource } from '../packages/dsh-plugin/dist/host/store/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import {
    ensureSvnShadowBaseline,
    mergeSvnPatchWithShadowGit,
    resolveShadowGitDir,
} from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { createVcs } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { reviewFixture, sha256Hex } from './fixtures/contract.mjs';
import {
    cloneEmptySvnRepo,
    createEmptyGitRepo,
    passGatesStub,
    runCommand,
    testConcurrency,
} from './helpers.mjs';

const TS = '2026-12-01T10:00:00+08:00';

async function createSvnRepoFixture(t, files = {}) {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'dcr-p1-svn-'));
    const shadowRoot = path.join(parent, 'shadow-store');
    const recoveryFile = path.join(parent, 'recovery.json');
    t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }));

    const wc = path.join(parent, 'wc');
    await mkdir(wc, { recursive: true });
    await cloneEmptySvnRepo(path.join(parent, 'repo'));
    const call = (...args) => runCommand('svn', ['--non-interactive', ...args], wc).stdout;
    call('checkout', '-q', pathToFileURL(path.join(parent, 'repo')).href, '.');

    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(wc, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, content);
    }
    const topEntries = [...new Set(Object.keys(files).map((p) => p.split('/')[0]))];
    if (topEntries.length > 0) {
        call('add', '--force', '--parents', '--', ...topEntries);
        call('commit', '-qm', 'initial business files');
        call('update', '-q');
    }
    const vcs = createVcs('svn', wc);
    const baseRev = await vcs.getCurrentBase();
    const binding = await readSvnApprovalBinding(wc);
    const recoveryStore = new RepoRecoveryStore(recoveryFile);
    await recoveryStore.load();
    return { parent, wc, shadowRoot, recoveryStore, call, vcs, baseRev, binding };
}

async function generateGitPatch(t, initialFiles, mutate, diffArgs = ['--cached', '--binary']) {
    const genDir = await createEmptyGitRepo(t, 'dcr-p1-gen-');
    for (const [rel, content] of Object.entries(initialFiles)) {
        const abs = path.join(genDir, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, content);
    }
    runCommand('git', ['add', '-A'], genDir);
    runCommand('git', ['commit', '-qm', 'base'], genDir);
    await mutate(genDir);
    runCommand('git', ['add', '-A'], genDir);
    return runCommand('git', ['diff', ...diffArgs], genDir).stdout;
}

async function commitSvnCandidate(wc, call, opts) {
    const dir = `.ai-review/2026-12/${opts.slug}`;
    await mkdir(path.join(wc, dir), { recursive: true });
    await writeFile(path.join(wc, dir, '001.patch'), opts.patchText);
    const patchSha = sha256Hex(opts.patchText);
    const patchesYaml = [
        '',
        '  - id: 1',
        '    patch: 001.patch',
        '    option_id: opt-a',
        `    base_revision: "${opts.baseRev}"`,
        '    author: ai',
        `    sha256: "${patchSha}"`,
        ...(opts.binding
            ? [
                  `    svn_approval_source: ${JSON.stringify({ uuid: opts.binding.uuid, relative_url: opts.binding.relativeUrl })}`,
              ]
            : []),
    ].join('\n');
    await writeFile(
        path.join(wc, dir, 'review.md'),
        reviewFixture(opts.slug, {
            findingId: opts.findingId ?? opts.slug,
            title: `svn: ${opts.slug}`,
            module: 'svn',
            baseRevision: opts.baseRev,
            createdAt: TS,
            updatedAt: TS,
            targetFiles: JSON.stringify(opts.targetFiles),
            patches: patchesYaml,
            gateChecks: JSON.stringify(opts.gateChecks ?? ['node --version']),
            commitMessage: `svn: ${opts.slug}`,
        }),
    );
    call('add', '--force', '--parents', '--', '.ai-review');
    call('commit', '-qm', `add candidate ${opts.slug}`);
    call('update', '-q');
    return `2026-12/${opts.slug}`;
}

describe('P1 SVN 还原与影子 Git 导出闭环', { concurrency: testConcurrency(2) }, () => {
    test('P1-05 (I19 / AC-RECOVERY-01): tryRestoreOwned 不吞掉还原异常且 approval SVN unavailable 分支未确认洁净绝不关闭写入窗口', async (t) => {
        const baseText =
            Array.from({ length: 12 }, (_, i) => `line ${String(i + 1)}`).join('\n') + '\n';
        const { wc, shadowRoot, recoveryStore, call, vcs, baseRev, binding } =
            await createSvnRepoFixture(t, {
                'src/app.js': baseText,
                '.ai-review/reviewers.yml':
                    'default_owner: tester\nshadow_git:\n  include_paths: ["src"]\n',
            });

        // 先建立外部影子 Git，使 meta.lastGitHead 非空
        const baseline = await ensureSvnShadowBaseline({
            svnRoot: wc,
            currentSvnRev: baseRev,
            shadowGitRoot: shadowRoot,
            config: {
                includePaths: ['src'],
                excludePaths: [],
                maxFileBytes: 5 * 1024 * 1024,
                maxTotalFiles: 50_000,
                maxTotalBytes: 512 * 1024 * 1024,
            },
        });
        assert.equal(baseline.ok, true, JSON.stringify(baseline));
        const shadowInfo = await resolveShadowGitDir(wc, shadowRoot);

        // 生成补丁并预先将相同改动合入上游，令三方合并进入 changedPaths.length === 0 -> tryRestoreOwned()
        const edited = baseText.replace('line 10', 'line 10 already-applied');
        const patchText = await generateGitPatch(
            t,
            { 'src/app.js': baseText },
            async (dir) => {
                await writeFile(path.join(dir, 'src/app.js'), edited);
            },
            ['--cached'],
        );
        const id = await commitSvnCandidate(wc, call, {
            slug: 'p1-05-restore-fail',
            baseRev,
            binding,
            patchText,
            targetFiles: ['src/app.js'],
        });
        await writeFile(path.join(wc, 'src/app.js'), edited);
        call('commit', '-qm', 'same edit upstream');
        call('update', '-q');

        // 清空 revMap 迫使走 synthetic 路径（不提前触碰 refs/heads/main），同时锁死 refs/heads/main.lock 令 clearMergeState() 抛错
        const meta = JSON.parse(await readFile(shadowInfo.metaPath, 'utf8'));
        meta.revMap = {};
        await writeFile(shadowInfo.metaPath, JSON.stringify(meta, null, 2));
        const mainLock = path.join(shadowInfo.repoGitDir, 'refs', 'heads', 'main.lock');
        await mkdir(path.dirname(mainLock), { recursive: true });
        await writeFile(mainLock, 'locked-for-test');

        // 1) 直接验证 mergeSvnPatchWithShadowGit 返回 restore_failed 而非吞掉异常
        const directRes = await mergeSvnPatchWithShadowGit({
            svnRoot: wc,
            shadowGitRoot: shadowRoot,
            config: {
                includePaths: ['src'],
                excludePaths: [],
                maxFileBytes: 5 * 1024 * 1024,
                maxTotalFiles: 50_000,
                maxTotalBytes: 512 * 1024 * 1024,
            },
            baseRevision: baseRev,
            preSvnRev: await vcs.getCurrentBase(),
            patchBytes: Buffer.from(patchText, 'utf8'),
            patchText,
            approvedPatchPaths: ['src/app.js'],
            svnApprovalSource: { uuid: binding.uuid, relativeUrl: binding.relativeUrl },
        });
        assert.equal(directRes.status, 'restore_failed', JSON.stringify(directRes));
        assert.match(directRes.detail, /按归属还原失败/);

        // 2) 经 runApprovalTransaction 验证：进入 RECOVERY_REQUIRED / RESTORE_INCOMPLETE 且未调用 finishWriteWindow()
        const store = new ReviewStore(wc);
        const outRestoreFail = await runApprovalTransaction(
            {
                store,
                vcs,
                recoveryStore,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: wc,
                    vcsType: 'svn',
                    shadowGitRoot: shadowRoot,
                    owner: 'tester',
                    runner: 'manual',
                    autoFixOnFailure: false,
                    syncBeforeApprove: false,
                },
                jobId: 'p1-05-restore-fail-job',
                log: () => {},
                sharedSource: async () => new SvnBaseCandidateSource(wc),
            },
            {
                id,
                guard: { expectedRevision: 1, expectedOwner: 'tester', expectedUpdatedAt: TS },
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );
        assert.equal(outRestoreFail.status, 'RECOVERY_REQUIRED', JSON.stringify(outRestoreFail));
        assert.equal(outRestoreFail.reason, 'RESTORE_INCOMPLETE');
        assert.equal(recoveryStore.blockerFor(wc)?.state, 'recovery_required');

        // 3) 验证 approval.ts SVN unavailable 分支在工作区存在残留脏文件时必须进入 RECOVERY_REQUIRED 而不退回 FALLBACK_TO_PENDING
        await rm(mainLock, { force: true });
        // 真实触发 mergeSvnPatchWithShadowGit 返回 unavailable（shadowGitRoot 被普通文件占位导致 openOrCreateShadowRepo 报 unavailable），
        // 同时工作区存在未清理脏文件 -> approval.ts 必须在 unavailable 分支检测到不洁净并进入 RECOVERY_REQUIRED / RESTORE_INCOMPLETE
        const recoveryStore3 = new RepoRecoveryStore(
            path.join(path.dirname(wc), 'recovery-case3.json'),
        );
        await recoveryStore3.load();
        const brokenShadowParent = path.join(path.dirname(wc), 'broken-shadow-file');
        await writeFile(brokenShadowParent, 'not-a-directory');
        const dirtyVcs = Object.create(vcs);
        dirtyVcs.applyPatchForApproval = async () => {
            await writeFile(path.join(wc, 'src/leftover-dirty.txt'), 'dirty\n');
            return {
                ok: false,
                conflict: true,
                workspace: 'untouched',
                message: 'conflict',
            };
        };
        const outRealUnavailableDirty = await runApprovalTransaction(
            {
                store,
                vcs: dirtyVcs,
                recoveryStore: recoveryStore3,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: wc,
                    vcsType: 'svn',
                    shadowGitRoot: brokenShadowParent,
                    owner: 'tester',
                    runner: 'manual',
                    autoFixOnFailure: false,
                    syncBeforeApprove: false,
                },
                jobId: 'p1-05-real-unavailable-dirty-job',
                log: () => {},
                sharedSource: async () => new SvnBaseCandidateSource(wc),
            },
            {
                id,
                guard: { expectedRevision: 1, expectedOwner: 'tester', expectedUpdatedAt: TS },
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );
        assert.equal(
            outRealUnavailableDirty.status,
            'RECOVERY_REQUIRED',
            JSON.stringify(outRealUnavailableDirty),
        );
        assert.equal(outRealUnavailableDirty.reason, 'RESTORE_INCOMPLETE');
        assert.equal(recoveryStore3.blockerFor(wc)?.state, 'recovery_required');
        assert.equal(existsSync(path.join(wc, 'src/leftover-dirty.txt')), true);
    });

    test('P1-06 (I19 / AC-REPAIR-ASSIST): SvnAdapter.exportWorkingTreeDiff 经外部影子 Git 完整导出未调度删除(!)、二进制、重命名与新增文件，且支持 Mode C material_change 闭环', async (t) => {
        const baseApp = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', ''].join('\n');
        const baseRemoved = 'export const deprecated = true;\n';
        const baseOldName =
            Array.from({ length: 8 }, (_, i) => `export const k${String(i)} = ${String(i)};`).join(
                '\n',
            ) + '\n';
        const baseBin = Buffer.from([0x00, 0x10, 0x20, 0x30, 0x40, 0xff]);
        const nextBin = Buffer.from([0x00, 0x10, 0x99, 0x88, 0x40, 0xfe]);
        const newBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);

        const { wc, shadowRoot, recoveryStore, call, vcs, baseRev, binding } =
            await createSvnRepoFixture(t, {
                'src/app.js': baseApp,
                'src/removed.js': baseRemoved,
                'src/old-name.js': baseOldName,
                'src/data.bin': baseBin,
                '.ai-review/reviewers.yml':
                    'default_owner: tester\nshadow_git:\n  include_paths: ["src"]\n',
            });

        // 1) 直接测试 exportWorkingTreeDiff：同时覆盖文本改、未调度删除(!)、未调度重命名(!+?)、二进制改、新增二进制与新建子目录未追踪文本
        await writeFile(path.join(wc, 'src/app.js'), baseApp.replace('line 3', 'line 3 edited'));
        await rm(path.join(wc, 'src/removed.js'));
        await mkdir(path.join(wc, 'src/moved'), { recursive: true });
        await rename(path.join(wc, 'src/old-name.js'), path.join(wc, 'src/moved/new-name.js'));
        await writeFile(path.join(wc, 'src/data.bin'), nextBin);
        await writeFile(path.join(wc, 'src/new.bin'), newBin);
        await mkdir(path.join(wc, 'src/extra'), { recursive: true });
        await writeFile(path.join(wc, 'src/extra/added.js'), 'export const added = 1;\n');

        const statusBefore = call('status');
        const exported = await vcs.exportWorkingTreeDiff(baseRev, [
            'src/app.js',
            'src/removed.js',
            'src/old-name.js',
            'src/moved',
            'src/data.bin',
            'src/new.bin',
            'src/extra',
        ]);
        assert.equal(existsSync(path.join(wc, '.git')), false, '导出 diff 严禁向 SVN 目录写 .git');
        assert.equal(call('status'), statusBefore, '导出 diff 不得改变 SVN 工作副本状态与调度');
        assert.match(
            exported,
            /^--- a\/src\/removed\.js\n\+\+\+ \/dev\/null$/m,
            '未调度删除(!)不得静默丢失',
        );
        assert.match(exported, /^deleted file mode 100644$/m);
        assert.match(exported, /^rename from src\/old-name\.js$/m);
        assert.match(exported, /^rename to src\/moved\/new-name\.js$/m);
        assert.match(exported, /^GIT binary patch$/m);
        assert.match(exported, /^new file mode 100644$/m);
        assert.match(exported, /\+\+\+ b\/src\/extra\/added\.js/m);
        const parsedExported = parsePatch(exported);
        assert.equal(parsedExported.binary, true);
        assert.equal(parsedExported.unsafeModes.length, 0);
        for (const expectedPath of [
            'src/app.js',
            'src/removed.js',
            'src/old-name.js',
            'src/moved/new-name.js',
            'src/data.bin',
            'src/new.bin',
            'src/extra/added.js',
        ]) {
            assert.ok(parsedExported.paths.includes(expectedPath), `导出路径缺少 ${expectedPath}`);
        }

        // 还原工作副本后，导出的完整补丁必须直接通过 vcs.checkPatch 只读预检
        await vcs.revertBusinessWorkspace();
        assert.equal((await vcs.ensureCleanWorkspace()).clean, true);
        const exportedPatchFile = path.join(path.dirname(wc), 'exported.patch');
        await writeFile(exportedPatchFile, exported);
        const checked = await vcs.checkPatch(exportedPatchFile);
        assert.equal(checked.ok, true, JSON.stringify(checked));

        // 2) 端到端 Mode C material_change 闭环：冲突解决包含未调度删除(!)+二进制修改+重命名 -> 产出 002.patch 并退回重审 -> 批准 002.patch 原子提交
        const conflictPatch = await generateGitPatch(
            t,
            { 'src/app.js': baseApp },
            async (dir) => {
                await writeFile(
                    path.join(dir, 'src/app.js'),
                    baseApp.replace('line 3', 'line 3 patch'),
                );
            },
            ['--cached'],
        );
        const id = await commitSvnCandidate(wc, call, {
            slug: 'p1-06-mode-c-material',
            baseRev,
            binding,
            patchText: conflictPatch,
            targetFiles: ['src/app.js'],
        });
        const upstreamApp = baseApp.replace('line 3', 'line 3 upstream');
        await writeFile(path.join(wc, 'src/app.js'), upstreamApp);
        call('commit', '-qm', 'upstream conflict on line 3');
        call('update', '-q');

        const store = new ReviewStore(wc);
        const outMaterial = await runApprovalTransaction(
            {
                store,
                vcs,
                recoveryStore,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: wc,
                    vcsType: 'svn',
                    shadowGitRoot: shadowRoot,
                    owner: 'tester',
                    runner: 'external',
                    externalCommand: 'echo unused',
                    autoFixOnFailure: true,
                    syncBeforeApprove: false,
                },
                jobId: 'p1-06-mode-c-job',
                log: () => {},
                sharedSource: async () => new SvnBaseCandidateSource(wc),
                runModeC: async () => {
                    await writeFile(
                        path.join(wc, 'src/app.js'),
                        baseApp.replace('line 3', 'line 3 material-resolved'),
                    );
                    await rm(path.join(wc, 'src/removed.js'));
                    await writeFile(path.join(wc, 'src/data.bin'), nextBin);
                    await mkdir(path.join(wc, 'src/moved'), { recursive: true });
                    await rename(
                        path.join(wc, 'src/old-name.js'),
                        path.join(wc, 'src/moved/new-name.js'),
                    );
                    return {
                        ok: true,
                        assistantText: JSON.stringify({
                            verdict: 'material_change',
                            summary: '冲突解决顺带删除废弃文件、更新二进制并重命名模块',
                        }),
                        outputTail: '',
                        processTreeStopped: true,
                    };
                },
            },
            {
                id,
                guard: { expectedRevision: 1, expectedOwner: 'tester', expectedUpdatedAt: TS },
                optionId: 'opt-a',
                patchId: 1,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );

        assert.equal(outMaterial.status, 'FALLBACK_TO_OPEN', JSON.stringify(outMaterial));
        assert.equal(outMaterial.reason, 'MATERIAL_CHANGE');
        assert.equal(outMaterial.newRevision, 2);
        assert.equal(
            (await vcs.ensureCleanWorkspace()).clean,
            true,
            'material_change 后业务工作区必须完整还原',
        );

        // 验证新生成的 002.patch 被提交进 SVN 且可再次获批并完整落地
        const detail2 = await store.get(
            id,
            await vcs.getCurrentBase(),
            new SvnBaseCandidateSource(wc),
        );
        assert.equal(detail2.candidate.meta.recordRevision, 2);
        assert.equal(detail2.candidate.meta.patches.length, 2);
        const outApproved2 = await runApprovalTransaction(
            {
                store,
                vcs,
                recoveryStore,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: wc,
                    vcsType: 'svn',
                    shadowGitRoot: shadowRoot,
                    owner: 'tester',
                    runner: 'manual',
                    autoFixOnFailure: false,
                    syncBeforeApprove: false,
                },
                jobId: 'p1-06-approve-patch2',
                log: () => {},
                runGates: passGatesStub,
                sharedSource: async () => new SvnBaseCandidateSource(wc),
            },
            {
                id,
                guard: {
                    expectedRevision: detail2.candidate.meta.recordRevision,
                    expectedOwner: detail2.candidate.meta.owner,
                    expectedUpdatedAt: detail2.candidate.meta.updatedAt,
                },
                optionId: 'opt-a',
                patchId: 2,
                confirmedDecisions: [],
                waivedDecisions: [],
                actor: 'tester',
            },
        );

        assert.equal(outApproved2.status, 'COMMITTED', JSON.stringify(outApproved2));
        await assert.rejects(readFile(path.join(wc, 'src/removed.js')), { code: 'ENOENT' });
        await assert.rejects(readFile(path.join(wc, 'src/old-name.js')), { code: 'ENOENT' });
        assert.equal(await readFile(path.join(wc, 'src/moved/new-name.js'), 'utf8'), baseOldName);
        assert.deepEqual(await readFile(path.join(wc, 'src/data.bin')), nextBin);
        assert.match(
            await readFile(path.join(wc, 'src/app.js'), 'utf8'),
            /line 3 material-resolved/,
        );
    });
});
