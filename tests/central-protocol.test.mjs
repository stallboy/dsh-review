import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

const entry = new URL('../packages/protocol/dist/index.js', import.meta.url);

async function protocol() {
    assert.equal(existsSync(entry), true, '中央协议模块必须先实现并构建');
    return import(entry.href);
}

function command() {
    return {
        commandId: 'cmd-1',
        requestHash: 'a'.repeat(64),
        projectId: 'project-a',
        nodeId: 'node-a',
        bindingGeneration: 1,
        projectConfigRevision: 1,
        operation: 'approve',
        actor: { userId: 'user-a', reviewIdentity: '审核者甲' },
        payload: {
            id: '2026-11/fix-retry',
            optionId: 'opt-a',
            patchId: 1,
            confirmedDecisions: ['cancel'],
            waivedDecisions: [],
        },
        guard: {
            expectedRevision: 2,
            expectedOwner: '审核者甲',
            expectedUpdatedAt: '2026-11-16T06:00:00.000Z',
        },
        createdAt: '2026-11-16T06:10:00.000Z',
    };
}

test('中央协议保留受信身份、绑定、配置和批准 guard', async () => {
    const { validateCommand, PROTOCOL_VERSION } = await protocol();
    assert.equal(PROTOCOL_VERSION, 1);
    assert.deepEqual(validateCommand(command()), command());
});

test('批准和问题写操作缺少 guard 或非正版本号时拒绝', async () => {
    const { validateCommand } = await protocol();
    const missing = command();
    delete missing.guard;
    assert.throws(() => validateCommand(missing), /guard/);
    assert.throws(
        () =>
            validateCommand({
                ...missing,
                operation: 'finding-decision',
                payload: { id: '2026-11/fix-retry', action: 'human_takeover' },
            }),
        /guard/,
    );
    assert.throws(
        () => validateCommand({ ...command(), guard: { ...command().guard, expectedRevision: 0 } }),
        /expectedRevision/,
    );
});

test('中央协议拒绝未知或已废止操作与非法载荷字段', async () => {
    const { validateCommand } = await protocol();
    assert.throws(() => validateCommand({ ...command(), operation: 'shell' }), /operation/);
    assert.throws(
        () =>
            validateCommand({
                ...command(),
                operation: 'manual-revision',
                payload: { id: command().payload.id, patchText: 'diff' },
            }),
        /operation/,
    );
    assert.throws(
        () =>
            validateCommand({
                ...command(),
                operation: 'dismiss-finding',
                payload: { auditId: '../secret', findingId: 'f1', reason: 'test' },
            }),
        /operation/,
    );
    assert.throws(
        () =>
            validateCommand({
                ...command(),
                operation: 'reject',
                payload: { id: command().payload.id, reason: 'test' },
            }),
        /operation/,
    );
    assert.throws(
        () =>
            validateCommand({
                ...command(),
                operation: 'ai-fix',
                payload: { id: command().payload.id, patchText: 'diff' },
            }),
        /payload\.patchText/,
    );
    assert.throws(() => validateCommand({ ...command(), projectId: '../other' }), /projectId/);
    assert.throws(
        () => validateCommand({ ...command(), bindingGeneration: Number.NaN }),
        /bindingGeneration/,
    );
    assert.throws(
        () =>
            validateCommand({
                ...command(),
                payload: { id: '2026-11/fix-retry', owner: 'forged' },
            }),
        /payload\.owner/,
    );
    assert.doesNotThrow(() =>
        validateCommand({
            ...command(),
            operation: 'comments',
            payload: {
                id: '2026-11/fix-retry',
                file: '',
                line: 0,
                revision: 1,
                content: '总体意见',
            },
        }),
    );
    assert.throws(
        () =>
            validateCommand({
                ...command(),
                operation: 'comments',
                payload: {
                    id: '2026-11/fix-retry',
                    file: 'src/main.ts',
                    line: 0,
                    revision: 1,
                    content: '行内意见',
                },
            }),
        /payload\.line/,
    );
});

