import assert from 'node:assert/strict';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import {
    blockingUnresolvedCommentsForOption,
    getFindingActionPermissions,
    getIssueLifecycle,
    isFindingReasonRequired,
    validateCommand,
    validateSnapshot,
} from '../packages/protocol/dist/index.js';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api/api.js';
import { queryAuditHistoryEnvelope } from '../packages/dsh-plugin/dist/host/domain/audit-history.js';
import {
    parseReviewMarkdown,
    serializeReviewMarkdown,
} from '../packages/dsh-plugin/dist/host/store/frontmatter.js';
import { assertAppendOnlyHistory } from '../packages/dsh-plugin/dist/host/domain/history-guard.js';
import { quickReviewInvariants } from '../packages/dsh-plugin/dist/host/domain/invariants.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { commitCandidate, reviewFixture, sha256Hex, patchFixture } from './fixtures/contract.mjs';
import { createGitFixture, createIsolatedStatePath, runCommand } from './helpers.mjs';

const PATCH_SHA = sha256Hex(patchFixture());

function makeMeta(overrides = {}) {
    return {
        schemaVersion: 1,
        findingId: 'sm-v2-test',
        title: 'core: 四态领域模型测试',
        module: 'core',
        auditType: 'bugfix',
        issueKind: 'repair',
        dependsOn: null,
        priority: 'P1',
        baseRevision: 'a'.repeat(40),
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        owner: 'tester',
        tags: [],
        ticket: null,
        status: 'open',
        pause: null,
        verification: null,
        resolution: null,
        targetFiles: ['src/math.js'],
        recordRevision: 1,
        patches: [
            {
                id: 1,
                patch: '001.patch',
                optionId: 'opt-a',
                baseRevision: 'a'.repeat(40),
                author: 'ai',
                sha256: PATCH_SHA,
            },
        ],
        options: [
            {
                id: 'opt-a',
                title: '方案 A',
                tradeoff: '最小改动',
                confidence: 0.9,
                currentPatch: 1,
                gateChecks: ['node --version'],
            },
        ],
        observations: [],
        decisions: [],
        repairAttempts: [],
        comments: [],
        humanDecisions: [],
        approval: null,
        approvalHistory: [],
        rejection: null,
        commitMessage: 'core: 四态领域模型测试',
        ...overrides,
    };
}

function checkInv(meta) {
    return quickReviewInvariants({
        id: '2026-12/sm-v2',
        month: '2026-12',
        slug: 'sm-v2',
        meta,
    });
}

