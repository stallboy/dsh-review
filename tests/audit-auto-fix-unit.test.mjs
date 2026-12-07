import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    AUDIT_STAGE_ORDER,
    auditStageLabel,
    autoFixOutcomeLabel,
    filterQueueItems,
    getIssueLifecycle,
    isPatchClosedResolution,
    PROTOCOL_VERSION,
    resolutionLabel,
    validateCommand,
    validateRegistration,
    validateSnapshot,
    validateStageProgress,
} from '../packages/protocol/dist/index.js';
import { quickReviewInvariants } from '../packages/dsh-plugin/dist/host/domain/invariants.js';
import {
    DEFAULT_AUTO_FIX_MAX_ITEMS,
    DEFAULT_AUTO_FIX_MIN_CONFIDENCE,
    loadReviewers,
} from '../packages/dsh-plugin/dist/host/domain/reviewers.js';
import {
    auditInvariantErrors,
    parseAuditMarkdown,
    serializeAuditMarkdown,
} from '../packages/dsh-plugin/dist/host/store/audit-archive.js';
import { parseReviewMarkdown } from '../packages/dsh-plugin/dist/host/store/frontmatter-parse.js';
import { serializeReviewMarkdown } from '../packages/dsh-plugin/dist/host/store/frontmatter-serialize.js';
import { patchFixture, reviewFixture, sha256Hex } from './fixtures/contract.mjs';

test('Protocol: isPatchClosedResolution / getIssueLifecycle / labels 覆盖 auto_fixed 与阶段枚举', () => {
    assert.equal(isPatchClosedResolution('approved'), true);
    assert.equal(isPatchClosedResolution('auto_fixed'), true);
    assert.equal(isPatchClosedResolution('rejected'), false);
    assert.equal(isPatchClosedResolution('external_verified'), false);
    assert.equal(isPatchClosedResolution(undefined), false);

    assert.deepEqual(
        getIssueLifecycle({
            status: 'closed',
            resolution: 'auto_fixed',
            approval: {
                mode: 'auto',
                auditId: '20261204-100000-repo',
                confidence: 0.95,
                minConfidence: 0.9,
                autoFixReason: '确定性修复',
                approvedBy: 'tester',
                approvedAt: '2026-12-04T10:00:00.000Z',
                optionId: 'opt-a',
                patchId: 1,
                applyMode: 'strict',
                confirmedDecisions: [],
                waivedDecisions: [],
                gateResults: [],
            },
        }),
        {
            status: 'closed',
            resolution: 'auto_fixed',
            approval: {
                mode: 'auto',
                auditId: '20261204-100000-repo',
                confidence: 0.95,
                minConfidence: 0.9,
                autoFixReason: '确定性修复',
                approvedBy: 'tester',
                approvedAt: '2026-12-04T10:00:00.000Z',
                optionId: 'opt-a',
                patchId: 1,
                applyMode: 'strict',
                confirmedDecisions: [],
                waivedDecisions: [],
                gateResults: [],
            },
        },
    );
    assert.equal(
        getIssueLifecycle({
            status: 'closed',
            resolution: 'approved',
            approval: {
                mode: 'human',
                approvedBy: 'tester',
                approvedAt: '2026-12-04T10:00:00.000Z',
                optionId: 'opt-a',
                patchId: 1,
                applyMode: 'strict',
                confirmedDecisions: [],
                waivedDecisions: [],
                gateResults: [],
            },
        }).resolution,
        'approved',
    );
    assert.equal(resolutionLabel('auto_fixed'), 'AI 自动修复');
    assert.equal(autoFixOutcomeLabel('committed'), '已自动修复');
    assert.equal(autoFixOutcomeLabel('fallback_gate_failed'), '门禁失败转待审');
    assert.deepEqual(AUDIT_STAGE_ORDER, [
        'audit_prepare',
        'audit_scan',
        'audit_verify',
        'audit_patch',
        'audit_publish',
        'auto_fix_select',
        'auto_fix_apply',
        'audit_report',
        'deliver',
    ]);
    assert.equal(auditStageLabel('audit_scan'), '初审扫描');
    assert.equal(auditStageLabel('auto_fix_apply'), '自动修复与门禁');
});

