import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    filterQueueItems,
    parsePatchMetadata,
    parseUnifiedDiff,
    scopeMatchesPaths,
    validateCommand,
    validateSnapshot,
} from '../packages/protocol/dist/index.js';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import {
    auditInvariantErrors,
    parseAuditMarkdown,
} from '../packages/dsh-plugin/dist/host/store/audit-archive.js';
import { hasSymlinkEscape } from '../packages/dsh-plugin/dist/host/approval/preconditions.js';
import {
    buildCommitDetails,
    composeCommitMessage,
    DETAILED_BODY_MAX_CHARS,
} from '../packages/dsh-plugin/dist/host/domain/commit-message.js';
import { commitWithThreeBranchRecovery } from '../packages/dsh-plugin/dist/host/domain/commit-recovery.js';
import { parseReviewMarkdown } from '../packages/dsh-plugin/dist/host/store/frontmatter.js';
import { quickReviewInvariants } from '../packages/dsh-plugin/dist/host/domain/invariants.js';
import { isAiReviewPath, parsePatch } from '../packages/dsh-plugin/dist/host/domain/patch.js';
import { validateReviewData } from '../packages/dsh-plugin/dist/host/domain/review-data-validation.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { runGateChecks } from '../packages/dsh-plugin/dist/host/domain/validator.js';
import { GitAdapter } from '../packages/dsh-plugin/dist/host/vcs/git.js';
import { createGitFixture, runCommand } from './helpers.mjs';
import { patchFixture, reviewFixture, writeCandidate } from './fixtures/contract.mjs';

test('Phase1 P0-7: GIT binary patch 空行后非 diff --git 块不得绕过禁止路径与模式校验', () => {
    const crafted = [
        'diff --git a/assets/icon.bin b/assets/icon.bin',
        'index 1111111..2222222 100644',
        'GIT binary patch',
        'literal 4',
        'LcmZQzU|<0R00000',
        '',
        '--- a/.ai-review/evil.md',
        '+++ b/.ai-review/evil.md',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        '',
    ].join('\n');
    const parsed = parsePatch(crafted);
    assert.equal(parsed.binary, true);
    assert.ok(parsed.paths.includes('assets/icon.bin'));
    assert.ok(parsed.paths.includes('.ai-review/evil.md'), '空行后的 .ai-review 路径必须被检出');
    assert.ok(parsed.paths.some(isAiReviewPath));

    // P0-1 审查回归：无空行伪 literal 块及紧跟非 base85 补丁头均不得绕过禁止路径与 UI 渲染
    const noBlankLiteralBypass = [
        'diff --git a/src/ok.ts b/src/ok.ts',
        '--- a/src/ok.ts',
        '+++ b/src/ok.ts',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        'GIT binary patch',
        'literal 4',
        '--- a/.ai-review/reviewers.yml',
        '+++ b/.ai-review/reviewers.yml',
        '@@ -1 +1 @@',
        '-default_owner: tester',
        '+default_owner: evil',
        '',
    ].join('\n');
    const parsedNoBlank = parsePatch(noBlankLiteralBypass);
    assert.ok(
        parsedNoBlank.paths.includes('.ai-review/reviewers.yml'),
        '伪 literal 无空行后必须检出 .ai-review/reviewers.yml',
    );
    assert.ok(
        parseUnifiedDiff(noBlankLiteralBypass).some((f) => f.path === '.ai-review/reviewers.yml'),
    );

    const directAfterMarker = [
        'diff --git a/src/ok.ts b/src/ok.ts',
        '--- a/src/ok.ts',
        '+++ b/src/ok.ts',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        'GIT binary patch',
        '--- a/.ai-review/reviewers.yml',
        '+++ b/.ai-review/reviewers.yml',
        '@@ -1 +1 @@',
        '-default_owner: tester',
        '+default_owner: evil',
        '',
    ].join('\n');
    assert.ok(parsePatch(directAfterMarker).paths.includes('.ai-review/reviewers.yml'));

    // 合法双段 GIT binary patch（前向 + 反向 literal/delta）正常解析
    const validDualBinary = [
        'diff --git a/assets/logo.bin b/assets/logo.bin',
        'index 1111111..2222222 100644',
        'GIT binary patch',
        'literal 4',
        'LcmZQzU|<0R00000',
        '',
        'literal 0',
        'HcmV?d00001',
        '',
    ].join('\n');
    const dual = parsePatchMetadata(validDualBinary);
    assert.deepEqual(dual.paths, ['assets/logo.bin']);
    assert.equal(dual.binary, true);

    // SVN Index 保留 a/ 前缀不被误剥，且 Binary files / svn:special / 120000 模式被检出
    const svnPatch = [
        'Index: a/nested.ts',
        '===================================================================',
        '--- a/nested.ts\t(revision 1)',
        '+++ a/nested.ts\t(working copy)',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        'Property changes on: a/link',
        '___________________________________________________________________',
        'Added: svn:special',
        '## -0,0 +1 ##',
        '+*',
    ].join('\n');
    const svnParsed = parsePatch(svnPatch);
    assert.ok(svnParsed.paths.includes('a/nested.ts'), 'SVN 路径不得错误剥离 a/ 前缀');
    assert.ok(svnParsed.paths.includes('a/link'));
    assert.ok(svnParsed.unsafeModes.includes('svn:special'));

    const binaryFilesPatch = 'Binary files "a/dir/my file.png" and "b/dir/my file.png" differ\n';
    const binParsed = parsePatch(binaryFilesPatch);
    assert.equal(binParsed.binary, true);
    assert.ok(binParsed.paths.includes('dir/my file.png'));

    // 嵌套深度禁止路径拦截
    assert.equal(isAiReviewPath('packages/foo/node_modules/bar.js'), true);
    assert.equal(isAiReviewPath('sub/.tmp/temp.txt'), true);
    assert.equal(isAiReviewPath('sub/.ai-review/review.md'), true);

    // parseUnifiedDiff 空上下文行保持行号连续
    const diffWithEmptyCtx = [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,3 +1,3 @@',
        ' line1',
        '',
        '-old',
        '+new',
    ].join('\n');
    const files = parseUnifiedDiff(diffWithEmptyCtx);
    assert.equal(files.length, 1);
    const ctxLines = files[0].lines.filter((l) => l.kind === 'context');
    assert.equal(ctxLines.length, 2);
    assert.equal(ctxLines[1].oldNo, 2);
    assert.equal(ctxLines[1].newNo, 2);
});