test('Scheme B (I8/I20): 4 态互斥子字段、跨账本同步与旧枚举严格拒绝', () => {
    // 1) 顶层序列化顺序：status -> pause -> verification -> resolution
    const text = serializeReviewMarkdown(makeMeta(), '# 问题与影响\nok\n');
    assert.match(text, /status: open\npause: null\nverification: null\nresolution: null\n/);
    assert.deepEqual(checkInv(parseReviewMarkdown(text).meta), []);

    // 2) 所有旧状态名与 issue_kind: deferred 均被解析器严格拒绝（零兼容层）
    for (const legacyStatus of [
        'pending',
        'changes_requested',
        'repair_failed',
        'awaiting_verification',
        'approved',
        'resolved',
    ]) {
        assert.throws(
            () => parseReviewMarkdown(reviewFixture('legacy', { status: legacyStatus })),
            /status/,
            `旧状态 ${legacyStatus} 必须被拒绝`,
        );
    }
    assert.throws(
        () => parseReviewMarkdown(reviewFixture('legacy-dep', { issueKind: 'deferred' })),
        /issue_kind/,
    );

    // 3) open 携带非空 verification / resolution 或无 defer 决策的 pause 均报不变量错误
    assert.ok(
        checkInv(makeMeta({ verification: 'in_progress' })).some((e) => e.includes('verification')),
    );
    assert.ok(checkInv(makeMeta({ resolution: 'approved' })).some((e) => e.includes('resolution')));
    assert.ok(
        checkInv(
            makeMeta({
                pause: { actor: 'tester', at: '2026-12-01T01:00:00Z', reason: '等发版' },
                decisions: [],
            }),
        ).some((e) => e.includes('defer')),
    );
    assert.deepEqual(
        checkInv(
            makeMeta({
                pause: { actor: 'tester', at: '2026-12-01T01:00:00Z', reason: '等发版' },
                decisions: [
                    {
                        action: 'defer',
                        actor: 'tester',
                        at: '2026-12-01T01:00:00Z',
                        reason: '等发版',
                    },
                ],
            }),
        ),
        [],
    );

    // 4) human_takeover 要求 verification 非空且 awaiting 必须对齐 latest lifecycle === external_completed
    assert.ok(
        checkInv(makeMeta({ status: 'human_takeover', verification: null })).some((e) =>
            e.includes('verification'),
        ),
    );
    assert.ok(
        checkInv(
            makeMeta({ status: 'human_takeover', verification: 'awaiting', decisions: [] }),
        ).some((e) => e.includes('external_completed')),
    );
    assert.deepEqual(
        checkInv(
            makeMeta({
                status: 'human_takeover',
                verification: 'awaiting',
                decisions: [
                    {
                        action: 'external_completed',
                        actor: 'tester',
                        at: '2026-12-01T02:00:00Z',
                        reason: '已外部修复',
                    },
                ],
            }),
        ),
        [],
    );

    // 5) closed/external_verified 要求 approval === null 且 observations[] 含 verdict === resolved
    assert.ok(
        checkInv(
            makeMeta({ status: 'closed', resolution: 'external_verified', observations: [] }),
        ).some((e) => e.includes('resolved')),
    );
    assert.deepEqual(
        checkInv(
            makeMeta({
                status: 'closed',
                resolution: 'external_verified',
                observations: [
                    {
                        auditId: '20261201-010000-repo',
                        baseRevision: 'a'.repeat(40),
                        at: '2026-12-01T03:00:00Z',
                        verdict: 'resolved',
                        reason: '已独立验证修复',
                        evidence: [
                            { path: 'src/math.js', line: 1, excerpt: 'a + b', reason: '已修复' },
                        ],
                    },
                ],
            }),
        ),
        [],
    );

    // 6) getIssueLifecycle 判别联合派生规则
    assert.deepEqual(getIssueLifecycle(makeMeta()), { status: 'open', pause: null });
    const samplePause = { actor: 't', at: '2026-12-01T00:00:00Z', reason: 'r' };
    assert.deepEqual(getIssueLifecycle(makeMeta({ pause: samplePause })), {
        status: 'open',
        pause: samplePause,
    });
    assert.deepEqual(
        getIssueLifecycle(makeMeta({ status: 'human_takeover', verification: 'in_progress' })),
        { status: 'human_takeover', verification: 'in_progress' },
    );
    assert.deepEqual(
        getIssueLifecycle(makeMeta({ status: 'human_takeover', verification: 'awaiting' })),
        { status: 'human_takeover', verification: 'awaiting' },
    );
    const sampleApproval = {
        approvedBy: 'tester',
        approvedAt: '2026-12-01T04:00:00Z',
        recordRevision: 1,
        optionId: 'opt-a',
        patchId: 1,
        patchSha256: PATCH_SHA,
        repairAttemptId: 1,
        baseRevision: 'a'.repeat(40),
        gateChecks: ['node --version'],
        gateResults: [{ command: 'node --version', exitCode: 0, durationMs: 1 }],
        confirmedDecisions: [],
        waivedDecisions: [],
    };
    assert.deepEqual(
        getIssueLifecycle(
            makeMeta({ status: 'closed', resolution: 'approved', approval: sampleApproval }),
        ),
        { status: 'closed', resolution: 'approved', approval: sampleApproval },
    );
    assert.deepEqual(
        getIssueLifecycle(makeMeta({ status: 'closed', resolution: 'external_verified' })),
        { status: 'closed', resolution: 'external_verified' },
    );
});

