import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { executeAutoFixStage } from '../packages/dsh-plugin/dist/host/audit/auto-fix.js';
import { finalizeIssueAudit } from '../packages/dsh-plugin/dist/host/domain/issue-finalize.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { AuditArchive } from '../packages/dsh-plugin/dist/host/store/audit-archive.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { RepoRecoveryStore } from '../packages/dsh-plugin/dist/host/store/recovery-store.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/store/shared-facts.js';
import { createVcs } from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { patchFixture, reviewFixture } from './fixtures/contract.mjs';
import { createGitFixture, runCommand } from './helpers.mjs';

async function initGitRepo(t, files = {}) {
    const root = await createGitFixture(t);
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(root, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, content, 'utf8');
    }
    await mkdir(path.join(root, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(root, '.ai-review', 'reviewers.yml'),
        'auto_fix_min_confidence: 0.9\nauto_fix_max_items: 10\n',
        'utf8',
    );
    runCommand('git', ['add', '-A'], root);
    runCommand('git', ['commit', '-q', '-m', 'setup files'], root);
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    return { root, base };
}

function confirmedObservation(auditId, base, file, snippet) {
    return [
        '',
        `  - audit_id: "${auditId}"`,
        `    base_revision: "${base}"`,
        '    at: "2026-12-04T10:00:00.000Z"',
        '    verdict: confirmed',
        '    reason: "基线代码复核确认存在问题"',
        '    evidence:',
        `      - path: "${file}"`,
        '        line: 1',
        `        excerpt: ${JSON.stringify(snippet)}`,
        '        reason: "复核确认问题代码"',
    ].join('\n');
}

async function writeCandidate(root, id, content, patchText) {
    const dir = path.join(root, '.ai-review', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'review.md'), content, 'utf8');
    if (patchText !== undefined) {
        await writeFile(path.join(dir, '001.patch'), patchText, 'utf8');
    }
}