test('Phase1 Protocol: filterQueueItems 保留 broken、dir 按路径段匹配、text 覆盖 owner/tags/ticket，validateCommand/Snapshot 收紧', () => {
    const items = [
        {
            id: '2026-11/a',
            findingId: 'a',
            title: 'net: a',
            module: 'net',
            owner: 'alice',
            health: 'ok',
            status: 'open',
            pause: null,
            verification: null,
            resolution: null,
            tags: ['sec'],
            ticket: 'JIRA-9',
            targetFiles: ['src/a.ts'],
            createdAt: '2026-11-01T00:00:00Z',
        },
        {
            id: '2026-11/b',
            findingId: 'b',
            title: 'net: b',
            module: 'net',
            owner: 'alice',
            health: 'ok',
            status: 'closed',
            pause: null,
            verification: null,
            resolution: 'approved',
            tags: [],
            ticket: null,
            targetFiles: ['src-extra/b.ts'],
            createdAt: '2026-11-02T00:00:00Z',
        },
        {
            id: '2026-11/bad',
            findingId: '',
            title: 'bad',
            module: '',
            owner: 'alice',
            health: 'broken',
            status: null,
            pause: null,
            verification: null,
            resolution: null,
            tags: [],
            ticket: null,
            targetFiles: [],
            createdAt: '',
        },
    ];
    const byStatus = filterQueueItems(items, { owner: 'alice', statuses: 'open' });
    assert.deepEqual(
        byStatus.items.map((i) => i.id),
        ['2026-11/a', '2026-11/bad'],
    );
    const byDir = filterQueueItems(items, { owner: 'alice', dir: './src/' });
    assert.deepEqual(
        byDir.items.map((i) => i.id),
        ['2026-11/a'],
    );
    const byOwnerText = filterQueueItems(items, { text: 'JIRA-9' });
    assert.deepEqual(
        byOwnerText.items.map((i) => i.id),
        ['2026-11/a'],
    );
    assert.equal(scopeMatchesPaths('./src/', ['./src/a.ts', 'other/b.ts']), true);

    assert.throws(() =>
        validateCommand({
            commandId: 'cmd1',
            requestHash: 'h',
            projectId: 'p1',
            nodeId: 'n1',
            bindingGeneration: 1,
            projectConfigRevision: 1,
            actor: { userId: 'u1', reviewIdentity: 'alice' },
            operation: 'comments',
            guard: { expectedRevision: 1, expectedOwner: 'alice', expectedUpdatedAt: 'not-a-date' },
            payload: { id: '2026-11/a', file: 'src/a.ts', line: 1, content: 'hi' },
            createdAt: '2026-11-01T00:00:00Z',
        }),
    );
    assert.throws(() =>
        validateCommand({
            commandId: 'cmd2',
            requestHash: 'h',
            projectId: 'p1',
            nodeId: 'n1',
            bindingGeneration: 1,
            projectConfigRevision: 1,
            actor: { userId: 'u1', reviewIdentity: 'alice' },
            operation: 'comments',
            guard: {
                expectedRevision: 1,
                expectedOwner: 'alice',
                expectedUpdatedAt: '2026-11-01T00:00:00Z',
            },
            payload: { id: '2026-11/a', file: 'src/a.ts', line: '1', content: 'hi' },
            createdAt: '2026-11-01T00:00:00Z',
        }),
    );

    assert.throws(() =>
        validateSnapshot({
            projectId: 'p1',
            bindingGeneration: 1,
            projectConfigRevision: 1,
            vcsSnapshot: 'abc',
            snapshotSequence: 1,
            collectedAt: '2026-11-01T00:00:00Z',
            queue: [],
            audits: [
                {
                    auditId: '20261101-000000-repo',
                    createdAt: '2026-11-01T00:00:00Z',
                    baseRevision: 'abc',
                    scope: '.',
                    trigger: 'bogus',
                    issues: [],
                },
            ],
            findings: [],
            errors: [],
        }),
    );
});