test('Scheme B (Protocol): 废止 resume、校验 acknowledgeUnresolvedComments 与 health/status 配对', () => {
    const baseCmd = {
        commandId: 'cmd-1',
        requestHash: 'a'.repeat(64),
        projectId: 'p1',
        nodeId: 'n1',
        bindingGeneration: 1,
        projectConfigRevision: 1,
        actor: { userId: 'u1', reviewIdentity: 'tester' },
        guard: {
            expectedRevision: 1,
            expectedOwner: 'tester',
            expectedUpdatedAt: '2026-12-01T00:00:00Z',
        },
        createdAt: '2026-12-01T00:00:00Z',
    };
    assert.throws(
        () => validateCommand({ ...baseCmd, operation: 'resume', payload: { id: '2026-12/a' } }),
        /operation/,
    );
    assert.throws(
        () =>
            validateCommand({
                ...baseCmd,
                operation: 'approve',
                payload: {
                    id: '2026-12/a',
                    optionId: 'opt-a',
                    patchId: 1,
                    acknowledgeUnresolvedComments: 'yes',
                },
            }),
        /acknowledgeUnresolvedComments/,
    );
    assert.equal(
        validateCommand({
            ...baseCmd,
            operation: 'approve',
            payload: {
                id: '2026-12/a',
                optionId: 'opt-a',
                patchId: 1,
                acknowledgeUnresolvedComments: true,
            },
        }).payload.acknowledgeUnresolvedComments,
        true,
    );

    // validateSnapshot: health === 'broken' ⇔ status === null
    const snapBase = {
        projectId: 'p1',
        bindingGeneration: 1,
        projectConfigRevision: 1,
        vcsSnapshot: 'snap-1',
        snapshotSequence: 1,
        collectedAt: '2026-12-01T00:00:00Z',
        audits: [],
        findings: [],
        errors: [],
    };
    assert.throws(
        () =>
            validateSnapshot({
                ...snapBase,
                queue: [
                    {
                        id: '2026-12/bad',
                        title: 'net: bad',
                        owner: 'tester',
                        health: 'broken',
                        status: 'open',
                    },
                ],
            }),
        /status/,
    );
    assert.throws(
        () =>
            validateSnapshot({
                ...snapBase,
                queue: [
                    {
                        id: '2026-12/ok',
                        title: 'net: ok',
                        owner: 'tester',
                        health: 'ok',
                        status: null,
                    },
                ],
            }),
        /status/,
    );
    assert.equal(
        validateSnapshot({
            ...snapBase,
            queue: [
                {
                    id: '2026-12/bad',
                    title: 'net: bad',
                    owner: 'tester',
                    health: 'broken',
                    status: null,
                },
            ],
        }).queue[0].health,
        'broken',
    );
});

test('Scheme B (I16): blockingUnresolvedCommentsForOption 跨重开周期隔离与按方案精准匹配', () => {
    const meta = makeMeta({
        recordRevision: 5,
        approvalHistory: [{ recordRevision: 2 }],
        comments: [
            // 上一审批周期（revision <= 2）未解决总体评论：不阻断本周期
            { id: 'c-old-gen', revision: 2, file: '', line: 0, status: 'unresolved' },
            // 当前周期（revision > 2）未解决总体评论：阻断
            { id: 'c-new-gen', revision: 3, file: '', line: 0, status: 'unresolved' },
            // 当前周期已解决总体评论：不阻断
            { id: 'c-res-gen', revision: 4, file: '', line: 0, status: 'resolved' },
            // 所选方案 opt-a 的未解决行内评论：阻断 opt-a，不阻断 opt-b
            {
                id: 'c-inline-a',
                revision: 3,
                optionId: 'opt-a',
                patchId: 1,
                file: 'src/math.js',
                line: 1,
                side: 'RIGHT',
                status: 'unresolved',
            },
            // 另一方案 opt-b 的未解决行内评论：不阻断 opt-a，阻断 opt-b
            {
                id: 'c-inline-b',
                revision: 3,
                optionId: 'opt-b',
                patchId: 2,
                file: 'src/math.js',
                line: 1,
                side: 'RIGHT',
                status: 'unresolved',
            },
        ],
    });
    assert.deepEqual(
        blockingUnresolvedCommentsForOption(meta, 'opt-a').map((c) => c.id),
        ['c-new-gen', 'c-inline-a'],
    );
    assert.deepEqual(
        blockingUnresolvedCommentsForOption(meta, 'opt-b').map((c) => c.id),
        ['c-new-gen', 'c-inline-b'],
    );
});

