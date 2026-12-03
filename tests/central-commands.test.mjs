import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { testConcurrency } from './helpers.mjs';
import { setupCentral, registerNode, bindProject, approvePayload } from './central-helpers.mjs';

describe('central-commands', { concurrency: testConcurrency(4) }, () => {
    test('中央对 finding-decision 统一强制校验 ConcurrencyGuard 且拒绝伪造 owner', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const withoutGuard = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: {
                operation: 'finding-decision',
                idempotencyKey: 'no-guard',
                payload: { id: '2026-11/fix-retry', action: 'human_takeover' },
            },
        });
        assert.equal(withoutGuard.statusCode, 422, withoutGuard.body);
        assert.match(withoutGuard.json().error.message, /guard/);

        const forgedOwner = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: {
                operation: 'finding-decision',
                idempotencyKey: 'forged-owner',
                payload: { id: '2026-11/fix-retry', action: 'human_takeover', owner: 'other' },
                guard: {
                    expectedRevision: 1,
                    expectedOwner: '审核者甲',
                    expectedUpdatedAt: '2026-11-16T06:00:00.000Z',
                },
            },
        });
        assert.equal(forgedOwner.statusCode, 422, forgedOwner.body);

        const valid = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: {
                operation: 'finding-decision',
                idempotencyKey: 'valid-decision',
                payload: { id: '2026-11/fix-retry', action: 'human_takeover' },
                guard: {
                    expectedRevision: 1,
                    expectedOwner: '审核者甲',
                    expectedUpdatedAt: '2026-11-16T06:00:00.000Z',
                },
            },
        });
        assert.equal(valid.statusCode, 202, valid.body);
    });

    test('中央拒绝已废止旧操作且节点不会收到非法指令', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const { payload, ...request } = approvePayload('retired');
        for (const op of [
            'manual-revision',
            'reject',
            'reopen',
            'archive-stale',
            'convert',
            'dismiss-finding',
        ]) {
            const response = await app.inject({
                method: 'POST',
                url: `/api/v1/projects/${project.projectId}/commands`,
                headers,
                payload: { ...request, idempotencyKey: `retired-${op}`, operation: op, payload },
            });
            assert.equal(response.statusCode, 422, `${op}: ${response.body}`);
            assert.match(response.json().error.message, /operation/);
        }
        assert.deepEqual(
            (
                await app.inject({
                    method: 'POST',
                    url: '/node-api/v1/commands/poll',
                    headers: node.headers,
                    payload: { instanceId: node.instanceId },
                })
            ).json().commands,
            [],
        );
    });

    test('中央前置拒绝 comments 与 comments-batch 的 autoFix: true', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const guard = {
            expectedRevision: 1,
            expectedOwner: '审核者甲',
            expectedUpdatedAt: '2026-11-16T06:00:00.000Z',
        };
        for (const [operation, payload] of [
            [
                'comments',
                {
                    id: '2026-11/fix-retry',
                    content: '请补充边界测试',
                    optionId: 'opt-a',
                    patchId: 1,
                    autoFix: true,
                },
            ],
            [
                'comments-batch',
                {
                    id: '2026-11/fix-retry',
                    optionId: 'opt-a',
                    patchId: 1,
                    autoFix: true,
                    comments: [{ content: '请补充边界测试' }],
                },
            ],
        ]) {
            const response = await app.inject({
                method: 'POST',
                url,
                headers,
                payload: {
                    operation,
                    idempotencyKey: `autofix-${operation}`,
                    guard,
                    payload,
                },
            });
            assert.equal(response.statusCode, 422, `${operation}: ${response.body}`);
            assert.equal(response.json().error.code, 'bad_request');
        }
        assert.deepEqual(
            (
                await app.inject({
                    method: 'POST',
                    url: '/node-api/v1/commands/poll',
                    headers: node.headers,
                    payload: { instanceId: node.instanceId },
                })
            ).json().commands,
            [],
        );
    });

    test('中央拒绝废止的 reviewers-init，提供 GET /api/v1/users 与定时计划自定义 reviewIdentity', async (t) => {
        const { app, headers } = await setupCentral(t);
        app.database.createUser({
            username: 'auditor-bot',
            password: 'password-123456',
            reviewIdentity: 'auditor',
        });
        const node = await registerNode(app, 'node-v1', 'workspace-v1', { auditSelfTest: true });
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const initResp = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: {
                operation: 'reviewers-init',
                idempotencyKey: 'init-1',
                payload: { defaultOwner: '审核者甲' },
            },
        });
        assert.equal(initResp.statusCode, 422, initResp.body);

        // GET /api/v1/users 返回已登记评审用户的 reviewIdentity 且不泄露登录名或凭据
        const usersResp = await app.inject({
            method: 'GET',
            url: '/api/v1/users',
            headers,
        });
        assert.equal(usersResp.statusCode, 200, usersResp.body);
        const usersJson = usersResp.json();
        assert.deepEqual(usersJson.users, [
            { reviewIdentity: 'auditor' },
            { reviewIdentity: '审核者甲' },
        ]);

        // 定时审查计划支持显式指定已登记 reviewIdentity，未知用户返回 422
        const badPlan = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/audit-plans`,
            headers,
            payload: {
                name: '未知归属计划',
                enabled: true,
                startTime: '02:00',
                timeZone: 'UTC',
                recurrence: { kind: 'daily' },
                note: '',
                reviewIdentity: '不存在成员',
            },
        });
        assert.equal(badPlan.statusCode, 422, badPlan.body);

        const goodPlan = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/audit-plans`,
            headers,
            payload: {
                name: '固定审查者计划',
                enabled: true,
                startTime: '02:00',
                timeZone: 'UTC',
                recurrence: { kind: 'daily' },
                note: '',
                reviewIdentity: 'auditor',
            },
        });
        assert.equal(goodPlan.statusCode, 201, goodPlan.body);
        assert.equal(goodPlan.json().auditPlan.reviewIdentity, 'auditor');

        // SPEC §6.2：GET /api/v1/projects/:projectId/audits 必须返回 { audits, errors }
        const auditsResp = await app.inject({
            method: 'GET',
            url: `/api/v1/projects/${project.projectId}/audits`,
            headers,
        });
        assert.equal(auditsResp.statusCode, 200, auditsResp.body);
        const auditsJson = auditsResp.json();
        assert.ok(Array.isArray(auditsJson.audits), auditsResp.body);
        assert.ok(Array.isArray(auditsJson.errors), auditsResp.body);
    });

    test('指令幂等、项目写互斥，节点只能领取自己的项目', async (t) => {
        const { app, headers } = await setupCentral(t);
        const a = await registerNode(app, 'a', 'repo-a');
        const b = await registerNode(app, 'b', 'repo-b');
        const project = await bindProject(app, headers, a);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const first = await app.inject({ method: 'POST', url, headers, payload: approvePayload() });
        assert.equal(first.statusCode, 202, first.body);
        const repeated = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload(),
        });
        assert.equal(repeated.json().command.commandId, first.json().command.commandId);
        const conflict = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: { ...approvePayload(), payload: { id: 'other' } },
        });
        assert.equal(conflict.statusCode, 409);
        assert.equal(
            (
                await app.inject({
                    method: 'POST',
                    url,
                    headers,
                    payload: approvePayload('different-key'),
                })
            ).statusCode,
            409,
        );
        const poll = (n) =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/commands/poll',
                headers: n.headers,
                payload: { instanceId: n.instanceId },
            });
        assert.equal((await poll(b)).json().commands.length, 0);
        assert.equal((await poll(a)).json().commands[0].commandId, first.json().command.commandId);
        assert.equal((await poll(a)).json().commands[0].commandId, first.json().command.commandId);
    });

    test('终态事件去重且未决交付继续阻塞，中心重开不丢占用', async (t) => {
        const { app, headers, dataDir, createCentralApp } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const created = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload(),
        });
        const id = created.json().command.commandId;
        await app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        const event = {
            commandId: id,
            sequence: 1,
            type: 'result',
            result: {
                outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                delivery: { state: 'pending', commitRevision: 'abc' },
            },
        };
        const post = () =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/events',
                headers: node.headers,
                payload: { instanceId: node.instanceId, events: [event] },
            });
        assert.equal((await post()).statusCode, 200);
        assert.equal((await post()).json().acks[id], 1);
        const second = await createCentralApp({ dataDir });
        t.after(() => second.close());
        assert.equal(
            (await second.inject({ method: 'POST', url, headers, payload: approvePayload('next') }))
                .statusCode,
            409,
        );
        const record = await second.inject({ url: `/api/v1/commands/${id}`, headers });
        assert.equal(record.json().command.result.delivery.state, 'pending');
    });

    test('离线状态禁止新写，取消请求不清空占用', async (t) => {
        let now = new Date('2026-11-16T06:00:00.000Z');
        const { app, headers } = await setupCentral(t, { clock: () => now });
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const created = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload(),
        });
        const id = created.json().command.commandId;
        assert.equal(
            (
                await app.inject({
                    method: 'POST',
                    url: `/api/v1/commands/${id}/cancel`,
                    headers,
                    payload: {},
                })
            ).statusCode,
            200,
        );
        assert.equal(
            (await app.inject({ method: 'POST', url, headers, payload: approvePayload('next') }))
                .statusCode,
            409,
        );
        now = new Date(now.getTime() + 31000);
        const other = await registerNode(app, 'other', 'other-repo');
        const otherProject = await bindProject(app, headers, other);
        now = new Date(now.getTime() + 31000);
        assert.equal(
            (
                await app.inject({
                    method: 'POST',
                    url: `/api/v1/projects/${otherProject.projectId}/commands`,
                    headers,
                    payload: approvePayload(),
                })
            ).statusCode,
            503,
        );
    });

    test('恢复回报不能抹掉已证明的提交或将待交付降为不需交付', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const created = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload(),
        });
        const commandId = created.json().command.commandId;
        const outcome = { status: 'COMMITTED', commitRevision: 'abc', message: '已提交' };
        const report = (sequence, result) =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/events',
                headers: node.headers,
                payload: {
                    instanceId: node.instanceId,
                    events: [{ commandId, sequence, type: 'result', result }],
                },
            });
        assert.equal(
            (await report(1, { outcome, delivery: { state: 'pending', commitRevision: 'abc' } }))
                .statusCode,
            200,
        );
        // 携带 commitRevision 却声明 not_required 在协议层直接 422 拒绝；协议合法但试图改写已确认提交的恢复回报则 409 拒绝。
        assert.equal(
            (
                await report(2, {
                    outcome: { status: 'ABORTED', commitRevision: 'abc' },
                    delivery: { state: 'not_required' },
                })
            ).statusCode,
            422,
        );
        assert.equal(
            (
                await report(2, {
                    outcome,
                    delivery: { state: 'not_required', commitRevision: 'abc' },
                })
            ).statusCode,
            422,
        );
        assert.equal(
            (
                await report(2, {
                    outcome: { status: 'ABORTED', reason: 'COMMIT_FAILED' },
                    delivery: { state: 'not_required' },
                })
            ).statusCode,
            409,
        );
        assert.equal(
            (
                await report(2, {
                    outcome: {
                        status: 'REPAIR_FAILED',
                        reason: 'GATE_CHECK_FAILED',
                        commitRevision: 'abc',
                    },
                    delivery: { state: 'delivered', commitRevision: 'abc' },
                })
            ).statusCode,
            409,
        );
        assert.equal(
            (await app.inject({ method: 'POST', url, headers, payload: approvePayload('next') }))
                .statusCode,
            409,
        );
        assert.equal(
            (await report(2, { outcome, delivery: { state: 'delivered', commitRevision: 'abc' } }))
                .statusCode,
            200,
        );
        assert.deepEqual(
            (await app.inject({ url: `/api/v1/commands/${commandId}`, headers })).json().command
                .result.outcome,
            outcome,
        );
    });

    test('恢复控制必须由用户明确请求，不因轮询自动重试交付', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const created = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/commands`,
            headers,
            payload: approvePayload(),
        });
        const commandId = created.json().command.commandId;
        await app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                events: [
                    {
                        commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                            delivery: { state: 'pending', commitRevision: 'abc' },
                        },
                    },
                ],
            },
        });
        const poll = () =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/commands/poll',
                headers: node.headers,
                payload: { instanceId: node.instanceId },
            });
        assert.deepEqual((await poll()).json().recoveries, []);
        assert.equal(
            (
                await app.inject({
                    method: 'POST',
                    url: `/api/v1/commands/${commandId}/recover`,
                    headers,
                    payload: { confirmStopped: true },
                })
            ).statusCode,
            200,
        );
        assert.deepEqual((await poll()).json().recoveries, [commandId]);
    });

    test('中央 takeover 显式转派目标 owner 校验：已登记用户返回 202，未知用户返回 422', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app, 'node-takeover', 'repo-takeover');
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const guard = {
            expectedRevision: 1,
            expectedOwner: '审核者甲',
            expectedUpdatedAt: '2026-11-16T06:00:00.000Z',
        };

        const unknownOwner = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: {
                operation: 'takeover',
                idempotencyKey: 'takeover-unknown',
                payload: { id: '2026-11/fix-retry', owner: '不存在用户', reason: '转派测试' },
                guard,
            },
        });
        assert.equal(unknownOwner.statusCode, 422, unknownOwner.body);
        assert.match(unknownOwner.json().error.message, /不存在用户/);

        const validOwner = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: {
                operation: 'takeover',
                idempotencyKey: 'takeover-valid',
                payload: {
                    id: '2026-11/fix-retry',
                    owner: '审核者甲',
                    reason: '显式转派给有效用户',
                },
                guard,
            },
        });
        assert.equal(validOwner.statusCode, 202, validOwner.body);
        assert.equal(validOwner.json().command.payload.owner, '审核者甲');
    });

    test('AC-CENTRAL-08：approve 首份结果禁止以 not_required 绕过远端交付且保持项目写阻塞', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const created = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload('r05-not-required'),
        });
        assert.equal(created.statusCode, 202, created.body);
        const commandId = created.json().command.commandId;

        const bypass = await app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                events: [
                    {
                        commandId,
                        sequence: 1,
                        type: 'result',
                        result: {
                            outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                            delivery: { state: 'not_required' },
                        },
                    },
                ],
            },
        });
        assert.equal(bypass.statusCode, 422, bypass.body);
        assert.equal(bypass.json().error.code, 'bad_request');

        const stored = (await app.inject({ url: `/api/v1/commands/${commandId}`, headers })).json()
            .command;
        assert.notEqual(stored.state, 'completed');
        assert.equal(stored.result, undefined);
        const blocked = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload('r05-next-blocked'),
        });
        assert.equal(blocked.statusCode, 409, blocked.body);
    });

    test('AC-CENTRAL-08：approve 上报 delivered 时强制校验 delivery.commitRevision 存在且与 outcome 一致', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const created = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload('r05-delivered-rev'),
        });
        const commandId = created.json().command.commandId;
        const postEvent = (event) =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/events',
                headers: node.headers,
                payload: {
                    instanceId: node.instanceId,
                    events: [{ commandId, sequence: 1, ...event }],
                },
            });

        const missingDeliveryRev = await postEvent({
            type: 'result',
            result: {
                outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                delivery: { state: 'delivered' },
            },
        });
        assert.equal(missingDeliveryRev.statusCode, 422, missingDeliveryRev.body);

        const mismatchedRev = await postEvent({
            type: 'result',
            result: {
                outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                delivery: { state: 'delivered', commitRevision: 'def' },
            },
        });
        assert.equal(mismatchedRev.statusCode, 422, mismatchedRev.body);

        const matched = await postEvent({
            type: 'result',
            result: {
                outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                delivery: { state: 'delivered', commitRevision: 'abc' },
            },
        });
        assert.equal(matched.statusCode, 200, matched.body);
        const finished = (
            await app.inject({ url: `/api/v1/commands/${commandId}`, headers })
        ).json().command;
        assert.equal(finished.state, 'completed');
        assert.equal(finished.result.delivery.state, 'delivered');
        assert.equal(finished.result.delivery.commitRevision, 'abc');
    });

    test('AC-CENTRAL-08：结果校验绑定 operation 与 event.type，拒绝跨协议状态、非法自检结果及非 result 事件携带 result', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app, 'node-r05', 'ws-r05', { auditSelfTest: true });
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;

        const approveCmd = (
            await app.inject({
                method: 'POST',
                url,
                headers,
                payload: approvePayload('r05-op-bound'),
            })
        ).json().command;
        const sendApprove = (event) =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/events',
                headers: node.headers,
                payload: {
                    instanceId: node.instanceId,
                    events: [{ commandId: approveCmd.commandId, sequence: 1, ...event }],
                },
            });

        for (const badResult of [
            {
                outcome: { status: 'MANUAL_REQUIRED', prompt: 'x' },
                delivery: { state: 'not_required' },
            },
            {
                outcome: { status: 'VALIDATION_FAILED', errors: ['e'] },
                delivery: { state: 'not_required' },
            },
            {
                outcome: { status: 'ABORTED', reason: 'REBASE_CONFLICT' },
                delivery: { state: 'not_required' },
            },
            {
                outcome: { status: 'ABORTED', reason: 'BASE_UNCHANGED' },
                delivery: { state: 'not_required' },
            },
        ]) {
            const res = await sendApprove({ type: 'result', result: badResult });
            assert.equal(res.statusCode, 422, JSON.stringify({ badResult, body: res.body }));
        }

        const progressWithResult = await sendApprove({
            type: 'progress',
            result: {
                outcome: { status: 'ABORTED', reason: 'COMMIT_FAILED' },
                delivery: { state: 'not_required' },
            },
        });
        assert.equal(progressWithResult.statusCode, 422, progressWithResult.body);

        const acceptedWithResult = await sendApprove({
            type: 'accepted',
            result: {
                outcome: { status: 'ABORTED', reason: 'COMMIT_FAILED' },
                delivery: { state: 'not_required' },
            },
        });
        assert.equal(acceptedWithResult.statusCode, 422, acceptedWithResult.body);

        const recoveryWithCommitted = await sendApprove({
            type: 'recovery_required',
            result: {
                outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                delivery: { state: 'delivered', commitRevision: 'abc' },
            },
        });
        assert.equal(recoveryWithCommitted.statusCode, 422, recoveryWithCommitted.body);

        // 正常完成 approve 释放项目后，再测试 audit-self-test 的结果约束
        const doneApprove = await sendApprove({
            type: 'result',
            result: {
                outcome: { status: 'ABORTED', reason: 'STATE_CONFLICT' },
                delivery: { state: 'not_required' },
            },
        });
        assert.equal(doneApprove.statusCode, 200, doneApprove.body);

        const selfTestCmd = (
            await app.inject({
                method: 'POST',
                url: '/api/v1/test',
                headers,
                payload: { projectId: project.projectId, idempotencyKey: 'r05-selftest' },
            })
        ).json().command;
        const sendSelfTest = (result) =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/events',
                headers: node.headers,
                payload: {
                    instanceId: node.instanceId,
                    events: [
                        { commandId: selfTestCmd.commandId, sequence: 1, type: 'result', result },
                    ],
                },
            });
        assert.equal(
            (
                await sendSelfTest({
                    outcome: { status: 'COMMITTED', commitRevision: 'abc' },
                    delivery: { state: 'delivered', commitRevision: 'abc' },
                })
            ).statusCode,
            422,
        );
        assert.equal(
            (
                await sendSelfTest({
                    outcome: { status: 'SUCCEEDED' },
                    delivery: { state: 'delivered', commitRevision: 'abc' },
                })
            ).statusCode,
            422,
        );
        assert.equal(
            (
                await sendSelfTest({
                    outcome: { status: 'SUCCEEDED' },
                    delivery: { state: 'not_required' },
                })
            ).statusCode,
            200,
        );
    });

    test('AC-UI-01：已完成任务的 stage/stages 终态投影不被迟到进度回写，仍确认序号并保留日志', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const created = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload('r11-completed-stage'),
        });
        assert.equal(created.statusCode, 202, created.body);
        const commandId = created.json().command.commandId;
        const completedStages = [
            { stage: 'workspace_check', status: 'completed' },
            { stage: 'sync', status: 'skipped' },
            { stage: 'apply', status: 'completed' },
            { stage: 'agent_assist', status: 'skipped' },
            { stage: 'gate_checks', status: 'completed' },
            { stage: 'commit', status: 'completed' },
            { stage: 'deliver', status: 'completed' },
        ];
        const postEvent = (event) =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/events',
                headers: node.headers,
                payload: { instanceId: node.instanceId, events: [{ commandId, ...event }] },
            });

        const terminal = await postEvent({
            sequence: 1,
            type: 'result',
            stage: 'deliver',
            stages: completedStages,
            result: {
                outcome: { status: 'COMMITTED', commitRevision: 'rev-r11' },
                delivery: { state: 'delivered', commitRevision: 'rev-r11' },
            },
        });
        assert.equal(terminal.statusCode, 200, terminal.body);
        assert.equal(terminal.json().acks[commandId], 1);

        const lateProgress = await postEvent({
            sequence: 2,
            type: 'progress',
            stage: 'gate_checks',
            stages: [{ stage: 'gate_checks', status: 'running' }],
            logs: ['迟到的门禁阶段日志'],
        });
        assert.equal(lateProgress.statusCode, 200, lateProgress.body);
        assert.equal(lateProgress.json().acks[commandId], 2);

        const detail = (await app.inject({ url: `/api/v1/commands/${commandId}`, headers })).json()
            .command;
        assert.equal(detail.state, 'completed');
        assert.equal(detail.stage, 'deliver');
        assert.deepEqual(detail.stages, completedStages);

        const logs = (await app.inject({ url: `/api/v1/tasks/${commandId}/logs`, headers })).json();
        assert.deepEqual(logs.log, ['迟到的门禁阶段日志']);
    });

    test('AC-UI-01：recovery_required 下拒绝普通迟到进度回退阶段，仅允许 deliver 阶段更新与合法恢复结果推进', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app);
        const project = await bindProject(app, headers, node);
        const url = `/api/v1/projects/${project.projectId}/commands`;
        const created = await app.inject({
            method: 'POST',
            url,
            headers,
            payload: approvePayload('r11-recovery-stage'),
        });
        const commandId = created.json().command.commandId;
        const failedDeliverStages = [
            { stage: 'workspace_check', status: 'completed' },
            { stage: 'apply', status: 'completed' },
            { stage: 'gate_checks', status: 'completed' },
            { stage: 'commit', status: 'completed' },
            { stage: 'deliver', status: 'failed', detail: '推送超时' },
        ];
        const retryingDeliverStages = [
            ...failedDeliverStages.slice(0, 4),
            { stage: 'deliver', status: 'running' },
        ];
        const finalDeliverStages = [
            ...failedDeliverStages.slice(0, 4),
            { stage: 'deliver', status: 'completed' },
        ];
        const postEvent = (event) =>
            app.inject({
                method: 'POST',
                url: '/node-api/v1/events',
                headers: node.headers,
                payload: { instanceId: node.instanceId, events: [{ commandId, ...event }] },
            });

        assert.equal(
            (
                await postEvent({
                    sequence: 1,
                    type: 'result',
                    stage: 'deliver',
                    stages: failedDeliverStages,
                    result: {
                        outcome: { status: 'COMMITTED', commitRevision: 'rev-rec' },
                        delivery: {
                            state: 'pending',
                            commitRevision: 'rev-rec',
                            reason: '推送超时',
                        },
                    },
                })
            ).statusCode,
            200,
        );

        const lateGate = await postEvent({
            sequence: 2,
            type: 'progress',
            stage: 'gate_checks',
            stages: [{ stage: 'gate_checks', status: 'running' }],
            logs: ['迟到进度'],
        });
        assert.equal(lateGate.statusCode, 200, lateGate.body);
        assert.equal(lateGate.json().acks[commandId], 2);
        const afterLate = (
            await app.inject({ url: `/api/v1/commands/${commandId}`, headers })
        ).json().command;
        assert.equal(afterLate.state, 'recovery_required');
        assert.equal(afterLate.stage, 'deliver');
        assert.deepEqual(afterLate.stages, failedDeliverStages);

        const deliverRetry = await postEvent({
            sequence: 3,
            type: 'progress',
            stage: 'deliver',
            stages: retryingDeliverStages,
            logs: ['重试远端交付'],
        });
        assert.equal(deliverRetry.statusCode, 200, deliverRetry.body);
        const afterRetry = (
            await app.inject({ url: `/api/v1/commands/${commandId}`, headers })
        ).json().command;
        assert.equal(afterRetry.state, 'recovery_required');
        assert.equal(afterRetry.stage, 'deliver');
        assert.deepEqual(afterRetry.stages, retryingDeliverStages);

        const recovered = await postEvent({
            sequence: 4,
            type: 'result',
            stage: 'deliver',
            stages: finalDeliverStages,
            result: {
                outcome: { status: 'COMMITTED', commitRevision: 'rev-rec' },
                delivery: { state: 'delivered', commitRevision: 'rev-rec' },
            },
        });
        assert.equal(recovered.statusCode, 200, recovered.body);
        const done = (await app.inject({ url: `/api/v1/commands/${commandId}`, headers })).json()
            .command;
        assert.equal(done.state, 'completed');
        assert.equal(done.stage, 'deliver');
        assert.deepEqual(done.stages, finalDeliverStages);
    });

    test('SPEC §9.6 / §6.1：recover 严格校验 discardUnpublishedAudit 布尔类型且仅限 audit 指令', async (t) => {
        const { app, headers } = await setupCentral(t);
        const node = await registerNode(app, 'n-rec-check', 'ws-rec-check');
        const project = await bindProject(app, headers, node);
        const created = await app.inject({
            method: 'POST',
            url: `/api/v1/projects/${project.projectId}/commands`,
            headers,
            payload: approvePayload('rec-approve-key'),
        });
        assert.equal(created.statusCode, 202);
        const commandId = created.json().command.commandId;
        await app.inject({
            method: 'POST',
            url: '/node-api/v1/commands/poll',
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        await app.inject({
            method: 'POST',
            url: `/node-api/v1/commands/${commandId}/ack`,
            headers: node.headers,
            payload: { instanceId: node.instanceId },
        });
        await app.inject({
            method: 'POST',
            url: '/node-api/v1/events',
            headers: node.headers,
            payload: {
                instanceId: node.instanceId,
                events: [
                    {
                        commandId,
                        sequence: 1,
                        type: 'recovery_required',
                        result: {
                            outcome: {
                                status: 'RECOVERY_REQUIRED',
                                reason: 'COMMIT_OUTCOME_UNKNOWN',
                            },
                            delivery: { state: 'unknown' },
                        },
                    },
                ],
            },
        });
        const badType = await app.inject({
            method: 'POST',
            url: `/api/v1/commands/${commandId}/recover`,
            headers,
            payload: { confirmStopped: true, discardUnpublishedAudit: 'true' },
        });
        assert.equal(badType.statusCode, 422, badType.body);

        const nonAuditDiscard = await app.inject({
            method: 'POST',
            url: `/api/v1/commands/${commandId}/recover`,
            headers,
            payload: { confirmStopped: true, discardUnpublishedAudit: true },
        });
        assert.equal(nonAuditDiscard.statusCode, 422, nonAuditDiscard.body);
    });
});
