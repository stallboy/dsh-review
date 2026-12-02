import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runApprovalTransaction } from '../packages/dsh-plugin/dist/host/approval.js';
import { readSvnApprovalBinding } from '../packages/dsh-plugin/dist/host/approval-merge-snapshots.js';
import { parsePatch } from '../packages/dsh-plugin/dist/host/patch.js';
import { RepoRecoveryStore } from '../packages/dsh-plugin/dist/host/recovery-store.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/settings.js';
import { SvnBaseCandidateSource } from '../packages/dsh-plugin/dist/host/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store.js';
import {
    ensureSvnShadowBaseline,
    mergeSvnPatchWithShadowGit,
    resolveShadowGitDir,
} from '../packages/dsh-plugin/dist/host/svn-shadow-git.js';
import { createVcs, gitBlobHash, svnLocaleEnv } from '../packages/dsh-plugin/dist/host/vcs.js';
import { reviewFixture, sha256Hex } from './fixtures/contract.mjs';
import { runCommand } from './helpers.mjs';

const TS = '2026-12-01T10:00:00+08:00';

async function createSvnRepoFixture(t, files = {}) {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'dcr-p1-svn-'));
    const shadowRoot = path.join(parent, 'shadow-store');
    const recoveryFile = path.join(parent, 'recovery.json');
    t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }));

    const wc = path.join(parent, 'wc');
    await mkdir(wc, { recursive: true });
    runCommand('svnadmin', ['create', 'repo'], parent);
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
    const genDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-p1-gen-'));
    t.after(() => rm(genDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
    runCommand('git', ['init', '-q'], genDir);
    runCommand('git', ['config', 'user.name', 'tester'], genDir);
    runCommand('git', ['config', 'user.email', 'tester@local'], genDir);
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

test('P1-02 (I19 / AC-APPROVE-MERGE-01): SVN applyPatchForApproval 拦截 delta 二进制、copy from/to 与跨新建子目录 rename 混合补丁并转交影子 Git 完整提交', async (t) => {
    // 构造 4 KiB 非全零二进制基线，仅改动尾部数字节，使 git diff --binary 产生真实 delta 段
    const baseBin = Buffer.alloc(4096);
    for (let i = 0; i < baseBin.length; i += 1) {
        baseBin[i] = (i * 31 + 17) & 0xff;
    }
    const nextBin = Buffer.from(baseBin);
    nextBin[4000] = 0xde;
    nextBin[4001] = 0xad;
    nextBin[4002] = 0xbe;
    nextBin[4003] = 0xef;

    const baseApp = [
        'const a = 1;',
        'const pad1 = 1;',
        'const pad2 = 2;',
        'const pad3 = 3;',
        'const pad4 = 4;',
        'const pad5 = 5;',
        'const b = 2;',
        'const pad6 = 6;',
        'const pad7 = 7;',
        'const pad8 = 8;',
        'const pad9 = 9;',
        'const pad10 = 10;',
        'const c = 3;',
        '',
    ].join('\n');
    const copySrc =
        Array.from({ length: 12 }, (_, i) => `export const row${String(i)} = ${String(i)};`).join(
            '\n',
        ) + '\n';
    const renameSrc =
        Array.from({ length: 10 }, (_, i) => `export const moved${String(i)} = ${String(i)};`).join(
            '\n',
        ) + '\n';

    const { wc, shadowRoot, recoveryStore, call, vcs, baseRev, binding } =
        await createSvnRepoFixture(t, {
            'src/app.js': baseApp,
            'src/big.bin': baseBin,
            'src/template.js': copySrc,
            'src/old-mod.js': renameSrc,
            '.ai-review/reviewers.yml':
                'default_owner: tester\nshadow_git:\n  include_paths: ["src"]\n',
        });

    // 1) delta 二进制 + 文本混合补丁
    const deltaPatch = await generateGitPatch(
        t,
        { 'src/app.js': baseApp, 'src/big.bin': baseBin },
        async (dir) => {
            await writeFile(path.join(dir, 'src/app.js'), baseApp.replace('a = 1', 'a = 10'));
            await writeFile(path.join(dir, 'src/big.bin'), nextBin);
        },
        ['--cached', '--binary'],
    );
    assert.match(deltaPatch, /GIT binary patch/);
    assert.match(deltaPatch, /^delta \d+/m, '夹具必须真实生成 delta 形式 GIT binary patch');

    const probeDeltaFile = path.join(path.dirname(wc), 'probe-delta.patch');
    await writeFile(probeDeltaFile, deltaPatch);
    const attemptDelta = await vcs.applyPatchForApproval(probeDeltaFile);
    assert.equal(attemptDelta.ok, false);
    assert.equal(attemptDelta.conflict, false);
    assert.equal(attemptDelta.workspace, 'untouched');
    assert.equal(attemptDelta.canMerge, true);
    assert.equal((await vcs.ensureCleanWorkspace()).clean, true);

    // 2) copy from/to + 文本混合补丁
    const copyPatch = await generateGitPatch(
        t,
        { 'src/app.js': baseApp, 'src/template.js': copySrc },
        async (dir) => {
            await writeFile(path.join(dir, 'src/app.js'), baseApp.replace('b = 2', 'b = 20'));
            await writeFile(path.join(dir, 'src/copied.js'), copySrc);
        },
        ['--cached', '-C', '--find-copies-harder'],
    );
    assert.match(copyPatch, /^copy from src\/template\.js$/m);
    assert.match(copyPatch, /^copy to src\/copied\.js$/m);

    const probeCopyFile = path.join(path.dirname(wc), 'probe-copy.patch');
    await writeFile(probeCopyFile, copyPatch);
    const attemptCopy = await vcs.applyPatchForApproval(probeCopyFile);
    assert.equal(attemptCopy.ok, false);
    assert.equal(attemptCopy.workspace, 'untouched');
    assert.equal(attemptCopy.canMerge, true);

    // 3) 跨新建子目录 rename from/to + 文本混合补丁
    const renamePatch = await generateGitPatch(
        t,
        { 'src/app.js': baseApp, 'src/old-mod.js': renameSrc },
        async (dir) => {
            await writeFile(path.join(dir, 'src/app.js'), baseApp.replace('c = 3', 'c = 30'));
            await mkdir(path.join(dir, 'src/nested/new-sub'), { recursive: true });
            await rename(
                path.join(dir, 'src/old-mod.js'),
                path.join(dir, 'src/nested/new-sub/renamed-mod.js'),
            );
        },
        ['--cached', '-M'],
    );
    assert.match(renamePatch, /^rename from src\/old-mod\.js$/m);
    assert.match(renamePatch, /^rename to src\/nested\/new-sub\/renamed-mod\.js$/m);

    const probeRenameFile = path.join(path.dirname(wc), 'probe-rename.patch');
    await writeFile(probeRenameFile, renamePatch);
    const attemptRename = await vcs.applyPatchForApproval(probeRenameFile);
    assert.equal(attemptRename.ok, false);
    assert.equal(attemptRename.workspace, 'untouched');
    assert.equal(attemptRename.canMerge, true);

    const idDelta = await commitSvnCandidate(wc, call, {
        slug: 'p1-02-delta',
        baseRev,
        binding,
        patchText: deltaPatch,
        targetFiles: ['src/app.js', 'src/big.bin'],
    });
    const idCopy = await commitSvnCandidate(wc, call, {
        slug: 'p1-02-copy',
        baseRev,
        binding,
        patchText: copyPatch,
        targetFiles: ['src/app.js', 'src/template.js', 'src/copied.js'],
    });
    const idRename = await commitSvnCandidate(wc, call, {
        slug: 'p1-02-rename',
        baseRev,
        binding,
        patchText: renamePatch,
        targetFiles: ['src/app.js', 'src/old-mod.js', 'src/nested/new-sub/renamed-mod.js'],
    });

    const store = new ReviewStore(wc);
    const approve = (id) =>
        runApprovalTransaction(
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
                jobId: `job-${id}`,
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

    const outDelta = await approve(idDelta);
    assert.equal(outDelta.status, 'COMMITTED', JSON.stringify(outDelta));
    assert.deepEqual(await readFile(path.join(wc, 'src/big.bin')), nextBin);
    assert.equal(
        await vcs.getBlobHashAt(outDelta.commitRevision, 'src/big.bin'),
        gitBlobHash(nextBin),
        'delta 二进制改动必须真实提交到 SVN 仓库而非静默丢失',
    );
    assert.match(await readFile(path.join(wc, 'src/app.js'), 'utf8'), /a = 10/);

    const outCopy = await approve(idCopy);
    assert.equal(outCopy.status, 'COMMITTED', JSON.stringify(outCopy));
    assert.equal(await readFile(path.join(wc, 'src/copied.js'), 'utf8'), copySrc);
    assert.equal(
        await vcs.readFileAt(outCopy.commitRevision, 'src/copied.js'),
        copySrc,
        'copy from/to 目标文件必须真实提交到 SVN 仓库',
    );

    const outRename = await approve(idRename);
    assert.equal(outRename.status, 'COMMITTED', JSON.stringify(outRename));
    await assert.rejects(readFile(path.join(wc, 'src/old-mod.js')), { code: 'ENOENT' });
    assert.equal(
        await readFile(path.join(wc, 'src/nested/new-sub/renamed-mod.js'), 'utf8'),
        renameSrc,
    );
    assert.equal(
        await vcs.readFileAt(outRename.commitRevision, 'src/nested/new-sub/renamed-mod.js'),
        renameSrc,
        '跨新建子目录 rename 必须完整提交且不触发中途崩溃',
    );
    assert.equal(recoveryStore.blockerFor(wc), undefined);
});

test('P1-03 (AC-APPROVE-01 / AC-RECOVERY-01): svnLocaleEnv 注入英文消息并保留 UTF-8 LC_CTYPE，非英文 locale 下 atomicCommit 正常解析版本号', async (t) => {
    assert.deepEqual(svnLocaleEnv({ LC_ALL: 'zh_CN.UTF-8' }), {
        LC_CTYPE: 'zh_CN.UTF-8',
        LC_ALL: '',
        LC_MESSAGES: 'C',
        LANGUAGE: 'C',
    });
    assert.deepEqual(svnLocaleEnv({ LC_CTYPE: 'en_US.UTF-8', LC_ALL: 'fr_FR.UTF-8' }), {
        LC_CTYPE: 'en_US.UTF-8',
        LC_ALL: '',
        LC_MESSAGES: 'C',
        LANGUAGE: 'C',
    });
    assert.deepEqual(svnLocaleEnv({ LANG: 'ja_JP.UTF-8' }), {
        LC_CTYPE: 'ja_JP.UTF-8',
        LC_ALL: '',
        LC_MESSAGES: 'C',
        LANGUAGE: 'C',
    });
    assert.deepEqual(svnLocaleEnv({}), {
        LC_ALL: '',
        LC_MESSAGES: 'C',
        LANGUAGE: 'C',
    });

    // POSIX 平台通过中文路径同时验证 LC_CTYPE UTF-8 编码；Windows CI（en-US CP1252）下
    // SlikSVN 命令行按系统 ANSI 代码页解析参数，使用跨代码页安全的路径验证非英文 locale 版本号解析。
    const sampleFile = process.platform === 'win32' ? 'src/locale-note.txt' : 'src/说明.txt';
    const { wc, vcs } = await createSvnRepoFixture(t, { [sampleFile]: '初始内容\n' });
    const prevEnv = {
        LC_ALL: process.env.LC_ALL,
        LC_CTYPE: process.env.LC_CTYPE,
        LC_MESSAGES: process.env.LC_MESSAGES,
        LANGUAGE: process.env.LANGUAGE,
        LANG: process.env.LANG,
    };
    let utf8Locale = 'zh_CN.UTF-8';
    if (process.platform !== 'win32') {
        try {
            const available = runCommand('locale', ['-a'], wc)
                .stdout.split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean);
            const installed =
                available.find((name) => /^zh_CN\.utf-?8$/i.test(name)) ??
                available.find((name) => /^C\.utf-?8$/i.test(name)) ??
                available.find((name) => /^en_US\.utf-?8$/i.test(name)) ??
                available.find((name) => /utf-?8/i.test(name));
            if (installed) utf8Locale = installed;
        } catch {
            // 无法列举系统 locale 时保持默认 zh_CN.UTF-8。
        }
    }
    process.env.LC_ALL = utf8Locale;
    delete process.env.LC_CTYPE;
    process.env.LC_MESSAGES = 'zh_CN.UTF-8';
    process.env.LANGUAGE = 'zh_CN:zh';
    process.env.LANG = utf8Locale;
    t.after(() => {
        for (const [key, val] of Object.entries(prevEnv)) {
            if (val === undefined) delete process.env[key];
            else process.env[key] = val;
        }
    });

    const updated = '非英文 locale 下的提交内容\n';
    await writeFile(path.join(wc, sampleFile), updated);
    const res = await vcs.atomicCommit({
        message: 'fix(svn): 非英文 locale 原子提交回归验证',
        paths: [sampleFile],
        verifyEntries: [{ path: sampleFile, blobHash: gitBlobHash(updated) }],
    });
    assert.equal(res.success, true, JSON.stringify(res));
    assert.match(res.commitRevision ?? '', /^\d+$/);
    assert.equal(await vcs.readFileAt(res.commitRevision, sampleFile), updated);
});

test('P1-04 (AC-APPROVE-01): 步骤 9 核验 preSvnMaxWcRev 与删除探针，阻断门禁偷跑子路径 svn commit 与删除提交', async (t) => {
    const baseApp = 'export const v = 1;\n';
    const { wc, shadowRoot, recoveryStore, call, vcs, baseRev, binding } =
        await createSvnRepoFixture(t, {
            'src/app.js': baseApp,
            'src/extra.js': 'export const extra = true;\n',
        });

    const patched = 'export const v = 2;\n';
    await writeFile(path.join(wc, 'src/app.js'), patched);
    const patchText = call('diff', '--', 'src/app.js');
    call('revert', '-R', '--', 'src');

    const id1 = await commitSvnCandidate(wc, call, {
        slug: 'p1-04-sneaky-subpath',
        baseRev,
        binding,
        patchText,
        targetFiles: ['src/app.js'],
    });
    const id2 = await commitSvnCandidate(wc, call, {
        slug: 'p1-04-sneaky-delete',
        baseRev,
        binding,
        patchText,
        targetFiles: ['src/app.js'],
    });

    const store = new ReviewStore(wc);

    // 1) 门禁偷跑子路径 svn commit src/app.js（WC 根 `.` revision 不变，但 maxWcRev 推进）
    const outSubpath = await runApprovalTransaction(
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
            jobId: 'p1-04-subpath-job',
            log: () => {},
            sharedSource: async () => new SvnBaseCandidateSource(wc),
            runGates: async () => {
                call('commit', '-qm', 'rogue gate subpath commit', '--', 'src/app.js');
                return [
                    {
                        command: 'node --version',
                        exitCode: 0,
                        durationMs: 5,
                        passed: true,
                        timedOut: false,
                        outputTail: '',
                        processTreeStopped: true,
                    },
                ];
            },
        },
        {
            id: id1,
            guard: { expectedRevision: 1, expectedOwner: 'tester', expectedUpdatedAt: TS },
            optionId: 'opt-a',
            patchId: 1,
            confirmedDecisions: [],
            waivedDecisions: [],
            actor: 'tester',
        },
    );

    assert.equal(outSubpath.status, 'RECOVERY_REQUIRED', JSON.stringify(outSubpath));
    assert.equal(outSubpath.reason, 'SYNC_STATE_UNKNOWN');
    assert.match(outSubpath.detail, /最大 revision 发生变化/);
    assert.ok(recoveryStore.blockerFor(wc), '门禁偷跑提交后必须持久化恢复阻塞');
    assert.match(
        call('cat', '-r', 'HEAD', '--', `.ai-review/${id1}/review.md`),
        /^status: pending$/m,
        '严禁在业务已被偷跑提交后把 review.md 分裂为第二次提交关闭',
    );

    // 2) 恢复现场并使用独立 recoveryStore 验证 WC-NG 删除偷跑提交（不推进父目录 revision）同样被步骤 9 拦截
    call('update', '-q');
    await writeFile(path.join(wc, 'src/app.js'), baseApp);
    call('commit', '-qm', 'restore app for case 2', '--', 'src/app.js');
    call('update', '-q');
    const recoveryStore2 = new RepoRecoveryStore(
        path.join(path.dirname(wc), 'recovery-case2.json'),
    );
    await recoveryStore2.load();

    const outDelete = await runApprovalTransaction(
        {
            store,
            vcs,
            recoveryStore: recoveryStore2,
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
            jobId: 'p1-04-delete-job',
            log: () => {},
            sharedSource: async () => new SvnBaseCandidateSource(wc),
            runGates: async () => {
                call('delete', '--force', '--', 'src/extra.js');
                call('commit', '-qm', 'rogue gate delete commit', '--', 'src/extra.js');
                return [
                    {
                        command: 'node --version',
                        exitCode: 0,
                        durationMs: 5,
                        passed: true,
                        timedOut: false,
                        outputTail: '',
                        processTreeStopped: true,
                    },
                ];
            },
        },
        {
            id: id2,
            guard: { expectedRevision: 1, expectedOwner: 'tester', expectedUpdatedAt: TS },
            optionId: 'opt-a',
            patchId: 1,
            confirmedDecisions: [],
            waivedDecisions: [],
            actor: 'tester',
        },
    );

    assert.equal(outDelete.status, 'RECOVERY_REQUIRED', JSON.stringify(outDelete));
    assert.equal(outDelete.reason, 'SYNC_STATE_UNKNOWN');
    assert.match(outDelete.detail, /删除路径偷跑提交/);
    assert.match(
        call('cat', '-r', 'HEAD', '--', `.ai-review/${id2}/review.md`),
        /^status: pending$/m,
    );
});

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
            canMerge: true,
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

    assert.equal(outMaterial.status, 'FALLBACK_TO_PENDING', JSON.stringify(outMaterial));
    assert.equal(outMaterial.reason, 'MATERIAL_CHANGE');
    assert.equal(outMaterial.newRevision, 2);
    assert.equal(
        (await vcs.ensureCleanWorkspace()).clean,
        true,
        'material_change 后业务工作区必须完整还原',
    );

    // 验证新生成的 002.patch 被提交进 SVN 且可再次获批并完整落地
    const detail2 = await store.get(id, await vcs.getCurrentBase(), new SvnBaseCandidateSource(wc));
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
    assert.match(await readFile(path.join(wc, 'src/app.js'), 'utf8'), /line 3 material-resolved/);
});