test('Scheme B (API & HistoryGuard): /resume 返回 404，awaiting 仅允许撤回外部完成，Mode B/Audit 保护 pause', async (t) => {
    const root = await createGitFixture();
    t.after(() => rm(root, { recursive: true, force: true }));
    const baseRev = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const cand = await commitCandidate(root, 'sm-v2-api', {
        review: { baseRevision: JSON.stringify(baseRev) },
    });
    const api = new ReviewApi({
        settings: {
            ...DEFAULT_SETTINGS,
            repoRoot: root,
            owner: 'tester',
            vcsType: 'git',
            syncBeforeApprove: false,
        },
        saveSettings: async (v) => v,
        statePath: await createIsolatedStatePath(),
    });
    await api.init();

    // 1) POST /resume 已废止返回 404
    const resumeRes = await api.invoke({
        method: 'POST',
        path: '/resume',
        body: { id: cand.id },
    });
    assert.equal(resumeRes.status, 404);

    // 2) (human_takeover, awaiting) 严禁 add_repair_hint / external_completed / accept_as_is / resume_review / defer
    const getGuard = async () => {
        const m = (await api.invoke({ method: 'GET', path: '/candidate', query: { id: cand.id } }))
            .body.candidate.meta;
        return {
            expectedRevision: m.recordRevision,
            expectedOwner: m.owner,
            expectedUpdatedAt: m.updatedAt,
        };
    };
    assert.equal(
        (
            await api.invoke({
                method: 'POST',
                path: '/finding/decision',
                body: {
                    id: cand.id,
                    ...(await getGuard()),
                    action: 'human_takeover',
                    reason: '接管',
                },
            })
        ).status,
        200,
    );
    assert.equal(
        (
            await api.invoke({
                method: 'POST',
                path: '/finding/decision',
                body: {
                    id: cand.id,
                    ...(await getGuard()),
                    action: 'external_completed',
                    reason: '已完成',
                },
            })
        ).status,
        200,
    );
    for (const forbidden of [
        { action: 'add_repair_hint', hint: '不应允许' },
        { action: 'external_completed', reason: '重复完成' },
        { action: 'accept_as_is', reason: '不应允许' },
        { action: 'resume_review', reason: '不应允许' },
        { action: 'defer', reason: '不应允许' },
    ]) {
        const res = await api.invoke({
            method: 'POST',
            path: '/finding/decision',
            body: { id: cand.id, ...(await getGuard()), ...forbidden },
        });
        assert.equal(res.status, 409, `awaiting 态必须拒绝 ${forbidden.action}`);
    }

    // 3) history-guard 保护 open.pause 不被 Mode B 或 audit 擅自清除/篡改
    const pausedMeta = makeMeta({
        pause: { actor: 'tester', at: '2026-12-01T01:00:00Z', reason: '等下周发布' },
        decisions: [
            { action: 'defer', actor: 'tester', at: '2026-12-01T01:00:00Z', reason: '等下周发布' },
        ],
    });
    const clearedPause = {
        ...structuredClone(pausedMeta),
        recordRevision: 2,
        updatedAt: '2026-12-01T02:00:00Z',
        pause: null,
    };
    assert.ok(
        assertAppendOnlyHistory(pausedMeta, clearedPause, {
            mode: 'mode_b',
            targetOptionId: 'opt-a',
        }).some((e) => e.includes('pause')),
    );
    assert.ok(
        assertAppendOnlyHistory(pausedMeta, clearedPause, { mode: 'audit' }).some((e) =>
            e.includes('pause'),
        ),
    );

    // 4) queryAuditHistoryEnvelope 默认排除 closed 且正确统计 countsByStatus 与 followUpCounts
    const wrap = (id, m) => ({
        id,
        month: '2026-12',
        slug: id.split('/')[1],
        dirPath: '',
        reviewPath: '',
        body: '',
        sections: {
            problem: '',
            rootCause: '',
            solution: '',
            humanJudgment: '',
            evidence: '',
            history: '',
        },
        humanJudgment: [],
        humanJudgmentDeclared: true,
        meta: m,
    });
    const env = queryAuditHistoryEnvelope(
        [
            wrap('2026-12/open-1', makeMeta({ findingId: 'open-1' })),
            wrap(
                '2026-12/paused-due',
                makeMeta({
                    findingId: 'paused-due',
                    pause: {
                        actor: 'tester',
                        at: '2026-11-01T00:00:00Z',
                        reason: '等发布',
                        reviewAfter: '2026-11-15',
                    },
                    decisions: [
                        {
                            action: 'defer',
                            actor: 'tester',
                            at: '2026-11-01T00:00:00Z',
                            reason: '等发布',
                            reviewAfter: '2026-11-15',
                        },
                    ],
                }),
            ),
            wrap(
                '2026-12/closed-1',
                makeMeta({
                    findingId: 'closed-1',
                    status: 'closed',
                    resolution: 'external_verified',
                }),
            ),
        ],
        '.',
        {},
        30,
        Date.parse('2026-12-01T00:00:00Z'),
    );
    assert.equal(env.total, 2, '默认历史查询应排除 closed 问题');
    assert.equal(env.countsByStatus.open, 2);
    assert.equal(env.countsByStatus.closed, 1);
    assert.deepEqual(env.followUpCounts, { paused: 1, duePaused: 1, awaitingVerification: 0 });
    assert.equal(
        getFindingActionPermissions(
            {
                status: 'open',
                pause: { actor: 't', at: '2026-12-01T00:00:00Z', reason: 'r' },
                verification: null,
            },
            true,
        ).canResumeReview,
        true,
    );
    assert.equal(isFindingReasonRequired('human_takeover', 'human_takeover', 'awaiting'), true);
});