test('Protocol: validateRegistration / validateCommand / validateSnapshot 校验 autoFix 新字段', () => {
    const reg = validateRegistration({
        protocolVersion: PROTOCOL_VERSION,
        instanceId: 'inst-1',
        pluginVersion: '0.3.0',
        dshVersion: '1.0.0',
        platform: 'win32',
        workspaces: [
            {
                workspaceId: 'ws-1',
                label: 'demo',
                vcsType: 'git',
                target: 'main',
                supportsAuditAutoFix: true,
            },
        ],
    });
    assert.equal(reg.workspaces[0].supportsAuditAutoFix, true);

    assert.throws(
        () =>
            validateRegistration({
                protocolVersion: PROTOCOL_VERSION,
                instanceId: 'inst-1',
                pluginVersion: '0.3.0',
                dshVersion: '1.0.0',
                platform: 'win32',
                workspaces: [
                    {
                        workspaceId: 'ws-1',
                        label: 'demo',
                        vcsType: 'git',
                        target: 'main',
                        supportsAuditAutoFix: 'yes',
                    },
                ],
            }),
        /supportsAuditAutoFix/,
    );

    const cmd = validateCommand({
        commandId: 'cmd-1',
        requestHash: 'a'.repeat(64),
        projectId: 'proj-1',
        nodeId: 'node-1',
        bindingGeneration: 1,
        projectConfigRevision: 1,
        operation: 'audit',
        payload: { targetPath: '.', note: '', autoFix: true },
        actor: { userId: 'u1', reviewIdentity: 'tester' },
        createdAt: '2026-12-04T00:00:00.000Z',
    });
    assert.equal(cmd.payload.autoFix, true);

    assert.throws(
        () =>
            validateCommand({
                commandId: 'cmd-2',
                requestHash: 'a'.repeat(64),
                projectId: 'proj-1',
                nodeId: 'node-1',
                bindingGeneration: 1,
                projectConfigRevision: 1,
                operation: 'audit',
                payload: { targetPath: '.', autoFix: 'true' },
                actor: { userId: 'u1', reviewIdentity: 'tester' },
                createdAt: '2026-12-04T00:00:00.000Z',
            }),
        /autoFix/,
    );

    const snap = validateSnapshot({
        projectId: 'proj-1',
        bindingGeneration: 1,
        projectConfigRevision: 1,
        snapshotSequence: 1,
        vcsSnapshot: 'git:abc',
        collectedAt: '2026-12-04T00:00:00.000Z',
        currentBase: 'abc',
        counts: { open: 1 },
        queue: [],
        findings: [],
        audits: [
            {
                auditId: '20261204-100000-repo',
                createdAt: '2026-12-04T00:00:00.000Z',
                baseRevision: 'abc',
                scope: '.',
                trigger: 'manual',
                issueCount: 1,
                autoFix: true,
                autoFixedCount: 1,
                autoFixes: [
                    {
                        id: '2026-12/fix-a',
                        findingId: 'fix-a',
                        optionId: 'opt-a',
                        patchId: 1,
                        outcome: 'committed',
                        commitRevision: 'deadbeef1234',
                        reason: '低级空指针疏漏',
                    },
                ],
            },
        ],
        errors: [],
        auditLease: {
            auditId: '20261204-100000-repo',
            state: 'active',
            trigger: 'manual',
            createdAt: '2026-12-04T00:00:00.000Z',
            owner: 'tester',
            baseRevision: 'abc',
            targetPath: '',
            autoFix: true,
            phase: 'auto_fixing',
        },
    });
    assert.equal(snap.auditLease?.phase, 'auto_fixing');
    assert.equal(snap.audits[0].autoFixedCount, 1);

    assert.throws(
        () =>
            validateSnapshot({
                projectId: 'proj-1',
                bindingGeneration: 1,
                projectConfigRevision: 1,
                snapshotSequence: 2,
                vcsSnapshot: 'git:abc',
                collectedAt: '2026-12-04T00:00:00.000Z',
                currentBase: 'abc',
                counts: {},
                queue: [],
                findings: [],
                audits: [],
                errors: [],
                auditLease: {
                    auditId: '20261204-100000-repo',
                    state: 'active',
                    trigger: 'manual',
                    createdAt: '2026-12-04T00:00:00.000Z',
                    owner: 'tester',
                    baseRevision: 'abc',
                    targetPath: '',
                    phase: 'invalid_phase',
                },
            }),
        /phase/,
    );
});