test('Phase1 YAML CORE_SCHEMA / 日历日期 / audit 标记顺序 / review 6 标题 / I5 rejected 冻结豁免', () => {
    const bareNoTz = reviewFixture('notz').replace(
        'created_at: "2026-11-01T10:00:00+08:00"',
        'created_at: 2026-11-01',
    );
    assert.throws(() => parseReviewMarkdown(bareNoTz), /ISO-8601/);

    const feb31 = reviewFixture('feb31').replace(
        'created_at: "2026-11-01T10:00:00+08:00"',
        'created_at: "2026-02-31T10:00:00Z"',
    );
    assert.throws(() => parseReviewMarkdown(feb31), /ISO-8601/);

    const reversedAudit = [
        '---',
        'schema_version: 1',
        'audit_id: 20261101-000000-repo',
        'created_at: "2026-11-01T00:00:00Z"',
        'base_revision: "abc"',
        'scope: "."',
        'trigger: manual',
        'previous_audit: null',
        'issues: []',
        '---',
        '',
        '<!-- /ai-review:audit-verification -->',
        'bad order',
        '<!-- ai-review:audit-verification -->',
    ].join('\n');
    const parsedAudit = parseAuditMarkdown(reversedAudit);
    const auditErrs = auditInvariantErrors(
        parsedAudit.meta,
        '20261101-000000-repo',
        parsedAudit.body,
    );
    assert.ok(auditErrs.some((e) => e.includes('起止顺序')));

    const missingHeading = reviewFixture('miss', {
        bodyLines: ['# 问题与影响', 'only one section'],
    });
    const dataErrs = validateReviewData(
        '.ai-review/2026-11/miss/review.md',
        Buffer.from(missingHeading, 'utf8'),
    );
    assert.ok(dataErrs.some((e) => e.includes('# 根因')));
    assert.ok(dataErrs.some((e) => e.includes('需人工判断项未填写')));

    // 非法月份 2026-13 被拒绝
    const parsedValid = parseReviewMarkdown(reviewFixture('ok'));
    const badMonthErrs = quickReviewInvariants({
        id: '2026-13/ok',
        month: '2026-13',
        slug: 'ok',
        meta: parsedValid.meta,
    });
    assert.ok(badMonthErrs.some((e) => e.includes('月份')));

    // I5 豁免：status == rejected 冻结期间追加的跨文件观察不报 broken
    const frozenRejected = reviewFixture('frozen', {
        status: 'rejected',
        rejection: '{rejected_by: tester, rejected_at: "2026-11-02T00:00:00Z", reason: "accepted"}',
        updatedAt: '2026-11-03T00:00:00Z',
        observations: [
            '',
            '  - audit_id: 20261103-000000-repo',
            '    base_revision: "2"',
            '    at: "2026-11-03T00:00:00Z"',
            '    verdict: confirmed',
            '    reason: new cross-file evidence',
            '    evidence:',
            '      - path: src/other.js',
            '        line: 5',
            '        excerpt: "boom()"',
            '        reason: "new caller"',
        ].join('\n'),
    });
    const parsedFrozen = parseReviewMarkdown(frozenRejected);
    const frozenErrs = quickReviewInvariants({
        id: '2026-11/frozen',
        month: '2026-11',
        slug: 'frozen',
        meta: parsedFrozen.meta,
    });
    assert.deepEqual(frozenErrs, []);
});