test('快照要求正序号与完整独立的项目版本', async () => {
    const { validateSnapshot } = await protocol();
    const snapshot = {
        projectId: 'project-a',
        bindingGeneration: 1,
        projectConfigRevision: 1,
        snapshotSequence: 3,
        vcsSnapshot: 'commit-a',
        collectedAt: '2026-11-16T06:00:00.000Z',
        currentBase: null,
        counts: {},
        queue: [],
        findings: [],
        audits: [],
        errors: [],
    };
    assert.deepEqual(validateSnapshot(snapshot), snapshot);
    assert.throws(
        () => validateSnapshot({ ...snapshot, snapshotSequence: -1 }),
        /snapshotSequence/,
    );
    assert.throws(() => validateSnapshot({ ...snapshot, queue: {} }), /queue/);
});

test('validateManagedResult 按 operation 绑定终态、交付义务与版本一致性并保留未知扩展字段', async () => {
    const { validateManagedResult } = await protocol();

    const approved = {
        outcome: { status: 'COMMITTED', commitRevision: 'rev-1', futureExt: 'keep' },
        delivery: { state: 'delivered', commitRevision: 'rev-1' },
    };
    assert.deepEqual(validateManagedResult('approve', approved), approved);
    assert.deepEqual(
        validateManagedResult('approve', {
            outcome: {
                status: 'REPAIR_FAILED',
                reason: 'GATE_CHECK_FAILED',
                commitRevision: 'rev-fail',
            },
            delivery: { state: 'delivered', commitRevision: 'rev-fail' },
        }).outcome.status,
        'REPAIR_FAILED',
    );
    assert.throws(
        () =>
            validateManagedResult('approve', {
                outcome: { status: 'REPAIR_FAILED', reason: 'GATE_CHECK_FAILED' },
                delivery: { state: 'not_required' },
            }),
        /commitRevision/,
    );
    assert.throws(
        () =>
            validateManagedResult('approve', {
                outcome: { status: 'COMMITTED', commitRevision: 'rev-1' },
                delivery: { state: 'not_required' },
            }),
        /not_required/,
    );
    assert.throws(
        () =>
            validateManagedResult('approve', {
                outcome: { status: 'ABORTED', reason: 'REBASE_CONFLICT' },
                delivery: { state: 'not_required' },
            }),
        /REBASE_CONFLICT/,
    );

    assert.equal(
        validateManagedResult('audit', {
            outcome: { status: 'VALIDATION_FAILED', commitRevision: 'rev-partial', errors: ['e1'] },
            delivery: { state: 'delivered', commitRevision: 'rev-partial' },
        }).outcome.status,
        'VALIDATION_FAILED',
    );
    assert.throws(
        () =>
            validateManagedResult('audit', {
                outcome: { status: 'VALIDATION_FAILED', commitRevision: 'rev-partial' },
                delivery: { state: 'not_required' },
            }),
        /not_required/,
    );
    assert.throws(
        () =>
            validateManagedResult('audit', {
                outcome: { status: 'SUCCEEDED' },
                delivery: { state: 'not_required' },
            }),
        /SUCCEEDED/,
    );

    assert.throws(
        () =>
            validateManagedResult('comments', {
                outcome: { status: 'SUCCEEDED' },
                delivery: { state: 'not_required' },
            }),
        /SUCCEEDED/,
    );
    assert.equal(
        validateManagedResult('comments', {
            outcome: { status: 'COMMITTED', commitRevision: 'rev-c1' },
            delivery: { state: 'pending', commitRevision: 'rev-c1' },
        }).outcome.status,
        'COMMITTED',
    );

    assert.equal(
        validateManagedResult('sync', {
            outcome: { status: 'SUCCEEDED' },
            delivery: { state: 'not_required' },
        }).outcome.status,
        'SUCCEEDED',
    );
    assert.throws(
        () =>
            validateManagedResult('sync', {
                outcome: { status: 'COMMITTED', commitRevision: 'rev-s1' },
                delivery: { state: 'delivered', commitRevision: 'rev-s1' },
            }),
        /COMMITTED/,
    );
    assert.throws(
        () =>
            validateManagedResult('audit-self-test', {
                outcome: { status: 'SUCCEEDED' },
                delivery: { state: 'delivered', commitRevision: 'rev-t1' },
            }),
        /commitRevision/,
    );
    assert.equal(
        validateManagedResult('recovery-clear', {
            outcome: { status: 'RECOVERY_REQUIRED', reason: 'NODE_RESTARTED' },
            delivery: { state: 'unknown' },
        }).outcome.status,
        'RECOVERY_REQUIRED',
    );
});
