import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { describe } from 'node:test';
import { runApprovalTransaction } from '../packages/dsh-plugin/dist/host/approval/transaction.js';
import {
    readSvnApprovalBinding,
    stampSvnApprovalSource,
} from '../packages/dsh-plugin/dist/host/vcs/svn-approval-source.js';
import {
    loadReviewers,
    parseReviewersYaml,
} from '../packages/dsh-plugin/dist/host/domain/reviewers.js';
import {
    DEFAULT_SETTINGS,
    inspectVcsDirectory,
    validateSettings,
} from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { SvnBaseCandidateSource } from '../packages/dsh-plugin/dist/host/store/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import {
    buildShadowExcludeContent,
    checkShadowWhitelist,
    ensureSvnShadowBaseline,
    resolveShadowGitDir,
    validateExternalShadowGitPath,
} from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { createVcs } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { cloneEmptySvnRepo, passGatesStub, runCommand, testConcurrency } from './helpers.mjs';
import { reviewFixture, sha256Hex } from './fixtures/contract.mjs';

const TS = '2026-11-27T10:00:00+08:00';

async function createLiveSvnFixture(t, files = {}) {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase2b-svn-'));
    const shadowRoot = path.join(parent, 'shadow-store');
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
    return { parent, wc, shadowRoot, call, vcs, baseRev, binding };
}

async function commitSvnCandidate(wc, call, opts) {
    const dir = `.ai-review/2026-11/${opts.slug}`;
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
            title: `core: ${opts.slug}`,
            module: 'core',
            baseRevision: opts.baseRev,
            createdAt: TS,
            updatedAt: TS,
            targetFiles: JSON.stringify(opts.targetFiles),
            patches: patchesYaml,
            gateChecks: JSON.stringify(opts.gateChecks ?? ['node --version']),
            commitMessage: `core: ${opts.slug}`,
        }),
    );
    call('add', '--force', '--parents', '--', '.ai-review');
    call('commit', '-qm', `add candidate ${opts.slug}`);
    call('update', '-q');
    return `2026-11/${opts.slug}`;
}