test('Phase1 P0-1 & P0-2 & 无锁 GET /diff: dirtyPaths 不截断、SVN 远端探针生效、diff 不写 .git/worktrees', async (t) => {
    const root = await createGitFixture(t);
    const vcs = new GitAdapter(root);

    // P0-1: 55 个脏文件全部返回，不被 slice(0, 50) 截断
    await mkdir(path.join(root, 'dirty-many'), { recursive: true });
    for (let i = 0; i < 55; i += 1) {
        await writeFile(path.join(root, 'dirty-many', `f${String(i)}.txt`), 'x', 'utf8');
    }
    const clean = await vcs.ensureCleanWorkspace();
    assert.equal(clean.clean, false);
    assert.equal(clean.dirtyPaths.length, 55);
    await rm(path.join(root, 'dirty-many'), { recursive: true, force: true });

    // 无锁 GET /diff 不在 .git/worktrees 创建条目
    const base = await vcs.getCurrentBase();
    const p1 = patchFixture({ to: 'export const add = (a, b) => a + b + 1;' });
    const p2 = patchFixture({ to: 'export const add = (a, b) => a + b + 2;' });
    const diff = await vcs.computeInterRevisionDiff({
        fromRevision: 1,
        toRevision: 2,
        fromBase: base,
        toBase: base,
        fromPatchPath: '001.patch',
        toPatchPath: '002.patch',
        fromPatchText: p1,
        toPatchText: p2,
    });
    assert.equal(diff.resolutionMode, 'same_base_direct');
    assert.ok(diff.unifiedDiff.includes('+export const add = (a, b) => a + b + 2;'));
    assert.equal(existsSync(path.join(root, '.git', 'worktrees')), false);

    // P0-2: 远端 SVN 探针推进且内容匹配时走 Branch 2 恢复为 committed
    let remoteProbeCalls = 0;
    let restored = false;
    const mockSvn = {
        type: 'svn',
        root,
        getCommitProbe: async () => '4',
        getRemoteCommitProbe: async (target) => {
            remoteProbeCalls += 1;
            return remoteProbeCalls <= 2 ? '4' : target === '.' ? '5' : '5';
        },
        atomicCommit: async () => ({
            success: false,
            commitRevision: null,
            outOfDate: false,
            errorOutput: 'network timeout',
        }),
        readFileAt: async (rev) => (rev === '5' ? 'expected-content' : null),
    };
    const recovered = await commitWithThreeBranchRecovery({
        vcs: mockSvn,
        probePaths: ['.ai-review/2026-11/x/review.md'],
        commitInput: { message: 'test', paths: ['.ai-review/2026-11/x/review.md'] },
        verifyOnProbeChange: async (rev) => (await mockSvn.readFileAt(rev)) === 'expected-content',
        restoreOnProvenNotCommitted: async () => {
            restored = true;
        },
    });
    assert.equal(recovered.status, 'committed');
    assert.equal(recovered.commitRevision, '5');
    assert.equal(recovered.recoveredFromProbe, true);
    assert.equal(restored, false);
});

