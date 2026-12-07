import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { executeAutoFixStage } from '../packages/dsh-plugin/dist/host/audit/auto-fix.js';
import { finalizeIssueAudit } from '../packages/dsh-plugin/dist/host/domain/issue-finalize.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { AuditArchive } from '../packages/dsh-plugin/dist/host/store/audit-archive.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { RepoRecoveryStore } from '../packages/dsh-plugin/dist/host/store/recovery-store.js';
import { SvnBaseCandidateSource } from '../packages/dsh-plugin/dist/host/store/shared-facts.js';
import { createVcs } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { patchFixture, reviewFixture } from './fixtures/contract.mjs';
import { cloneEmptySvnRepo, runCommand } from './helpers.mjs';

test('SVN Stage2: 多条连续自动修复顺序推进 SVN 修订与影子 Git 并在 audit.md 记录原生版本号', async (t) => {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), 'svn-autofix-'));
    t.after(() => rm(baseDir, { recursive: true, force: true }));

    const repo = path.join(baseDir, 'repo');
    const wc = path.join(baseDir, 'wc');
    await cloneEmptySvnRepo(repo);
    runCommand('svn', ['checkout', '-q', pathToFileURL(repo).href, wc], baseDir);

    await mkdir(path.join(wc, 'src'), { recursive: true });
    await writeFile(path.join(wc, 'src/a.js'), 'export const add = (a, b) => a - b;\n', 'utf8');
    await writeFile(path.join(wc, 'src/b.js'), 'export const sub = (a, b) => a + b;\n', 'utf8');
    await mkdir(path.join(wc, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(wc, '.ai-review', 'reviewers.yml'),
        'auto_fix_min_confidence: 0.9\nauto_fix_max_items: 10\n',
        'utf8',
    );
    runCommand('svn', ['add', 'src', '.ai-review'], wc);
    runCommand('svn', ['commit', '-qm', 'baseline'], wc);
    runCommand('svn', ['update', '-q'], wc);
    const baseRev = runCommand('svn', ['info', '--show-item', 'revision', '.'], wc).stdout.trim();

    const patchA = patchFixture({
        file: 'src/a.js',
        from: 'export const add = (a, b) => a - b;',
        to: 'export const add = (a, b) => a + b;',
    });
    const patchB = patchFixture({
        file: 'src/b.js',
        from: 'export const sub = (a, b) => a + b;',
        to: 'export const sub = (a, b) => a - b;',
    });

    const auditId = '20261204-110000-svn';
    for (const [id, slug, file, snippet, patch] of [
        [
            '2026-12/svn-fix-a',
            'svn-fix-a',
            'src/a.js',
            'export const add = (a, b) => a - b;',
            patchA,
        ],
        [
            '2026-12/svn-fix-b',
            'svn-fix-b',
            'src/b.js',
            'export const sub = (a, b) => a + b;',
            patchB,
        ],
    ]) {
        const dir = path.join(wc, '.ai-review', id);
        await mkdir(dir, { recursive: true });
        await writeFile(
            path.join(dir, 'review.md'),
            reviewFixture(slug, {
                createdAt: '2026-12-04T10:00:00+08:00',
                updatedAt: '2026-12-04T10:00:00+08:00',
                baseRevision: baseRev,
                targetFiles: `[${file}]`,
                patchText: patch,
                observations: [
                    '',
                    `  - audit_id: "${auditId}"`,
                    `    base_revision: "${baseRev}"`,
                    '    at: "2026-12-04T11:00:00.000Z"',
                    '    verdict: confirmed',
                    '    reason: "基线代码复核确认存在问题"',
                    '    evidence:',
                    `      - path: "${file}"`,
                    '        line: 1',
                    `        excerpt: ${JSON.stringify(snippet)}`,
                    '        reason: "复核确认问题代码"',
                ].join('\n'),
                options: [
                    '',
                    '  - id: opt-a',
                    `    title: "修复 ${slug}"`,
                    '    tradeoff: "最小修复"',
                    '    confidence: 0.95',
                    '    current_patch: 1',
                    '    gate_checks: ["node -e \\"process.exit(0)\\""]',
                ].join('\n'),
            }),
            'utf8',
        );
        await writeFile(path.join(dir, '001.patch'), patch, 'utf8');
    }

    const auditDir = path.join(wc, '.ai-review', 'audits', auditId);
    await mkdir(auditDir, { recursive: true });
    await writeFile(
        path.join(auditDir, 'audit.md'),
        [
            '---',
            'schema_version: 1',
            `audit_id: "${auditId}"`,
            'created_at: "2026-12-04T11:00:00.000Z"',
            `base_revision: "${baseRev}"`,
            'scope: "."',
            'trigger: manual',
            'previous_audit: null',
            'issues:',
            '  - "2026-12/svn-fix-a"',
            '  - "2026-12/svn-fix-b"',
            '---',
            '',
            '# SVN 审查报告',
            '阶段一发现两个低级问题。',
            '',
        ].join('\n'),
        'utf8',
    );

    const vcs = createVcs('svn', wc);
    const store = new ReviewStore(wc);
    const recoveryStore = new RepoRecoveryStore(path.join(baseDir, 'recovery.json'));

    const finalized = await finalizeIssueAudit(
        {
            store,
            vcs,
            log: () => undefined,
            candidateSource: new SvnBaseCandidateSource(wc),
            recoveryStore,
        },
        {
            auditId,
            baseRevision: baseRev,
            targetPath: '',
            trigger: 'manual',
            owner: 'tester',
            beforeIds: new Set(),
            publishedIssueIds: ['2026-12/svn-fix-a', '2026-12/svn-fix-b'],
            autoFix: true,
            runError: null,
        },
    );
    assert.equal(
        finalized.status,
        'COMMITTED',
        `${finalized.message} :: ${JSON.stringify(finalized.dataValidation)}`,
    );
    assert.ok(finalized.commitRevision);

    let lease = {
        auditId,
        root: wc,
        targetPath: '',
        trigger: 'manual',
        autoFix: true,
        phase: 'auto_fixing',
        stage1CommitRevision: finalized.commitRevision,
        baseRevision: baseRev,
        owner: 'tester',
        createdAt: new Date().toISOString(),
        candidateIdsBefore: [],
        state: 'active',
    };

    const stage2 = await executeAutoFixStage({
        store,
        vcs,
        settings: {
            ...DEFAULT_SETTINGS,
            repoRoot: wc,
            vcsType: 'svn',
            owner: 'tester',
            stageFallbackPolicy: 'direct',
            shadowGitRoot: path.join(baseDir, 'shadow-git'),
        },
        jobId: 'job-svn-stage2',
        lease,
        stage1CommitRevision: finalized.commitRevision,
        stage1Issues: finalized.issues,
        stage1Warnings: finalized.warnings,
        log: () => undefined,
        withWriteLock: (fn) => fn(),
        sharedSource: async () => new SvnBaseCandidateSource(wc),
        patchLease: async (patch) => {
            lease = { ...lease, ...patch };
            return lease;
        },
        hasHostSubagent: () => true,
        stageExecutor: async (req) => ({
            ok: true,
            runner: req.runner,
            output: {
                decisions: [
                    { id: '2026-12/svn-fix-a', autoFix: true, reason: 'SVN 确定性修复 A' },
                    { id: '2026-12/svn-fix-b', autoFix: true, reason: 'SVN 确定性修复 B' },
                ],
            },
        }),
        recoveryStore,
    });

    assert.equal(stage2.status, 'COMMITTED', stage2.message);
    assert.equal(stage2.autoFixes.length, 2);
    for (const item of stage2.autoFixes) {
        assert.equal(item.outcome, 'committed', JSON.stringify(item));
        assert.match(item.commitRevision ?? '', /^\d+$/);
    }
    // 两条修复应落为两个严格递增的不同 SVN 修订号
    assert.ok(
        Number(stage2.autoFixes[1].commitRevision) > Number(stage2.autoFixes[0].commitRevision),
        '两条 SVN 自动修复应按顺序产生不同递增版本号',
    );
    assert.ok(
        Number(stage2.commitRevision) > Number(stage2.autoFixes[1].commitRevision),
        '末次 audit.md 回写应推进至最新 SVN 修订号',
    );

    assert.equal(
        await readFile(path.join(wc, 'src/a.js'), 'utf8'),
        'export const add = (a, b) => a + b;\n',
    );
    assert.equal(
        await readFile(path.join(wc, 'src/b.js'), 'utf8'),
        'export const sub = (a, b) => a - b;\n',
    );

    const archive = new AuditArchive(wc);
    const updatedAudit = await archive.get(auditId, new SvnBaseCandidateSource(wc));
    assert.equal(updatedAudit?.meta.autoFix, true);
    assert.equal(updatedAudit?.meta.autoFixes?.length, 2);
    assert.equal(
        updatedAudit?.meta.autoFixes?.[0].commitRevision,
        stage2.autoFixes[0].commitRevision,
    );
    assert.equal(
        updatedAudit?.meta.autoFixes?.[1].commitRevision,
        stage2.autoFixes[1].commitRevision,
    );
});