test('Protocol: validateStageProgress 按 operation 隔离校验，防止 ApprovalStage/AuditStage 混发', () => {
    // audit 允许 AuditStage
    validateStageProgress(
        {
            stage: 'auto_fix_apply',
            stages: [
                { stage: 'audit_prepare', status: 'completed' },
                { stage: 'audit_scan', status: 'completed' },
                { stage: 'audit_publish', status: 'completed' },
                { stage: 'auto_fix_apply', status: 'running' },
            ],
        },
        'audit',
    );
    // approve 允许 ApprovalStage
    validateStageProgress(
        {
            stage: 'gate_checks',
            stages: [
                { stage: 'apply', status: 'completed' },
                { stage: 'gate_checks', status: 'running' },
            ],
        },
        'approve',
    );
    // audit 拒绝 ApprovalStage
    assert.throws(() => validateStageProgress({ stage: 'gate_checks' }, 'audit'), /阶段/);
    // approve 拒绝 AuditStage
    assert.throws(() => validateStageProgress({ stage: 'auto_fix_apply' }, 'approve'), /阶段/);
});

test('Protocol: filterQueueItems 按 resolution 筛选在 counts 之后执行且保留 broken 诊断项', () => {
    const queue = [
        {
            id: '2026-12/a',
            title: 'A',
            owner: 'tester',
            status: 'closed',
            resolution: 'auto_fixed',
            health: 'healthy',
            tags: [],
            targetFiles: ['src/a.ts'],
            createdAt: '2026-12-04T00:00:00.000Z',
        },
        {
            id: '2026-12/b',
            title: 'B',
            owner: 'tester',
            status: 'closed',
            resolution: 'approved',
            health: 'healthy',
            tags: [],
            targetFiles: ['src/b.ts'],
            createdAt: '2026-12-04T00:00:00.000Z',
        },
        {
            id: '2026-12/c',
            title: 'C',
            owner: 'tester',
            status: 'open',
            health: 'healthy',
            tags: [],
            targetFiles: ['src/c.ts'],
            createdAt: '2026-12-04T00:00:00.000Z',
        },
        {
            id: '2026-12/broken',
            title: 'Broken',
            owner: 'tester',
            status: 'open',
            health: 'broken',
            tags: [],
            targetFiles: [],
            createdAt: '2026-12-04T00:00:00.000Z',
        },
    ];
    const filtered = filterQueueItems(queue, { owner: 'tester', resolution: 'auto_fixed' });
    // counts 在 status/resolution 筛选前统计非 broken 条目
    assert.equal(filtered.counts.closed, 2);
    assert.equal(filtered.counts.open, 1);
    // items 包含 auto_fixed + broken 诊断项
    assert.deepEqual(
        filtered.items.map((item) => item.id),
        ['2026-12/a', '2026-12/broken'],
    );
});