test('Phase1 P0-3 & API 边界: /sync uncertain 持久化阻塞 /audit*、/recovery/clear 核验、/health 409、/settings configured、/findings some、/comments 负行号', async (t) => {
    const root = await createGitFixture(t);
    await writeFile(path.join(root, 'src', 'extra.js'), 'export const extra = 1;\n', 'utf8');
    await runCommand('git', ['add', '.'], root);
    await runCommand('git', ['commit', '-m', 'add extra'], root);
    const head = (await runCommand('git', ['rev-parse', 'HEAD'], root)).stdout.trim();

    await writeCandidate(root, 'multi-scope', {
        month: '2026-11',
        patchText: patchFixture({ file: 'src/math.js' }),
        review: {
            baseRevision: head,
            targetFiles: '[src/math.js, docs/readme.md]',
        },
    });
    await runCommand('git', ['add', '.ai-review'], root);
    await runCommand('git', ['commit', '-m', 'add candidate'], root);

    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-phase1-state-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }).catch(() => undefined));

    let syncUncertain = false;
    const api = new ReviewApi({
        settings: {
            ...DEFAULT_SETTINGS,
            repoRoot: root,
            owner: 'tester',
            vcsType: 'git',
            syncBeforeApprove: false,
        },
        saveSettings: async (next) => next,
        statePath: path.join(stateDir, 'state.json'),
        decorateVcs: (vcs) =>
            Object.assign(Object.create(Object.getPrototypeOf(vcs)), vcs, {
                syncAndGetLatestBase: async () =>
                    syncUncertain
                        ? {
                              base: null,
                              synced: false,
                              uncertain: true,
                              message: '模拟同步状态不明',
                          }
                        : vcs.syncAndGetLatestBase(),
            }),
    });
    await api.init();

    // GET /settings 已随纯本地模式废止，返回 404
    const settingsRes = await api.invoke({ method: 'GET', path: '/settings' });
    assert.equal(settingsRes.status, 404);

    // GET /health 不吞 expectedRepoRoot 409
    const wrongHealth = await api.invoke({
        method: 'GET',
        path: '/health',
        query: { expectedRepoRoot: path.join(root, 'other') },
    });
    assert.equal(wrongHealth.status, 409);

    // GET /findings?scope=./src 采用 some 交集匹配
    const findingsRes = await api.invoke({
        method: 'GET',
        path: '/findings',
        query: { scope: './src' },
    });
    assert.equal(findingsRes.status, 200);
    assert.equal(findingsRes.body.findings.length, 1);
    assert.equal(findingsRes.body.findings[0].id, '2026-11/multi-scope');

    // POST /comments 与 /comments/batch 拒绝负数 line（422）
    const cand = (
        await api.invoke({
            method: 'GET',
            path: '/candidate',
            query: { id: '2026-11/multi-scope' },
        })
    ).body.candidate.meta;
    const guard = {
        expectedRevision: cand.recordRevision,
        expectedOwner: cand.owner,
        expectedUpdatedAt: cand.updatedAt,
    };
    const negComment = await api.invoke({
        method: 'POST',
        path: '/comments',
        body: {
            id: '2026-11/multi-scope',
            ...guard,
            content: 'bad line',
            file: 'src/math.js',
            line: -1,
            side: 'RIGHT',
            optionId: 'opt-a',
            patchId: 1,
        },
    });
    assert.equal(negComment.status, 422);
    const negBatch = await api.invoke({
        method: 'POST',
        path: '/comments/batch',
        body: {
            id: '2026-11/multi-scope',
            ...guard,
            comments: [
                {
                    content: 'bad',
                    file: 'src/math.js',
                    line: -3,
                    side: 'RIGHT',
                    optionId: 'opt-a',
                    patchId: 1,
                },
            ],
        },
    });
    assert.equal(negBatch.status, 422);

    // /sync uncertain 持久化 RECOVERY_REQUIRED，阻断 /audit*
    syncUncertain = true;
    const syncRes = await api.invoke({ method: 'POST', path: '/sync' });
    assert.equal(syncRes.status, 409);
    assert.equal(syncRes.body.error.details.status, 'RECOVERY_REQUIRED');
    const auditBlocked = await api.invoke({
        method: 'POST',
        path: '/audit',
        body: { targetPath: '.', note: '' },
    });
    assert.equal(auditBlocked.status, 409);
    assert.equal(auditBlocked.body.error.details.status, 'RECOVERY_REQUIRED');

    // POST /recovery/clear 拒绝 confirmWorkspaceChecked: false（422）
    const clearRejected = await api.invoke({
        method: 'POST',
        path: '/recovery/clear',
        body: { confirmWorkspaceChecked: false },
    });
    assert.equal(clearRejected.status, 422);

    // .ai-review/ 存在未提交改动时拒绝解除（409），且确实命中 .ai-review/ 检查而非业务脏文件
    await writeFile(path.join(root, '.ai-review', 'uncommitted.txt'), 'dirty', 'utf8');
    const clearDirtyAi = await api.invoke({
        method: 'POST',
        path: '/recovery/clear',
        body: { confirmWorkspaceChecked: true },
    });
    assert.equal(clearDirtyAi.status, 409);
    assert.match(clearDirtyAi.body.error.message, /\.ai-review\//);
    await rm(path.join(root, '.ai-review', 'uncommitted.txt'), { force: true });

    // 真实创建活动 auditLease，验证 /recovery/clear 不受 auditLease 阻塞
    await api.auditLifecycle.create({
        auditId: '20261127-100000-repo',
        root,
        targetPath: '.',
        trigger: 'manual',
        baseRevision: head,
        owner: 'tester',
        createdAt: new Date().toISOString(),
        candidateIdsBefore: [],
        state: 'active',
    });
    const clearOk = await api.invoke({
        method: 'POST',
        path: '/recovery/clear',
        body: { confirmWorkspaceChecked: true },
    });
    assert.equal(clearOk.status, 200);
    assert.equal(clearOk.body.cleared, true);
});