describe('Phase 2B SVN 影子 Git 并发用例', { concurrency: testConcurrency(4) }, () => {
    test('Phase 2B: 嵌套 include_paths 规则生成、reviewers.yml shadow_git 解析与 .svn/.git 共存阻断', async (t) => {
        const root = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase2b-rules-'));
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
        await mkdir(path.join(root, 'Assets', 'Scripts'), { recursive: true });
        await mkdir(path.join(root, 'Assets', 'Config'), { recursive: true });
        await mkdir(path.join(root, 'config'), { recursive: true });
        await writeFile(path.join(root, 'config', 'app.json'), '{}\n');

        const parsed = parseReviewersYaml(
            [
                'default_owner: alice',
                'shadow_git:',
                '  include_paths: ["Assets/Scripts", "Assets/Config", "config/app.json"]',
                '  exclude_paths: ["*.generated.ts"]',
                '  max_file_bytes: 1048576',
                '  max_total_files: 1000',
                '  max_total_bytes: 10485760',
            ].join('\n'),
        );
        assert.equal(parsed.valid, true, JSON.stringify(parsed.errors));
        assert.deepEqual(parsed.shadowGit.includePaths, [
            'Assets/Scripts',
            'Assets/Config',
            'config/app.json',
        ]);
        assert.equal(parsed.shadowGit.maxFileBytes, 1048576);

        const exclude = await buildShadowExcludeContent(root, parsed.shadowGit);
        const lines = exclude.trim().split('\n');
        assert.ok(lines.includes('/*'));
        assert.ok(lines.includes('!/Assets/'));
        assert.ok(lines.includes('/Assets/*'));
        assert.ok(lines.includes('!/Assets/Scripts/'));
        assert.ok(lines.includes('!/Assets/Config/'));
        assert.ok(lines.includes('!/config/app.json'));
        assert.ok(
            lines.indexOf('/Assets/*') < lines.indexOf('!/Assets/Scripts/'),
            '父级再忽略必须位于子目录反选之前',
        );
        assert.ok(
            lines.indexOf('/Assets/*') < lines.indexOf('!/Assets/Config/'),
            '多条嵌套白名单不得被二次 /Assets/* 覆盖',
        );
        assert.ok(
            lines.indexOf('.svn') > lines.indexOf('!/Assets/Scripts/'),
            '强制排除必须位于末尾不可覆盖',
        );
        assert.ok(
            lines.includes('.git') && lines.includes('**/.git'),
            '强制排除不带尾斜杠以同时覆盖 .git 目录与指针文件',
        );

        // 嵌套深度差 >= 2 的重叠 include_paths（如 Assets 与 Assets/Scripts/Core）不应发射 /Assets/Scripts/* 误杀 Assets/Scripts/Other.cs
        await mkdir(path.join(root, 'Assets', 'Scripts', 'Core'), { recursive: true });
        const nestedExclude = await buildShadowExcludeContent(root, {
            ...parsed.shadowGit,
            includePaths: ['Assets', 'Assets/Scripts/Core'],
        });
        const nestedLines = nestedExclude.trim().split('\n');
        assert.ok(nestedLines.includes('!/Assets/'));
        assert.ok(nestedLines.includes('!/Assets/**'));
        assert.equal(
            nestedLines.includes('/Assets/Scripts/*'),
            false,
            '已被父目录全量覆盖的深层子路径不得生成误杀通配规则',
        );

        // 非法 include_paths（越界或强制排除目录）必须在 parseReviewersYaml 阶段拦截
        const invalidPaths = parseReviewersYaml(
            'default_owner: alice\nshadow_git:\n  include_paths: ["../escape", ".git/hooks"]\n',
        );
        assert.equal(invalidPaths.valid, false);

        // 同时存在 .svn 与 .git 时 auto 必须阻断，显式指定 svn/git 放行
        await mkdir(path.join(root, '.svn'));
        await mkdir(path.join(root, '.git'));
        const inspected = inspectVcsDirectory(root);
        assert.equal(inspected.ambiguous, true);
        assert.equal(inspected.vcsType, null);

        const autoVal = await validateSettings({
            ...DEFAULT_SETTINGS,
            repoRoot: root,
            owner: 'alice',
            vcsType: 'auto',
        });
        assert.equal(autoVal.ok, false);
        assert.match(autoVal.errors.join('\n'), /同时存在 \.svn 与 \.git/);

        const svnVal = await validateSettings({
            ...DEFAULT_SETTINGS,
            repoRoot: root,
            owner: 'alice',
            vcsType: 'svn',
        });
        assert.equal(svnVal.ok, true, JSON.stringify(svnVal.errors));
        assert.equal(svnVal.vcsType, 'svn');

        // shadowGitRoot 落在 repoRoot 内部时，validateSettings、validateExternalShadowGitPath 与 resolveShadowGitDir 均必须拒绝
        const insideShadow = path.join(root, 'nested-shadow');
        const insideVal = await validateSettings({
            ...DEFAULT_SETTINGS,
            repoRoot: root,
            owner: 'alice',
            vcsType: 'svn',
            shadowGitRoot: insideShadow,
        });
        assert.equal(insideVal.ok, false);
        assert.match(insideVal.errors.join('\n'), /不能位于仓库工作副本内部/);
        const insidePathCheck = await validateExternalShadowGitPath(root, insideShadow);
        assert.equal(insidePathCheck.ok, false);
        assert.match(insidePathCheck.detail, /不能位于项目工作副本/);
        await assert.rejects(resolveShadowGitDir(root, insideShadow), /不能位于项目工作副本/);
    });

    test('Phase 2B: 真机 SVN 外部影子 Git 乱序合并（含新增/删除/二进制）、零内部 .git 污染、删后按需重建 Base 与来源不匹配拦截', async (t) => {
        const baseText =
            Array.from({ length: 16 }, (_, i) => `line ${String(i + 1)}`).join('\n') + '\n';
        const { wc, shadowRoot, call, vcs, baseRev, binding } = await createLiveSvnFixture(t, {
            'src/app.js': baseText,
            'src/old.js': 'export const old = 1;\n',
            '.ai-review/reviewers.yml':
                'default_owner: tester\nshadow_git:\n  include_paths: ["src"]\n',
        });

        // 审查起点建立外部影子 Git Base 快照
        const baseline = await ensureSvnShadowBaseline({
            svnRoot: wc,
            currentSvnRev: baseRev,
            shadowGitRoot: shadowRoot,
            config: (await loadReviewers(wc)).shadowGit,
        });
        assert.equal(baseline.ok, true, JSON.stringify(baseline));
        assert.equal(existsSync(path.join(wc, '.git')), false, '严禁在 SVN 工作副本内部创建 .git');
        const shadowDirInfo = await resolveShadowGitDir(wc, shadowRoot);
        assert.equal(existsSync(shadowDirInfo.metaPath), true);

        // 构造补丁 1（改第 3 行）与补丁 2（基于同一 baseRev：改第 12 行 + 新增 src/added.js + 删除 src/old.js + 新增二进制 src/blob.dat）
        const p1Lines = baseText.split('\n');
        p1Lines[2] = 'line 3 patched-by-1';
        await writeFile(path.join(wc, 'src', 'app.js'), p1Lines.join('\n'));
        const patch1 = call('diff', '--', 'src/app.js');
        call('revert', '-R', '--', 'src');

        const p2Lines = baseText.split('\n');
        p2Lines[11] = 'line 12 patched-by-2';
        // 用临时 Git 仓库精确生成包含修改/新增/删除/二进制的统一补丁
        const genDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase2b-gen-'));
        t.after(() => rm(genDir, { recursive: true, force: true }));
        runCommand('git', ['init', '-q'], genDir);
        runCommand('git', ['config', 'user.name', 't'], genDir);
        runCommand('git', ['config', 'user.email', 't@t'], genDir);
        await mkdir(path.join(genDir, 'src'), { recursive: true });
        await writeFile(path.join(genDir, 'src', 'app.js'), baseText);
        await writeFile(path.join(genDir, 'src', 'old.js'), 'export const old = 1;\n');
        runCommand('git', ['add', '.'], genDir);
        runCommand('git', ['commit', '-qm', 'base'], genDir);
        await writeFile(path.join(genDir, 'src', 'app.js'), p2Lines.join('\n'));
        await writeFile(path.join(genDir, 'src', 'added.js'), 'export const added = 2;\n');
        await writeFile(
            path.join(genDir, 'src', 'blob.dat'),
            Buffer.from([0x00, 0x01, 0x7f, 0xff, 0x42]),
        );
        await rm(path.join(genDir, 'src', 'old.js'));
        runCommand('git', ['add', '-A'], genDir);
        const patch2 = runCommand('git', ['diff', '--cached', '--binary'], genDir).stdout;

        // 验证 SVN 只读 checkPatch 对二进制补丁有效
        const tmpBinPatch = path.join(genDir, 'bin.patch');
        await writeFile(tmpBinPatch, patch2);
        const binCheck = await vcs.checkPatch(tmpBinPatch);
        assert.equal(binCheck.ok, true, JSON.stringify(binCheck));

        const id1 = await commitSvnCandidate(wc, call, {
            slug: 'svn-shadow-p1',
            baseRev,
            binding,
            patchText: patch1,
            targetFiles: ['src/app.js'],
        });
        const id2 = await commitSvnCandidate(wc, call, {
            slug: 'svn-shadow-p2',
            baseRev,
            binding,
            patchText: patch2,
            targetFiles: ['src/app.js', 'src/added.js', 'src/old.js', 'src/blob.dat'],
        });

        const store = new ReviewStore(wc);
        const settings = {
            ...DEFAULT_SETTINGS,
            repoRoot: wc,
            vcsType: 'svn',
            shadowGitRoot: shadowRoot,
            owner: 'tester',
            runner: 'manual',
            autoFixOnFailure: false,
            syncBeforeApprove: false,
        };
        const approve = (id, opts = {}) =>
            runApprovalTransaction(
                {
                    store,
                    vcs,
                    settings: { ...settings, ...(opts.settings ?? {}) },
                    jobId: `svn-shadow-${id}`,
                    log: () => {},
                    runGates: passGatesStub,
                    sharedSource: async () => new SvnBaseCandidateSource(wc),
                    ...(opts.runModeC ? { runModeC: opts.runModeC } : {}),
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

        // 先批准补丁 1（严格应用成功并推进影子 Git）
        const res1 = await approve(id1);
        assert.equal(res1.status, 'COMMITTED', JSON.stringify(res1));

        // 彻底删除外部影子 Git 目录，模拟跨机迁移/首次建库，测试按需 svn cat 重建 Base 并合并新增/删除/二进制补丁 2！
        await rm(shadowRoot, { recursive: true, force: true });
        assert.equal(existsSync(shadowDirInfo.shadowDir), false);

        const res2 = await approve(id2);
        assert.equal(res2.status, 'COMMITTED', JSON.stringify(res2));
        assert.equal(
            existsSync(path.join(wc, '.git')),
            false,
            '合并落地后 SVN 工作副本内部绝不可出现 .git',
        );
        assert.equal(
            await readFile(path.join(wc, 'src', 'added.js'), 'utf8'),
            'export const added = 2;\n',
        );
        assert.deepEqual(
            await readFile(path.join(wc, 'src', 'blob.dat')),
            Buffer.from([0x00, 0x01, 0x7f, 0xff, 0x42]),
        );
        await assert.rejects(readFile(path.join(wc, 'src', 'old.js')), { code: 'ENOENT' });
        const finalApp = await readFile(path.join(wc, 'src', 'app.js'), 'utf8');
        assert.match(finalApp, /line 3 patched-by-1/);
        assert.match(finalApp, /line 12 patched-by-2/);

        // 来源 uuid 不匹配 -> 返 FALLBACK_TO_PENDING / PATCH_CONFLICT 且不唤起 Mode C
        const idMismatch = await commitSvnCandidate(wc, call, {
            slug: 'svn-shadow-mismatch',
            baseRev,
            binding: {
                uuid: '00000000-0000-0000-0000-000000000000',
                relativeUrl: binding.relativeUrl,
            },
            patchText: patch1,
            targetFiles: ['src/app.js'],
        });
        await rm(shadowRoot, { recursive: true, force: true });
        let modeCCalled = false;
        const resMismatch = await approve(idMismatch, {
            settings: { runner: 'external', autoFixOnFailure: true },
            runModeC: async () => {
                modeCCalled = true;
                return {
                    ok: true,
                    assistantText: '{"verdict":"equivalent","summary":"x"}',
                    outputTail: '',
                };
            },
        });
        assert.equal(modeCCalled, false);
        assert.equal(resMismatch.status, 'FALLBACK_TO_OPEN', JSON.stringify(resMismatch));
        assert.equal(resMismatch.reason, 'PATCH_CONFLICT');
    });

    test('Phase 2B: SVN 体积护栏超限与白名单越界拦截（ABORTED / INVALID_CANDIDATE）', async (t) => {
        const baseText =
            Array.from({ length: 12 }, (_, i) => `row ${String(i + 1)}`).join('\n') + '\n';
        const { wc, shadowRoot, call, vcs, baseRev, binding } = await createLiveSvnFixture(t, {
            'src/app.js': baseText,
            'assets/huge.dat': Buffer.alloc(4096, 0x61),
            '.ai-review/reviewers.yml':
                'default_owner: tester\nshadow_git:\n  max_file_bytes: 1024\n',
        });

        // 制造一个需要走三方合并的补丁
        const modified = baseText.replace('row 10', 'row 10 edited');
        await writeFile(path.join(wc, 'src', 'app.js'), modified);
        const patch = call('diff', '--', 'src/app.js');
        call('revert', '-R', '--', 'src');

        const id = await commitSvnCandidate(wc, call, {
            slug: 'svn-guardrail',
            baseRev,
            binding,
            patchText: patch,
            targetFiles: ['src/app.js'],
        });
        // 让相邻上下文行（row 8，距离 row 10 仅 2 行，落在 3 行 hunk 上下文内）变更，使严格应用失败并触发影子 Git 首次建库预检
        await writeFile(
            path.join(wc, 'src', 'app.js'),
            baseText.replace('row 8', 'row 8 upstream'),
        );
        call('commit', '-qm', 'upstream edit');
        call('update', '-q');

        const store = new ReviewStore(wc);
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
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
                jobId: 'svn-guardrail-job',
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
        assert.equal(outcome.status, 'ABORTED', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'INVALID_CANDIDATE');
        assert.match(outcome.message, /shadow_git\.include_paths/);

        // 2) 配置白名单仅含 ["other"] 时，触及 src/app.js 的补丁必须被白名单防漏拦截 -> ABORTED / INVALID_CANDIDATE
        await writeFile(
            path.join(wc, '.ai-review', 'reviewers.yml'),
            'default_owner: tester\nshadow_git:\n  include_paths: ["other"]\n',
        );
        call('commit', '-qm', 'narrow whitelist');
        call('update', '-q');
        const outWhitelist = await runApprovalTransaction(
            {
                store,
                vcs,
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
                jobId: 'svn-whitelist-job',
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
        assert.equal(outWhitelist.status, 'ABORTED', JSON.stringify(outWhitelist));
        assert.equal(outWhitelist.reason, 'INVALID_CANDIDATE');
        assert.match(outWhitelist.message, /白名单之外/);
    });

    test('Phase 2B: SVN 影子 Git 合并后门禁失败按归属精确回滚，删除补丁新增文件但完整保留并发草稿', async (t) => {
        const baseText =
            Array.from({ length: 16 }, (_, i) => `line ${String(i + 1)}`).join('\n') + '\n';
        const { wc, shadowRoot, call, vcs, baseRev, binding } = await createLiveSvnFixture(t, {
            'src/app.js': baseText,
            '.ai-review/reviewers.yml':
                'default_owner: tester\nshadow_git:\n  include_paths: ["src"]\n',
        });

        // 补丁基于 baseRev：改第 12 行 + 新增 src/patch-created.js
        const genDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase2b-draft-'));
        t.after(() => rm(genDir, { recursive: true, force: true }));
        runCommand('git', ['init', '-q'], genDir);
        runCommand('git', ['config', 'user.name', 't'], genDir);
        runCommand('git', ['config', 'user.email', 't@t'], genDir);
        await mkdir(path.join(genDir, 'src'), { recursive: true });
        await writeFile(path.join(genDir, 'src', 'app.js'), baseText);
        runCommand('git', ['add', '.'], genDir);
        runCommand('git', ['commit', '-qm', 'base'], genDir);
        await writeFile(
            path.join(genDir, 'src', 'app.js'),
            baseText.replace('line 12', 'line 12 patched'),
        );
        await writeFile(
            path.join(genDir, 'src', 'patch-created.js'),
            'export const temp = true;\n',
        );
        runCommand('git', ['add', '-A'], genDir);
        const patch = runCommand('git', ['diff', '--cached'], genDir).stdout;

        const id = await commitSvnCandidate(wc, call, {
            slug: 'svn-draft-protect',
            baseRev,
            binding,
            patchText: patch,
            targetFiles: ['src/app.js', 'src/patch-created.js'],
            gateChecks: ['node -e "process.exit(9)"'],
        });
        // 修改第 2 行迫使进入影子 Git 三方合并
        const upstreamText = baseText.replace('line 2', 'line 2 upstream');
        await writeFile(path.join(wc, 'src', 'app.js'), upstreamText);
        call('commit', '-qm', 'upstream edit');
        call('update', '-q');

        const draftFile = path.join(wc, 'concurrent-user-draft.txt');
        const store = new ReviewStore(wc);
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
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
                jobId: 'svn-draft-protect-job',
                log: (line) => {
                    if (line.includes('步骤 8')) {
                        void writeFile(draftFile, '用户并发草稿，绝不能删除');
                    }
                },
                sharedSource: async () => new SvnBaseCandidateSource(wc),
                runGates: async () => {
                    await writeFile(draftFile, '用户并发草稿，绝不能删除');
                    return [
                        {
                            command: 'node -e "process.exit(9)"',
                            exitCode: 9,
                            durationMs: 10,
                            passed: false,
                            processTreeStopped: true,
                        },
                    ];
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

        assert.equal(outcome.status, 'RECOVERY_REQUIRED', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'RESTORE_INCOMPLETE');
        // 补丁修改被还原，补丁新增文件被清理，但范围外并发草稿必须完整保留！
        assert.equal(await readFile(path.join(wc, 'src', 'app.js'), 'utf8'), upstreamText);
        await assert.rejects(readFile(path.join(wc, 'src', 'patch-created.js')), {
            code: 'ENOENT',
        });
        assert.equal(await readFile(draftFile, 'utf8'), '用户并发草稿，绝不能删除');
    });

    test('Phase 2B: stampSvnApprovalSource 保留新增/二进制补丁来源绑定，checkPatch 物理无视并存 .git，且 Mode C 可解决 SVN 影子 Git 冲突并原子提交', async (t) => {
        const baseText = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n') + '\n';
        const { wc, shadowRoot, call, vcs, baseRev, binding } = await createLiveSvnFixture(t, {
            'src/app.js': baseText,
            '.ai-review/reviewers.yml':
                'default_owner: tester\nshadow_git:\n  include_paths: ["src"]\n',
        });

        // 1) stampSvnApprovalSource 对含新增文本 + 新增二进制文件的补丁必须保留有效 svn_approval_source
        const genDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase2b-bin-'));
        t.after(() => rm(genDir, { recursive: true, force: true }));
        runCommand('git', ['init', '-q'], genDir);
        runCommand('git', ['config', 'user.name', 't'], genDir);
        runCommand('git', ['config', 'user.email', 't@t'], genDir);
        await mkdir(path.join(genDir, 'src'), { recursive: true });
        await writeFile(path.join(genDir, 'src', 'app.js'), baseText);
        runCommand('git', ['add', '.'], genDir);
        runCommand('git', ['commit', '-qm', 'base'], genDir);
        await writeFile(
            path.join(genDir, 'src', 'app.js'),
            baseText.replace('line 3', 'line 3 candidate'),
        );
        await writeFile(
            path.join(genDir, 'src', 'new-bin.dat'),
            Buffer.from([0x00, 0x11, 0xfe, 0xff]),
        );
        runCommand('git', ['add', '-A'], genDir);
        const binPatch = runCommand('git', ['diff', '--cached', '--binary'], genDir).stdout;

        const entry = {
            id: 1,
            patch: '001.patch',
            optionId: 'opt-a',
            baseRevision: baseRev,
            author: 'ai',
            sha256: sha256Hex(binPatch),
        };
        const changed = await stampSvnApprovalSource(vcs, entry, ['src/app.js', 'src/new-bin.dat']);
        assert.equal(changed, true);
        assert.deepEqual(entry.svnApprovalSource, {
            uuid: binding.uuid,
            relativeUrl: binding.relativeUrl,
        });

        // 2) 在 SVN 工作副本内故意放一个并存的 .git 目录（含无效索引），验证 checkPatch 物理隔离并存 .git
        const coexistingGit = path.join(wc, '.git');
        await mkdir(coexistingGit, { recursive: true });
        await writeFile(path.join(coexistingGit, 'HEAD'), 'ref: refs/heads/unrelated\n');
        const patchFile = path.join(genDir, 'bin.patch');
        await writeFile(patchFile, binPatch);
        const isolatedCheck = await vcs.checkPatch(patchFile);
        assert.equal(isolatedCheck.ok, true, JSON.stringify(isolatedCheck));
        await rm(coexistingGit, { recursive: true, force: true });

        // 3) 真实冲突场景：补丁改 line 3，上游同步也改 line 3；验证 Mode C 看到冲突标记并解决后原子提交 SVN
        const conflictPatchText = [
            'diff --git a/src/app.js b/src/app.js',
            '--- a/src/app.js',
            '+++ b/src/app.js',
            '@@ -1,5 +1,5 @@',
            ' line 1',
            ' line 2',
            '-line 3',
            '+line 3 from-patch',
            ' line 4',
            ' line 5',
            '',
        ].join('\n');
        const id = await commitSvnCandidate(wc, call, {
            slug: 'svn-mode-c-conflict',
            baseRev,
            binding,
            patchText: conflictPatchText,
            targetFiles: ['src/app.js'],
        });
        await writeFile(
            path.join(wc, 'src', 'app.js'),
            baseText.replace('line 3', 'line 3 from-upstream'),
        );
        call('commit', '-qm', 'upstream conflicting edit');
        call('update', '-q');

        let sawConflictMarkers = false;
        const store = new ReviewStore(wc);
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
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
                jobId: 'svn-mode-c-job',
                log: () => {},
                sharedSource: async () => new SvnBaseCandidateSource(wc),
                runModeC: async () => {
                    const conflicted = await readFile(path.join(wc, 'src', 'app.js'), 'utf8');
                    sawConflictMarkers =
                        conflicted.includes('<<<<<<<') && conflicted.includes('>>>>>>>');
                    await writeFile(
                        path.join(wc, 'src', 'app.js'),
                        baseText.replace('line 3', 'line 3 merged-both'),
                    );
                    return {
                        ok: true,
                        assistantText: JSON.stringify({
                            verdict: 'equivalent',
                            summary: '合并了上游与补丁对第 3 行的改动',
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

        assert.equal(sawConflictMarkers, true, 'Mode C 必须看到影子 Git 写入的冲突标记');
        assert.equal(outcome.status, 'COMMITTED', JSON.stringify(outcome));
        assert.equal(existsSync(path.join(wc, '.git')), false, 'Mode C 提交后仍严禁存在内部 .git');
        assert.match(await readFile(path.join(wc, 'src', 'app.js'), 'utf8'), /line 3 merged-both/);
    });

    test('Phase 2B (R06): SVN 无上下文漂移严格应用路径在首次修改工作区前拦截 shadow_git 白名单外与排除文件', async (t) => {
        const baseText = ['line 1', 'line 2', 'line 3', 'line 4'].join('\n') + '\n';
        const { wc, shadowRoot, call, vcs, baseRev, binding } = await createLiveSvnFixture(t, {
            'src/app.js': baseText,
            'other/readme.txt': 'hello\n',
            '.ai-review/reviewers.yml':
                'default_owner: tester\nshadow_git:\n  include_paths: ["other"]\n',
        });

        // 制造一个在当前工作副本无上下文漂移（svn patch 严格应用本可直接成功）的补丁
        const patchedText = baseText.replace('line 2', 'line 2 strict-patched');
        await writeFile(path.join(wc, 'src', 'app.js'), patchedText);
        const patchText = call('diff', '--', 'src/app.js');
        call('revert', '-R', '--', 'src');

        const id = await commitSvnCandidate(wc, call, {
            slug: 'svn-strict-whitelist',
            baseRev,
            binding,
            patchText,
            targetFiles: ['src/app.js'],
        });

        const store = new ReviewStore(wc);
        const approve = (jobId) =>
            runApprovalTransaction(
                {
                    store,
                    vcs,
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
                    jobId,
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

        // 1) shadow_git.include_paths: ["other"] 必须拦截触及 src/app.js 的严格应用，不触碰工作区且不建影子库
        const blockedWhitelist = await approve('svn-strict-whitelist-blocked');
        assert.equal(blockedWhitelist.status, 'ABORTED', JSON.stringify(blockedWhitelist));
        assert.equal(blockedWhitelist.reason, 'INVALID_CANDIDATE');
        assert.match(blockedWhitelist.message, /白名单之外/);
        assert.match(blockedWhitelist.message, /src\/app\.js/);
        assert.equal(
            (await vcs.ensureCleanWorkspace()).clean,
            true,
            '被白名单拦截后 SVN 工作副本必须保持完全干净',
        );
        assert.equal(await readFile(path.join(wc, 'src', 'app.js'), 'utf8'), baseText);
        assert.equal(existsSync(shadowRoot), false, '纯配置核验拦截不得提前创建外部影子 Git 目录');

        // 2) shadow_git.exclude_paths 命中 src/app.js 时同样在严格应用前拦截且不建影子库
        await writeFile(
            path.join(wc, '.ai-review', 'reviewers.yml'),
            'default_owner: tester\nshadow_git:\n  include_paths: ["src"]\n  exclude_paths: ["*.js"]\n',
        );
        call('commit', '-qm', 'exclude js');
        call('update', '-q');
        const blockedExclude = await approve('svn-strict-exclude-blocked');
        assert.equal(blockedExclude.status, 'ABORTED', JSON.stringify(blockedExclude));
        assert.equal(blockedExclude.reason, 'INVALID_CANDIDATE');
        assert.match(blockedExclude.message, /排除规则/);
        assert.match(blockedExclude.message, /src\/app\.js/);
        assert.equal(
            (await vcs.ensureCleanWorkspace()).clean,
            true,
            '被排除规则拦截后 SVN 工作副本必须保持完全干净',
        );
        assert.equal(
            existsSync(shadowRoot),
            false,
            '排除规则核验拦截不得提前创建外部影子 Git 目录',
        );

        // 3) shadow_git.include_paths: ["src"]（无排除命中）时，同补丁严格应用正常通过并提交
        await writeFile(
            path.join(wc, '.ai-review', 'reviewers.yml'),
            'default_owner: tester\nshadow_git:\n  include_paths: ["src"]\n',
        );
        call('commit', '-qm', 'allow src');
        call('update', '-q');
        const allowed = await approve('svn-strict-whitelist-ok');
        assert.equal(allowed.status, 'COMMITTED', JSON.stringify(allowed));
        assert.equal(await readFile(path.join(wc, 'src', 'app.js'), 'utf8'), patchedText);
        assert.equal(
            existsSync(shadowRoot),
            false,
            '严格应用成功不应触发无谓的影子 Git 首次建库扫描',
        );
    });

    test('Phase 2B (R06-P1/P2): 非法 shadow_git 或损坏 reviewers.yml 严格应用前 fail-closed；无 reviewers.yml 正常放行；gitignore 边界收紧', async (t) => {
        // 1) P2-1: 非 / 边界的 ** 仅匹配单段，字符类否定 [!...] 不匹配 /
        const nonBoundaryStar = checkShadowWhitelist(
            {
                includePaths: [],
                excludePaths: ['src/a**b.js'],
                maxFileBytes: 1,
                maxTotalFiles: 1,
                maxTotalBytes: 1,
            },
            ['src/a/x/b.js'],
        );
        assert.equal(nonBoundaryStar.ok, true, '非 / 边界的 ** 不得跨目录匹配 /');
        const singleSegStar = checkShadowWhitelist(
            {
                includePaths: [],
                excludePaths: ['src/a**b.js'],
                maxFileBytes: 1,
                maxTotalFiles: 1,
                maxTotalBytes: 1,
            },
            ['src/axb.js'],
        );
        assert.equal(singleSegStar.ok, false);

        const negClassSlash = checkShadowWhitelist(
            {
                includePaths: [],
                excludePaths: ['src/a[!x]b.js'],
                maxFileBytes: 1,
                maxTotalFiles: 1,
                maxTotalBytes: 1,
            },
            ['src/a/b.js'],
        );
        assert.equal(negClassSlash.ok, true, '字符类否定 [!...] 不得匹配路径分隔符 /');
        const negClassChar = checkShadowWhitelist(
            {
                includePaths: [],
                excludePaths: ['src/a[!x]b.js'],
                maxFileBytes: 1,
                maxTotalFiles: 1,
                maxTotalBytes: 1,
            },
            ['src/ayb.js'],
        );
        assert.equal(negClassChar.ok, false);

        // 2) P1-1: 真机 SVN 下 shadow_git 配置非法或 YAML 损坏必须 fail-closed；无 reviewers.yml 正常批准
        const baseText = ['line 1', 'line 2', 'line 3', 'line 4'].join('\n') + '\n';
        const { wc, shadowRoot, call, vcs, baseRev, binding } = await createLiveSvnFixture(t, {
            'src/app.js': baseText,
            '.ai-review/reviewers.yml':
                'default_owner: tester\nshadow_git:\n  include_paths: ["/src"]\n',
        });

        const patchedText = baseText.replace('line 2', 'line 2 fail-closed-check');
        await writeFile(path.join(wc, 'src', 'app.js'), patchedText);
        const patchText = call('diff', '--', 'src/app.js');
        call('revert', '-R', '--', 'src');

        const id = await commitSvnCandidate(wc, call, {
            slug: 'svn-invalid-shadow-cfg',
            baseRev,
            binding,
            patchText,
            targetFiles: ['src/app.js'],
        });

        const store = new ReviewStore(wc);
        const approve = (jobId) =>
            runApprovalTransaction(
                {
                    store,
                    vcs,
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
                    jobId,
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

        // 2a) 非法绝对路径 include_paths: ["/src"] -> ABORTED / INVALID_CANDIDATE 且不改工作区
        const badAbs = await approve('svn-bad-abs');
        assert.equal(badAbs.status, 'ABORTED', JSON.stringify(badAbs));
        assert.equal(badAbs.reason, 'INVALID_CANDIDATE');
        assert.match(badAbs.message, /shadow_git/);
        assert.equal((await vcs.ensureCleanWorkspace()).clean, true);
        assert.equal(await readFile(path.join(wc, 'src', 'app.js'), 'utf8'), baseText);
        assert.equal(existsSync(shadowRoot), false);

        // 2b) 非法越界路径 include_paths: ["../escape"] -> ABORTED / INVALID_CANDIDATE
        await writeFile(
            path.join(wc, '.ai-review', 'reviewers.yml'),
            'default_owner: tester\nshadow_git:\n  include_paths: ["../escape"]\n',
        );
        call('commit', '-qm', 'invalid escape include_paths');
        call('update', '-q');
        const badEscape = await approve('svn-bad-escape');
        assert.equal(badEscape.status, 'ABORTED', JSON.stringify(badEscape));
        assert.equal(badEscape.reason, 'INVALID_CANDIDATE');
        assert.match(badEscape.message, /shadow_git/);
        assert.equal((await vcs.ensureCleanWorkspace()).clean, true);

        // 2c) 损坏 YAML -> ABORTED / INVALID_CANDIDATE
        await writeFile(
            path.join(wc, '.ai-review', 'reviewers.yml'),
            'default_owner: tester\nshadow_git: [unterminated\n',
        );
        call('commit', '-qm', 'corrupt reviewers yaml');
        call('update', '-q');
        const badYaml = await approve('svn-bad-yaml');
        assert.equal(badYaml.status, 'ABORTED', JSON.stringify(badYaml));
        assert.equal(badYaml.reason, 'INVALID_CANDIDATE');
        assert.match(badYaml.message, /YAML 解析失败/);
        assert.equal((await vcs.ensureCleanWorkspace()).clean, true);

        // 2d) 删除 reviewers.yml（无配置仓库）-> 正常回落默认配置并完成严格应用提交
        call('delete', '--', '.ai-review/reviewers.yml');
        call('commit', '-qm', 'remove reviewers.yml');
        call('update', '-q');
        const noReviewers = await approve('svn-no-reviewers-ok');
        assert.equal(noReviewers.status, 'COMMITTED', JSON.stringify(noReviewers));
        assert.equal(await readFile(path.join(wc, 'src', 'app.js'), 'utf8'), patchedText);
    });
});