test('Store & Invariants: review.md 向后兼容解析、auto_fixed 序列化往返与 I8/I9/I10 硬约束', () => {
    const patchText = patchFixture();
    const patchSha = sha256Hex(patchText);
    // 1. 合法 auto_fixed 记录往返序列化且通过全部不变量
    const autoFixedMd = reviewFixture('auto-fix-valid', {
        recordRevision: 2,
        createdAt: '2026-12-04T10:00:00+08:00',
        updatedAt: '2026-12-04T10:00:00+08:00',
        status: 'closed',
        resolution: 'auto_fixed',
        humanDecisions: '[]',
        repairAttempts: [
            '',
            '  - id: 1',
            '    option_id: opt-a',
            '    patch_id: 1',
            '    trigger: auto_fix',
            '    base_revision: "1"',
            '    actor: tester',
            '    at: "2026-12-04T10:00:00.000Z"',
            '    apply_mode: program_strict',
            '    result: applied',
            '    restored: false',
            '    evidence: "自动修复落地通过"',
        ].join('\n'),
        approval: [
            '',
            '  mode: auto',
            '  record_revision: 1',
            '  audit_id: "20261204-100000-repo"',
            '  confidence: 0.95',
            '  min_confidence: 0.9',
            '  auto_fix_reason: "明显运算符写反，单行低风险"',
            '  approved_by: tester',
            '  approved_at: "2026-12-04T10:00:00.000Z"',
            '  option_id: opt-a',
            '  patch_id: 1',
            `  patch_sha256: ${JSON.stringify(patchSha)}`,
            '  repair_attempt_id: 1',
            '  base_revision: "1"',
            '  gate_checks: ["node --version"]',
            '  confirmed_decisions: []',
            '  waived_decisions: []',
            '  gate_results:',
            '    - command: "node --version"',
            '      exit_code: 0',
            '      duration_ms: 10',
        ].join('\n'),
    });

    const parsed = parseReviewMarkdown(autoFixedMd, '2026-12/auto-fix-valid');
    assert.equal(parsed.parseError, undefined);
    assert.equal(parsed.meta.resolution, 'auto_fixed');
    assert.equal(parsed.meta.approval?.mode, 'auto');
    assert.equal(parsed.meta.approval?.auditId, '20261204-100000-repo');
    assert.equal(parsed.meta.approval?.confidence, 0.95);
    assert.equal(parsed.meta.approval?.minConfidence, 0.9);
    assert.equal(parsed.meta.repairAttempts[0].trigger, 'auto_fix');
    assert.deepEqual(
        quickReviewInvariants({ month: '2026-12', slug: 'auto-fix-valid', meta: parsed.meta }),
        [],
    );

    // 序列化往返一致
    const serialized = serializeReviewMarkdown(parsed.meta, parsed.body);
    const reparsed = parseReviewMarkdown(serialized, '2026-12/auto-fix-valid');
    assert.equal(reparsed.parseError, undefined);
    assert.deepEqual(reparsed.meta.approval, parsed.meta.approval);
    assert.deepEqual(reparsed.meta.repairAttempts, parsed.meta.repairAttempts);
    assert.deepEqual(
        quickReviewInvariants({ month: '2026-12', slug: 'auto-fix-valid', meta: reparsed.meta }),
        [],
    );

    // 2. 旧记录缺 mode / trigger 时默认回填 human / approval
    const legacyApproved = parseReviewMarkdown(
        reviewFixture('legacy-approved', {
            recordRevision: 2,
            createdAt: '2026-12-04T10:00:00+08:00',
            updatedAt: '2026-12-04T10:00:00+08:00',
            status: 'closed',
            resolution: 'approved',
            repairAttempts: [
                '',
                '  - id: 1',
                '    option_id: opt-a',
                '    patch_id: 1',
                '    base_revision: "1"',
                '    actor: tester',
                '    at: "2026-12-04T10:00:00.000Z"',
                '    apply_mode: program_strict',
                '    result: applied',
                '    restored: false',
                '    evidence: "通过"',
            ].join('\n'),
            approval: [
                '',
                '  approved_by: tester',
                '  record_revision: 1',
                '  approved_at: "2026-12-04T10:00:00.000Z"',
                '  option_id: opt-a',
                '  patch_id: 1',
                `  patch_sha256: ${JSON.stringify(patchSha)}`,
                '  repair_attempt_id: 1',
                '  base_revision: "1"',
                '  gate_checks: ["node --version"]',
                '  confirmed_decisions: []',
                '  waived_decisions: []',
                '  gate_results:',
                '    - command: "node --version"',
                '      exit_code: 0',
                '      duration_ms: 10',
            ].join('\n'),
        }),
        '2026-12/legacy-approved',
    );
    assert.equal(legacyApproved.meta.approval?.mode, 'human');
    assert.equal(legacyApproved.meta.repairAttempts[0].trigger, 'approval');
    assert.deepEqual(
        quickReviewInvariants({
            month: '2026-12',
            slug: 'legacy-approved',
            meta: legacyApproved.meta,
        }),
        [],
    );

    // 3. I8/I9/I10 违规拦截：trigger: auto_fix 禁用 agent_assisted、auto_fixed 不允许 human_decisions、mode: human 禁用 auto_fix_reason
    const badAgentAssisted = structuredClone(parsed);
    badAgentAssisted.meta.repairAttempts[0].applyMode = 'agent_assisted';
    const errs1 = quickReviewInvariants({
        month: '2026-12',
        slug: 'auto-fix-valid',
        meta: badAgentAssisted.meta,
    });
    assert.ok(errs1.some((e) => e.includes('agent_assisted') || e.includes('Mode C')));

    const badHumanDecision = structuredClone(parsed);
    badHumanDecision.meta.humanDecisions = [{ id: 'd1', question: '需人工确认？' }];
    const errs2 = quickReviewInvariants({
        month: '2026-12',
        slug: 'auto-fix-valid',
        meta: badHumanDecision.meta,
    });
    assert.ok(errs2.some((e) => e.includes('human_decisions')));

    const badHumanWithAutoFields = structuredClone(legacyApproved);
    badHumanWithAutoFields.meta.approval.autoFixReason = '不应出现';
    const errs3 = quickReviewInvariants({
        month: '2026-12',
        slug: 'legacy-approved',
        meta: badHumanWithAutoFields.meta,
    });
    assert.ok(errs3.some((e) => e.includes('mode=human')));
});