function auditCreatedAt(auditId) {
    const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(auditId);
    if (!m) throw new Error(`bad auditId: ${auditId}`);
    return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`;
}

async function stage1Publish(root, auditId, base, issues, autoFix = true) {
    const vcs = createVcs('git', root);
    const store = new ReviewStore(root);
    const source = await GitHeadCandidateSource.create(root);
    const auditDir = path.join(root, '.ai-review', 'audits', auditId);
    await mkdir(auditDir, { recursive: true });
    const body = '# 审查摘要\n\n阶段一发现的问题正文（阶段二不得改写）。\n';
    await writeFile(
        path.join(auditDir, 'audit.md'),
        [
            '---',
            'schema_version: 1',
            `audit_id: "${auditId}"`,
            `created_at: "${auditCreatedAt(auditId)}"`,
            `base_revision: "${base}"`,
            'scope: "."',
            'trigger: manual',
            'previous_audit: null',
            'issues:',
            ...issues.map((id) => `  - "${id}"`),
            '---',
            '',
            body,
        ].join('\n'),
        'utf8',
    );
    const recoveryDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-autofix-rec-'));
    try {
        const finalized = await finalizeIssueAudit(
            {
                store,
                vcs,
                log: () => undefined,
                ...(source ? { candidateSource: source } : {}),
                recoveryStore: new RepoRecoveryStore(path.join(recoveryDir, 'recovery.json')),
            },
            {
                auditId,
                baseRevision: base,
                targetPath: '',
                trigger: 'manual',
                owner: 'tester',
                beforeIds: new Set(),
                publishedIssueIds: issues,
                autoFix,
                runError: null,
            },
        );
        assert.equal(
            finalized.status,
            'COMMITTED',
            `${finalized.message} :: ${JSON.stringify(finalized.dataValidation)}`,
        );
        assert.ok(finalized.commitRevision);
        return { vcs, store, finalized };
    } finally {
        await rm(recoveryDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

test('Git Stage2 Happy Path: 硬护栏筛选 + 只读复判 + 独立原子提交 + 仅回写 audit.md.auto_fixes 与核验块', async (t) => {
    const { root, base } = await initGitRepo(t, {
        'src/a.js': 'export const add = (a, b) => a - b;\n',
        'src/b.js': 'export const mul = (a, b) => a + b;\n',
    });

    const patchA = patchFixture({
        file: 'src/a.js',
        from: 'export const add = (a, b) => a - b;',
        to: 'export const add = (a, b) => a + b;',
    });
    const patchB = patchFixture({
        file: 'src/b.js',
        from: 'export const mul = (a, b) => a + b;',
        to: 'export const mul = (a, b) => a * b;',
    });

    const auditId = '20261204-100000-repo';
    // Candidate A: 满足全部硬护栏（confidence 0.95、无 human_decisions、有 gate_checks）
    await writeCandidate(
        root,
        '2026-12/fix-add',
        reviewFixture('fix-add', {
            createdAt: '2026-12-04T10:00:00+08:00',
            updatedAt: '2026-12-04T10:00:00+08:00',
            baseRevision: base,
            targetFiles: '[src/a.js]',
            patchText: patchA,
            observations: confirmedObservation(
                auditId,
                base,
                'src/a.js',
                'export const add = (a, b) => a - b;',
            ),
            gateChecks: '["node -e \\"process.exit(0)\\""]',
            options: [
                '',
                '  - id: opt-a',
                '    title: "修正加法运算符"',
                '    tradeoff: "单行确定性修复"',
                '    confidence: 0.95',
                '    current_patch: 1',
                '    gate_checks: ["node -e \\"process.exit(0)\\""]',
            ].join('\n'),
        }),
        patchA,
    );

    // Candidate B: 有 human_decisions，应被 Host 硬护栏拦截、不进入复判、保持 open
    await writeCandidate(
        root,
        '2026-12/fix-mul',
        reviewFixture('fix-mul', {
            createdAt: '2026-12-04T10:00:00+08:00',
            updatedAt: '2026-12-04T10:00:00+08:00',
            baseRevision: base,
            targetFiles: '[src/b.js]',
            patchText: patchB,
            observations: confirmedObservation(
                auditId,
                base,
                'src/b.js',
                'export const mul = (a, b) => a + b;',
            ),
            humanDecisions: '\n  - id: hd-1\n    question: "确认乘法行为变更？"',
            gateChecks: '["node -e \\"process.exit(0)\\""]',
        }),
        patchB,
    );

    const { vcs, store, finalized } = await stage1Publish(
        root,
        auditId,
        base,
        ['2026-12/fix-add', '2026-12/fix-mul'],
        true,
    );

    // 确认阶段一初始 audit.md 已写 auto_fix: true, auto_fixes: []
    const archive = new AuditArchive(root);
    const stage1Audit = await archive.get(auditId, await GitHeadCandidateSource.create(root));
    assert.equal(stage1Audit?.meta.autoFix, true);
    assert.deepEqual(stage1Audit?.meta.autoFixes, []);

    const triageRequests = [];
    const stages = [];
    let lease = {
        auditId,
        root,
        targetPath: '',
        trigger: 'manual',
        autoFix: true,
        phase: 'auto_fixing',
        stage1CommitRevision: finalized.commitRevision,
        baseRevision: base,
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
            repoRoot: root,
            vcsType: 'git',
            owner: 'tester',
            runner: 'dsh',
            stageFallbackPolicy: 'direct',
        },
        jobId: 'job-s2-happy',
        lease,
        stage1CommitRevision: finalized.commitRevision,
        stage1Issues: finalized.issues,
        stage1Warnings: finalized.warnings,
        log: () => undefined,
        onStage: (stage, status) => stages.push(`${stage}:${status}`),
        withWriteLock: (fn) => fn(),
        sharedSource: () => GitHeadCandidateSource.create(root),
        patchLease: async (patch) => {
            lease = { ...lease, ...patch };
            return lease;
        },
        hasHostSubagent: () => true,
        stageExecutor: async (req) => {
            triageRequests.push(req);
            return {
                ok: true,
                runner: req.runner,
                output: {
                    decisions: [
                        {
                            id: '2026-12/fix-add',
                            autoFix: true,
                            reason: '单行运算符明显写反，零歧义低风险',
                        },
                    ],
                },
            };
        },
    });

    assert.equal(stage2.status, 'COMMITTED', stage2.message);
    assert.equal(triageRequests.length, 1);
    assert.equal(triageRequests[0].stage, 'auto_fix_triage');
    assert.equal(stage2.autoFixes.length, 1);
    assert.equal(stage2.autoFixes[0].id, '2026-12/fix-add');
    assert.equal(stage2.autoFixes[0].outcome, 'committed', JSON.stringify(stage2.autoFixes));
    assert.ok(stage2.autoFixes[0].commitRevision);

    // 业务代码 src/a.js 已被修复并提交；src/b.js 保持原样
    assert.equal(
        await readFile(path.join(root, 'src/a.js'), 'utf8'),
        'export const add = (a, b) => a + b;\n',
    );
    assert.equal(
        await readFile(path.join(root, 'src/b.js'), 'utf8'),
        'export const mul = (a, b) => a + b;\n',
    );

    // 校验 fix-add 的 review.md 字段与提交消息标记 [auto-fix] + Audit ID
    const freshSource = await GitHeadCandidateSource.create(root);
    const candA = await store.loadCandidate('2026-12', 'fix-add', freshSource);
    assert.equal(candA.meta.status, 'closed');
    assert.equal(candA.meta.resolution, 'auto_fixed');
    assert.equal(candA.meta.approval?.mode, 'auto');
    assert.equal(candA.meta.approval?.auditId, auditId);
    assert.equal(candA.meta.approval?.confidence, 0.95);
    assert.equal(candA.meta.repairAttempts[0]?.trigger, 'auto_fix');

    const candB = await store.loadCandidate('2026-12', 'fix-mul', freshSource);
    assert.equal(candB.meta.status, 'open');

    const commitMsg = runCommand(
        'git',
        ['show', '-s', '--format=%B', stage2.autoFixes[0].commitRevision],
        root,
    ).stdout;
    assert.match(commitMsg, /\[auto-fix\]/);
    assert.match(commitMsg, new RegExp(auditId));

    // deriveApprovalCommit 能准确派生出该自动修复提交
    const derived = await vcs.deriveApprovalCommit({
        reviewPath: '.ai-review/2026-12/fix-add/review.md',
        patchPaths: ['.ai-review/2026-12/fix-add/001.patch'],
        targetFiles: ['src/a.js'],
        approval: candA.meta.approval,
    });
    assert.equal(derived.lookup, 'found');
    assert.equal(derived.revision, stage2.autoFixes[0].commitRevision);

    // audit.md 保留阶段一正文并回写 auto_fixes[]
    const finalAudit = await archive.get(auditId, freshSource);
    assert.equal(finalAudit?.meta.autoFix, true);
    assert.equal(finalAudit?.meta.autoFixes?.length, 1);
    assert.equal(
        finalAudit?.meta.autoFixes?.[0].commitRevision,
        stage2.autoFixes[0].commitRevision,
    );
    assert.match(finalAudit?.body ?? '', /阶段一发现的问题正文（阶段二不得改写）/);
    assert.ok(stages.includes('auto_fix_apply:completed'));
    assert.ok(stages.includes('audit_report:completed'));
});

test('Git Stage2: 零候选跳过二次提交、门禁失败还原封禁并继续后续候选、冲突禁用 Mode C', async (t) => {
    // 子场景 1：全部不满足护栏 → 跳过阶段二且无二次 audit.md 提交
    {
        const { root, base } = await initGitRepo(t, {
            'src/a.js': 'export const add = (a, b) => a - b;\n',
        });
        const patchA = patchFixture({ file: 'src/a.js' });
        const auditId = '20261204-101000-repo';
        await writeCandidate(
            root,
            '2026-12/low-conf',
            reviewFixture('low-conf', {
                createdAt: '2026-12-04T10:00:00+08:00',
                updatedAt: '2026-12-04T10:00:00+08:00',
                baseRevision: base,
                targetFiles: '[src/a.js]',
                patchText: patchA,
                observations: confirmedObservation(
                    auditId,
                    base,
                    'src/a.js',
                    'export const add = (a, b) => a - b;',
                ),
                options: [
                    '',
                    '  - id: opt-a',
                    '    title: "低置信度方案"',
                    '    tradeoff: "不确定"',
                    '    confidence: 0.7',
                    '    current_patch: 1',
                    '    gate_checks: ["node -e \\"process.exit(0)\\""]',
                ].join('\n'),
            }),
            patchA,
        );
        const { vcs, store, finalized } = await stage1Publish(
            root,
            auditId,
            base,
            ['2026-12/low-conf'],
            true,
        );
        const headBefore = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        let triageCalled = false;
        const stage2 = await executeAutoFixStage({
            store,
            vcs,
            settings: {
                ...DEFAULT_SETTINGS,
                repoRoot: root,
                vcsType: 'git',
                owner: 'tester',
                stageFallbackPolicy: 'direct',
            },
            jobId: 'job-zero',
            lease: {
                auditId,
                root,
                targetPath: '',
                trigger: 'manual',
                autoFix: true,
                phase: 'auto_fixing',
                stage1CommitRevision: finalized.commitRevision,
                baseRevision: base,
                owner: 'tester',
                createdAt: new Date().toISOString(),
                candidateIdsBefore: [],
                state: 'active',
            },
            stage1CommitRevision: finalized.commitRevision,
            stage1Issues: finalized.issues,
            stage1Warnings: finalized.warnings,
            log: () => undefined,
            withWriteLock: (fn) => fn(),
            sharedSource: () => GitHeadCandidateSource.create(root),
            patchLease: async (p) => p,
            hasHostSubagent: () => true,
            stageExecutor: async () => {
                triageCalled = true;
                return { ok: true, runner: 'dsh-subagent', output: { decisions: [] } };
            },
        });
        assert.equal(triageCalled, false);
        assert.equal(stage2.status, 'COMMITTED');
        assert.equal(stage2.commitRevision, headBefore, '零候选不得产生第二次 audit.md 提交');
    }

    // 子场景 2：候选 1 门禁失败还原并封禁，候选 2 成功提交，候选 3 与候选 2 冲突（禁用 Mode C 退回 open）
    {
        const { root, base } = await initGitRepo(t, {
            'src/fail.js': 'export const bad = 1;\n',
            'src/shared.js': 'export const v = 1;\n',
        });
        const patchFail = patchFixture({
            file: 'src/fail.js',
            from: 'export const bad = 1;',
            to: 'export const bad = 2;',
        });
        const patchOk = patchFixture({
            file: 'src/shared.js',
            from: 'export const v = 1;',
            to: 'export const v = 2;',
        });
        const patchConflict = patchFixture({
            file: 'src/shared.js',
            from: 'export const v = 1;',
            to: 'export const v = 3;',
        });

        const auditId = '20261204-102000-repo';
        await writeCandidate(
            root,
            '2026-12/a-gate-fail',
            reviewFixture('a-gate-fail', {
                createdAt: '2026-12-04T10:00:00+08:00',
                updatedAt: '2026-12-04T10:00:00+08:00',
                priority: 'P0',
                baseRevision: base,
                targetFiles: '[src/fail.js]',
                patchText: patchFail,
                observations: confirmedObservation(
                    auditId,
                    base,
                    'src/fail.js',
                    'export const bad = 1;',
                ),
                options: [
                    '',
                    '  - id: opt-a',
                    '    title: "门禁失败"',
                    '    tradeoff: "测试门禁失败"',
                    '    confidence: 0.95',
                    '    current_patch: 1',
                    '    gate_checks: ["node -e \\"process.exit(1)\\""]',
                ].join('\n'),
            }),
            patchFail,
        );
        await writeCandidate(
            root,
            '2026-12/b-succeed',
            reviewFixture('b-succeed', {
                createdAt: '2026-12-04T10:00:00+08:00',
                updatedAt: '2026-12-04T10:00:00+08:00',
                priority: 'P1',
                baseRevision: base,
                targetFiles: '[src/shared.js]',
                patchText: patchOk,
                observations: confirmedObservation(
                    auditId,
                    base,
                    'src/shared.js',
                    'export const v = 1;',
                ),
                options: [
                    '',
                    '  - id: opt-a',
                    '    title: "先落地"',
                    '    tradeoff: "先落地"',
                    '    confidence: 0.95',
                    '    current_patch: 1',
                    '    gate_checks: ["node -e \\"process.exit(0)\\""]',
                ].join('\n'),
            }),
            patchOk,
        );
        await writeCandidate(
            root,
            '2026-12/c-conflict',
            reviewFixture('c-conflict', {
                createdAt: '2026-12-04T10:00:00+08:00',
                updatedAt: '2026-12-04T10:00:00+08:00',
                priority: 'P2',
                baseRevision: base,
                targetFiles: '[src/shared.js]',
                patchText: patchConflict,
                observations: confirmedObservation(
                    auditId,
                    base,
                    'src/shared.js',
                    'export const v = 1;',
                ),
                options: [
                    '',
                    '  - id: opt-a',
                    '    title: "后冲突"',
                    '    tradeoff: "后冲突"',
                    '    confidence: 0.95',
                    '    current_patch: 1',
                    '    gate_checks: ["node -e \\"process.exit(0)\\""]',
                ].join('\n'),
            }),
            patchConflict,
        );

        const { vcs, store, finalized } = await stage1Publish(
            root,
            auditId,
            base,
            ['2026-12/a-gate-fail', '2026-12/b-succeed', '2026-12/c-conflict'],
            true,
        );

        const stage2 = await executeAutoFixStage({
            store,
            vcs,
            settings: {
                ...DEFAULT_SETTINGS,
                repoRoot: root,
                vcsType: 'git',
                owner: 'tester',
                stageFallbackPolicy: 'direct',
                autoFixOnFailure: true, // 即使开启 Mode C 全局开关，阶段二也必须强制禁用
            },
            jobId: 'job-mixed',
            lease: {
                auditId,
                root,
                targetPath: '',
                trigger: 'manual',
                autoFix: true,
                phase: 'auto_fixing',
                stage1CommitRevision: finalized.commitRevision,
                baseRevision: base,
                owner: 'tester',
                createdAt: new Date().toISOString(),
                candidateIdsBefore: [],
                state: 'active',
            },
            stage1CommitRevision: finalized.commitRevision,
            stage1Issues: finalized.issues,
            stage1Warnings: finalized.warnings,
            log: () => undefined,
            withWriteLock: (fn) => fn(),
            sharedSource: () => GitHeadCandidateSource.create(root),
            patchLease: async (p) => p,
            hasHostSubagent: () => true,
            stageExecutor: async (req) => ({
                ok: true,
                runner: req.runner,
                output: {
                    decisions: [
                        { id: '2026-12/a-gate-fail', autoFix: true, reason: '尝试修 1' },
                        { id: '2026-12/b-succeed', autoFix: true, reason: '尝试修 2' },
                        { id: '2026-12/c-conflict', autoFix: true, reason: '尝试修 3' },
                    ],
                },
            }),
        });

        assert.equal(stage2.status, 'COMMITTED', stage2.message);
        const byId = new Map(stage2.autoFixes.map((item) => [item.id, item]));
        assert.equal(byId.get('2026-12/a-gate-fail')?.outcome, 'fallback_gate_failed');
        assert.equal(byId.get('2026-12/a-gate-fail')?.commitRevision, null);
        assert.equal(byId.get('2026-12/b-succeed')?.outcome, 'committed');
        assert.ok(byId.get('2026-12/b-succeed')?.commitRevision);
        assert.equal(byId.get('2026-12/c-conflict')?.outcome, 'fallback_conflict');
        assert.equal(byId.get('2026-12/c-conflict')?.commitRevision, null);

        // src/fail.js 已还原；src/shared.js 保持 b-succeed 的结果
        assert.equal(
            await readFile(path.join(root, 'src/fail.js'), 'utf8'),
            'export const bad = 1;\n',
        );
        assert.equal(
            await readFile(path.join(root, 'src/shared.js'), 'utf8'),
            'export const v = 2;\n',
        );

        // a-gate-fail 保持 open 且写入 trigger: auto_fix, result: verification_failed, restored: true
        const freshSource = await GitHeadCandidateSource.create(root);
        const failCand = await store.loadCandidate('2026-12', 'a-gate-fail', freshSource);
        assert.equal(failCand.meta.status, 'open');
        assert.equal(failCand.meta.repairAttempts.length, 1);
        assert.equal(failCand.meta.repairAttempts[0].trigger, 'auto_fix');
        assert.equal(failCand.meta.repairAttempts[0].result, 'verification_failed');
        assert.equal(failCand.meta.repairAttempts[0].restored, true);

        const conflictCand = await store.loadCandidate('2026-12', 'c-conflict', freshSource);
        assert.equal(conflictCand.meta.status, 'open');
    }
});

test('Git Stage2: 只读复判违规修改工作区或重复 ID 均安全还原并整批降级为 fallback_triage', async (t) => {
    const { root, base } = await initGitRepo(t, {
        'src/a.js': 'export const add = (a, b) => a - b;\n',
    });
    const patchA = patchFixture({ file: 'src/a.js' });
    const auditId = '20261204-103000-repo';
    await writeCandidate(
        root,
        '2026-12/fix-a',
        reviewFixture('fix-a', {
            createdAt: '2026-12-04T10:00:00+08:00',
            updatedAt: '2026-12-04T10:00:00+08:00',
            baseRevision: base,
            targetFiles: '[src/a.js]',
            patchText: patchA,
            observations: confirmedObservation(
                auditId,
                base,
                'src/a.js',
                'export const add = (a, b) => a - b;',
            ),
            gateChecks: '["node -e \\"process.exit(0)\\""]',
        }),
        patchA,
    );
    const { vcs, store, finalized } = await stage1Publish(
        root,
        auditId,
        base,
        ['2026-12/fix-a'],
        true,
    );

    let triageCalled = false;
    const stage2 = await executeAutoFixStage({
        store,
        vcs,
        settings: {
            ...DEFAULT_SETTINGS,
            repoRoot: root,
            vcsType: 'git',
            owner: 'tester',
            stageFallbackPolicy: 'direct',
        },
        jobId: 'job-dirty-triage',
        lease: {
            auditId,
            root,
            targetPath: '',
            trigger: 'manual',
            autoFix: true,
            phase: 'auto_fixing',
            stage1CommitRevision: finalized.commitRevision,
            baseRevision: base,
            owner: 'tester',
            createdAt: new Date().toISOString(),
            candidateIdsBefore: [],
            state: 'active',
        },
        stage1CommitRevision: finalized.commitRevision,
        stage1Issues: finalized.issues,
        stage1Warnings: finalized.warnings,
        log: () => undefined,
        withWriteLock: (fn) => fn(),
        sharedSource: () => GitHeadCandidateSource.create(root),
        patchLease: async (p) => p,
        hasHostSubagent: () => true,
        stageExecutor: async (req) => {
            triageCalled = true;
            // 模拟违规写入业务文件
            await writeFile(path.join(root, 'src/a.js'), 'MUTATED BY TRIAGE\n', 'utf8');
            return {
                ok: true,
                runner: req.runner,
                output: {
                    decisions: [{ id: '2026-12/fix-a', autoFix: true, reason: '违规写盘' }],
                },
            };
        },
    });

    assert.equal(triageCalled, true, '必须实际调用只读复判并触发违规写入检测与还原');
    assert.equal(stage2.status, 'COMMITTED');
    assert.equal(stage2.autoFixes[0]?.outcome, 'fallback_triage');
    assert.equal(
        await readFile(path.join(root, 'src/a.js'), 'utf8'),
        'export const add = (a, b) => a - b;\n',
        '违规修改的业务文件必须被完整还原',
    );
});

test('Git Stage2 Recovery: 阶段二中途崩溃恢复（/recovery/clear 解除阻塞 → /audit/finalize 对账补写 audit.md，/audit/release 返回 409）', async (t) => {
    const { root, base } = await initGitRepo(t, {
        'src/a.js': 'export const add = (a, b) => a - b;\n',
    });
    const patchA = patchFixture({ file: 'src/a.js' });
    const auditId = '20261204-104000-repo';
    await writeCandidate(
        root,
        '2026-12/fix-a',
        reviewFixture('fix-a', {
            createdAt: '2026-12-04T10:00:00+08:00',
            updatedAt: '2026-12-04T10:00:00+08:00',
            baseRevision: base,
            targetFiles: '[src/a.js]',
            patchText: patchA,
            observations: confirmedObservation(
                auditId,
                base,
                'src/a.js',
                'export const add = (a, b) => a - b;',
            ),
            gateChecks: '["node -e \\"process.exit(0)\\""]',
        }),
        patchA,
    );
    const { finalized } = await stage1Publish(root, auditId, base, ['2026-12/fix-a'], true);

    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-autofix-api-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const statePath = path.join(stateDir, 'api-state.json');
    const api = new ReviewApi({
        settings: { ...DEFAULT_SETTINGS, repoRoot: root, vcsType: 'git', owner: 'tester' },
        statePath,
    });
    t.after(() => api.closeAudit());
    await api.init();

    // 模拟阶段二已落地一条提交但尚未写回 audit.md，且因提交不明置为 commitOutcomeUnknown + releasable
    const fakeAutoFixRev = finalized.commitRevision;
    await api.auditLifecycle.create({
        auditId,
        root,
        targetPath: '',
        trigger: 'manual',
        autoFix: true,
        phase: 'auto_fixing',
        stage1CommitRevision: finalized.commitRevision,
        autoFixResults: [
            {
                id: '2026-12/fix-a',
                findingId: 'fix-a',
                optionId: 'opt-a',
                patchId: 1,
                outcome: 'committed',
                commitRevision: fakeAutoFixRev,
                reason: '崩溃前已提交',
            },
        ],
        baseRevision: base,
        owner: 'tester',
        createdAt: new Date().toISOString(),
        candidateIdsBefore: [],
        state: 'releasable',
        commitOutcomeUnknown: true,
    });

    // 1. 阶段二禁止 /audit/release
    const relRes = await api.invoke({
        method: 'POST',
        path: '/audit/release',
        body: { auditId, confirmStopped: true, confirmCommitChecked: true },
    });
    assert.equal(relRes.status, 409);

    // 2. /recovery/clear 允许放行阶段二 releasable 租约并清除 commitOutcomeUnknown
    const clearRes = await api.invoke({
        method: 'POST',
        path: '/recovery/clear',
        body: { confirmWorkspaceChecked: true },
    });
    assert.equal(clearRes.status, 200, JSON.stringify(clearRes.body));
    assert.equal(api.leaseLookup(auditId)?.commitOutcomeUnknown, undefined);

    // 3. /audit/finalize 执行阶段二对账补写 audit.md 并释放租约
    const finRes = await api.invoke({
        method: 'POST',
        path: '/audit/finalize',
        body: { auditId },
    });
    assert.equal(finRes.status, 202, JSON.stringify(finRes.body));
    const jobId = finRes.body.jobId;
    let job;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        job = api.jobManager.get(jobId);
        if (job && job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(job?.status, 'succeeded', JSON.stringify(job));
    assert.equal(job.result.status, 'COMMITTED');
    assert.equal(api.leaseLookup(auditId)?.state, 'released');

    const archive = new AuditArchive(root);
    const updatedAudit = await archive.get(auditId, await GitHeadCandidateSource.create(root));
    assert.equal(updatedAudit?.meta.autoFixes?.length, 1);
    assert.equal(updatedAudit?.meta.autoFixes?.[0].commitRevision, fakeAutoFixRev);
});