test('Phase1 Validator / CommitMessage / hasSymlinkEscape 边界护栏', async (t) => {
    await assert.rejects(
        () => runGateChecks([], { cwd: process.cwd(), timeoutMs: 5000 }),
        /gate_checks/,
    );

    const parsed = parseReviewMarkdown(reviewFixture('cm'));
    const candidate = {
        id: '2026-11/cm',
        month: '2026-11',
        slug: 'cm',
        dirPath: '',
        reviewPath: '',
        meta: parsed.meta,
        body: parsed.body,
        sections: parsed.sections,
        humanJudgment: parsed.humanJudgment,
        humanJudgmentDeclared: parsed.humanJudgmentDeclared,
    };
    const longBody = 'x'.repeat(DETAILED_BODY_MAX_CHARS + 500);
    const msg = composeCommitMessage(candidate, 'detailed', longBody, 'opt-a');
    const bodyPart = msg.split('\n\n').slice(1).join('\n\n');
    assert.ok(
        bodyPart.length <= DETAILED_BODY_MAX_CHARS,
        `body length ${bodyPart.length} > ${DETAILED_BODY_MAX_CHARS}`,
    );

    const details = await buildCommitDetails(candidate, {
        repoRoot: process.cwd(),
        optionId: 'opt-a',
        patchId: 1,
        vcsType: 'git',
    });
    assert.ok(details.includes('工单 未填写'));

    // hasSymlinkEscape 遇 ENOENT 时仍核验现存父祖先链（仅在允许创建 symlink 时验证）
    const root = await createGitFixture(t);
    const outside = path.join(path.dirname(root), `outside-${Date.now()}`);
    await mkdir(outside, { recursive: true });
    t.after(() => rm(outside, { recursive: true, force: true }).catch(() => undefined));
    let linked = false;
    try {
        await symlink(
            outside,
            path.join(root, 'escape-dir'),
            process.platform === 'win32' ? 'junction' : 'dir',
        );
        linked = true;
    } catch {
        linked = false;
    }
    if (linked) {
        assert.equal(await hasSymlinkEscape(root, ['escape-dir/nonexistent-new-file.ts']), true);
    }
});