test('AuditArchive: I15 校验与旧 audit.md 兼容读写', () => {
    const legacyAudit = [
        '---',
        'schema_version: 1',
        'audit_id: "20261204-090000-repo"',
        'created_at: "2026-12-04T09:00:00.000Z"',
        'base_revision: "abcdef123456"',
        'scope: "."',
        'trigger: manual',
        'previous_audit: null',
        'issues:',
        '  - "2026-12/a"',
        '---',
        '',
        '# 审查报告',
        '内容',
        '',
    ].join('\n');
    const parsedLegacy = parseAuditMarkdown(legacyAudit);
    assert.equal(parsedLegacy.parseError, undefined);
    assert.equal(parsedLegacy.meta.autoFix, false);
    assert.deepEqual(auditInvariantErrors(parsedLegacy.meta, '20261204-090000-repo'), []);

    const autoAuditMeta = {
        schemaVersion: 1,
        auditId: '20261204-100000-repo',
        createdAt: '2026-12-04T10:00:00.000Z',
        baseRevision: 'abcdef123456',
        scope: '.',
        trigger: 'manual',
        previousAudit: null,
        issues: ['2026-12/a', '2026-12/b'],
        autoFix: true,
        autoFixes: [
            {
                id: '2026-12/a',
                findingId: 'a',
                optionId: 'opt-a',
                patchId: 1,
                outcome: 'committed',
                commitRevision: '111122223333',
                reason: '确定性低级错误',
            },
            {
                id: '2026-12/b',
                findingId: 'b',
                optionId: 'opt-a',
                patchId: 1,
                outcome: 'fallback_gate_failed',
                commitRevision: null,
                reason: '单测未通过',
            },
        ],
    };
    assert.deepEqual(auditInvariantErrors(autoAuditMeta, '20261204-100000-repo'), []);
    const serialized = serializeAuditMarkdown(autoAuditMeta, '# 审查报告\n正文');
    const reparsed = parseAuditMarkdown(serialized);
    assert.equal(reparsed.parseError, undefined);
    assert.equal(reparsed.meta.autoFix, true);
    assert.deepEqual(reparsed.meta.autoFixes, autoAuditMeta.autoFixes);

    // I15 违规：committed 缺 commitRevision / non-committed 带 commitRevision / auto_fix: false 但 autoFixes 非空
    assert.ok(
        auditInvariantErrors(
            {
                ...autoAuditMeta,
                autoFixes: [{ ...autoAuditMeta.autoFixes[0], commitRevision: null }],
            },
            '20261204-100000-repo',
        ).length > 0,
    );
    assert.ok(
        auditInvariantErrors(
            {
                ...autoAuditMeta,
                autoFixes: [{ ...autoAuditMeta.autoFixes[1], commitRevision: 'abc' }],
            },
            '20261204-100000-repo',
        ).length > 0,
    );
    assert.ok(
        auditInvariantErrors(
            {
                ...autoAuditMeta,
                autoFix: false,
            },
            '20261204-100000-repo',
        ).length > 0,
    );
});

test('Reviewers: auto_fix_min_confidence 与 auto_fix_max_items 默认值与范围校验', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'reviewers-autofix-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // 缺失 reviewers.yml 时取默认值
    const missing = await loadReviewers(dir);
    assert.equal(missing.exists, false);
    assert.equal(missing.valid, true);
    assert.equal(missing.autoFixMinConfidence, DEFAULT_AUTO_FIX_MIN_CONFIDENCE);
    assert.equal(missing.autoFixMaxItems, DEFAULT_AUTO_FIX_MAX_ITEMS);

    // 合法自定义配置
    await mkdir(path.join(dir, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(dir, '.ai-review', 'reviewers.yml'),
        'auto_fix_min_confidence: 0.85\nauto_fix_max_items: 5\n',
        'utf8',
    );
    const valid = await loadReviewers(dir);
    assert.equal(valid.valid, true);
    assert.equal(valid.autoFixMinConfidence, 0.85);
    assert.equal(valid.autoFixMaxItems, 5);

    // 低于 0.5 或非正整数上限均报错
    await writeFile(
        path.join(dir, '.ai-review', 'reviewers.yml'),
        'auto_fix_min_confidence: 0.4\nauto_fix_max_items: 0\n',
        'utf8',
    );
    const invalid = await loadReviewers(dir);
    assert.equal(invalid.valid, false);
    assert.ok(invalid.errors.some((e) => e.includes('auto_fix_min_confidence')));
    assert.ok(invalid.errors.some((e) => e.includes('auto_fix_max_items')));
});
