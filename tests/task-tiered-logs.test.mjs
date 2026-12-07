/**
 * 两级任务日志与按需回源调试日志验证（AC-TASK-LOG-01）：
 * 1. TaskDebugLogStore：凭据脱敏、绝对偏移增量读取、节点重启读盘保持偏移一致、缺失任务优雅提示；
 * 2. JobManager：ctx.log（info）与 ctx.debug（debug）严格隔离，debug 绝不进入 job.log；
 * 3. runAgent：总调度/外部执行器的全部 stdout/stderr（含 DSH tool_use/thinking JSON 事件）仅进入 debugLog，不污染常态 log；
 * 4. 中央 + 节点端到端按需回源：平时常态日志仅含 info；任务运行中与完成后均可按需回源完整 debug 流；节点离线返回 503 且不影响中央关键日志。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    AUDIT_STAGE1_ORDER,
    AUDIT_STAGE2_ORDER,
    AUDIT_STAGE_ORDER,
    auditStageLabel,
    validateDebugLogQueryResult,
} from '../packages/protocol/dist/index.js';
import { JobManager } from '../packages/dsh-plugin/dist/host/runtime/jobs.js';
import { runAgent } from '../packages/dsh-plugin/dist/host/runtime/runner.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/runtime/settings.js';
import { TaskDebugLogStore } from '../packages/dsh-plugin/dist/host/runtime/task-debug-log.js';
import { ManagedJournal } from '../packages/dsh-plugin/dist/managed/managed-journal.js';
import { ManagedNode } from '../packages/dsh-plugin/dist/managed/managed-node.js';
import { bindProject, registerNode, setupCentral } from './central-helpers.mjs';

test('Protocol: 细化 AuditStage 与 validateDebugLogQueryResult 契约校验', () => {
    assert.deepEqual(AUDIT_STAGE1_ORDER, [
        'audit_prepare',
        'audit_scan',
        'audit_verify',
        'audit_patch',
        'audit_publish',
    ]);
    assert.deepEqual(AUDIT_STAGE2_ORDER, ['auto_fix_select', 'auto_fix_apply', 'audit_report']);
    assert.deepEqual(AUDIT_STAGE_ORDER, [...AUDIT_STAGE1_ORDER, ...AUDIT_STAGE2_ORDER, 'deliver']);
    assert.equal(auditStageLabel('audit_prepare'), '准备启动');
    assert.equal(auditStageLabel('audit_verify'), '独立复核');
    assert.equal(auditStageLabel('audit_publish'), '归档与提交');

    const ok = validateDebugLogQueryResult({
        queryId: 'q-1',
        status: 'ready',
        data: {
            log: ['[10:00:00] [DEBUG] [codex:stderr] line 1'],
            entries: [
                {
                    at: '2026-12-07T10:00:00.000Z',
                    level: 'debug',
                    line: '[codex:stderr] line 1',
                },
            ],
            logOffset: 1,
            totalLogLines: 1,
            earliestLogOffset: 0,
            logResetRequired: false,
            available: true,
        },
    });
    assert.equal(ok.status, 'ready');
    assert.equal(ok.data?.entries?.length, 1);

    assert.throws(
        () =>
            validateDebugLogQueryResult({
                queryId: 'q-1',
                status: 'ready',
                data: {
                    log: [],
                    entries: [{ at: '2026-12-07T10:00:00.000Z', level: 'trace', line: 'x' }],
                    logOffset: 0,
                    totalLogLines: 0,
                    earliestLogOffset: 0,
                    logResetRequired: false,
                    available: true,
                },
            }),
        /level/,
    );
});

test('TaskDebugLogStore: 凭据脱敏、增量偏移、重启读盘恢复与缺失提示', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-debug-log-store-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const store = new TaskDebugLogStore(dir);
    const missing = store.read('cmd-nonexistent', 0);
    assert.equal(missing.available, false);
    assert.equal(missing.log.length, 0);
    assert.match(missing.message ?? '', /未找到/);

    store.append('cmd-alpha', 'info', '[stage] 启动初审 scan-1');
    store.append('cmd-alpha', 'debug', '[codex:stderr] Authorization: Bearer super-secret-token');
    store.append('cmd-alpha', 'debug', '[codex] reading src/index.ts');

    const first = store.read('cmd-alpha', 0);
    assert.equal(first.available, true);
    assert.equal(first.totalLogLines, 3);
    assert.equal(first.logOffset, 3);
    assert.equal(first.entries?.length, 3);
    assert.equal(first.entries?.[0]?.level, 'info');
    assert.equal(first.entries?.[1]?.level, 'debug');
    assert.equal(first.entries?.[1]?.line.includes('super-secret-token'), false);
    assert.match(first.entries?.[1]?.line ?? '', /Bearer \[REDACTED\]/);

    // 增量读取
    store.append('cmd-alpha', 'info', '[stage] 完成 scan-1');
    const inc = store.read('cmd-alpha', first.logOffset);
    assert.equal(inc.logResetRequired, false);
    assert.equal(inc.entries?.length, 1);
    assert.equal(inc.entries?.[0]?.line, '[stage] 完成 scan-1');
    assert.equal(inc.logOffset, 4);

    // 模拟节点重启：新实例从磁盘加载，偏移依然完全精确
    const reopened = new TaskDebugLogStore(dir);
    const afterRestart = reopened.read('cmd-alpha', 2);
    assert.equal(afterRestart.available, true);
    assert.equal(afterRestart.logResetRequired, false);
    assert.equal(afterRestart.logOffset, 4);
    assert.equal(afterRestart.entries?.length, 2);
    assert.equal(afterRestart.entries?.[0]?.line, '[codex] reading src/index.ts');
    assert.equal(afterRestart.entries?.[1]?.line, '[stage] 完成 scan-1');

    // 越界 since 触发 logResetRequired
    const resetRead = reopened.read('cmd-alpha', 99);
    assert.equal(resetRead.logResetRequired, true);
    assert.equal(resetRead.entries?.length, 4);
    assert.equal(resetRead.hasMore, false);

    // 大日志分页限流：单页超限时推进 logOffset 并设置 hasMore=true，防止触发 2 MiB 请求体超限
    for (let i = 0; i < 6; i += 1) {
        store.append('cmd-paged', 'debug', `[codex] chunk-${String(i)} ${'x'.repeat(1200)}`);
    }
    const page1 = store.read('cmd-paged', 0, { maxLines: 2, maxBytes: 4096 });
    assert.equal(page1.available, true);
    assert.equal(page1.entries?.length, 2);
    assert.equal(page1.logOffset, 2);
    assert.equal(page1.totalLogLines, 6);
    assert.equal(page1.hasMore, true);

    const page2 = store.read('cmd-paged', page1.logOffset, { maxLines: 2, maxBytes: 4096 });
    assert.equal(page2.entries?.length, 2);
    assert.equal(page2.logOffset, 4);
    assert.equal(page2.hasMore, true);

    const page3 = store.read('cmd-paged', page2.logOffset, { maxLines: 10, maxBytes: 65536 });
    assert.equal(page3.entries?.length, 2);
    assert.equal(page3.logOffset, 6);
    assert.equal(page3.hasMore, false);
});

test('JobManager: info 进入 job.log 且镜像本地调试，debug 绝不进入 job.log', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-job-tiered-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const debugStore = new TaskDebugLogStore(dir);
    const currentCommandId = 'cmd-job-1';
    const manager = new JobManager({
        debugLogStore: debugStore,
        resolveCommandId: () => currentCommandId,
    });

    let done;
    const settled = new Promise((resolve) => {
        done = resolve;
    });
    const job = manager.start('audit', async (ctx) => {
        ctx.log('[stage] 开始执行 scan-1');
        ctx.debug('[codex:stderr] OpenAI Codex v0.x banner');
        ctx.debug('[codex:stderr] thinking about file A...');
        ctx.log('[stage] 完成 scan-1（发现 3 条线索）');
        done();
        return { status: 'COMMITTED' };
    });
    await settled;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const record = manager.get(job.id);
    assert.deepEqual(record?.log, [
        '[stage] 开始执行 scan-1',
        '[stage] 完成 scan-1（发现 3 条线索）',
    ]);
    assert.equal(
        record?.log.some((line) => line.includes('codex')),
        false,
        'codex 调试日志不得污染 job.log',
    );

    const debugView = debugStore.read('cmd-job-1', 0);
    assert.equal(debugView.available, true);
    assert.equal(debugView.entries?.length, 4);
    assert.deepEqual(
        debugView.entries?.map((e) => e.level),
        ['info', 'debug', 'debug', 'info'],
    );
});

test('runAgent: 子进程 stdout/stderr 与 DSH tool_use/thinking JSON 仅入 debugLog，不污染常态 log', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-run-agent-tiered-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, 'mock-agent.mjs');
    await writeFile(
        scriptPath,
        [
            'console.error("codex banner stderr noisy line");',
            'console.log(JSON.stringify({ type: "tool_use", name: "read_file", input: { path: "secret.ts" } }));',
            'console.log(JSON.stringify({ type: "thinking", text: "deep internal reasoning" }));',
            'console.log(JSON.stringify({ type: "assistant", text: JSON.stringify({ verdict: "equivalent", summary: "ok" }) }));',
        ].join('\n'),
        'utf8',
    );
    const infoLogs = [];
    const debugLogs = [];

    const res = await runAgent({
        kind: 'external',
        settings: {
            ...DEFAULT_SETTINGS,
            runner: 'external',
            externalCommand: `"${process.execPath}" "${scriptPath}"`,
        },
        cwd: dir,
        prompt: 'hello',
        label: '测试执行器',
        log: (line) => infoLogs.push(line),
        debugLog: (line) => debugLogs.push(line),
    });

    assert.equal(res.ok, true);
    assert.match(res.assistantText, /equivalent/);
    assert.equal(
        infoLogs.length,
        1,
        `常态 log 应仅有精简启动提示，实际：${JSON.stringify(infoLogs)}`,
    );
    assert.match(infoLogs[0], /启动执行器/);
    assert.equal(
        infoLogs.some(
            (l) => l.includes('codex banner') || l.includes('tool_use') || l.includes('thinking'),
        ),
        false,
    );
    assert.equal(
        debugLogs.some((l) => l.includes('codex banner stderr noisy line')),
        true,
    );
    assert.equal(
        debugLogs.some((l) => l.includes('tool_use')),
        true,
    );
    assert.equal(
        debugLogs.some((l) => l.includes('deep internal reasoning')),
        true,
    );
});

test('Central + ManagedNode: 平时仅上报关键信息；运行中与终态均支持按需回源调试日志；离线返回 503', async (t) => {
    const { app, headers } = await setupCentral(t);
    const registration = await registerNode(app, 'node-debug', 'ws-debug', {
        auditSelfTest: true,
        supportsAuditAutoFix: true,
    });
    const project = await bindProject(app, headers, registration);

    const directory = await mkdtemp(path.join(os.tmpdir(), 'central-debug-query-'));
    const journal = new ManagedJournal(path.join(directory, 'node.sqlite'));
    const debugStore = new TaskDebugLogStore(directory);

    let releaseTask;
    const taskHold = new Promise((resolve) => {
        releaseTask = resolve;
    });
    let taskRunning;
    const taskStarted = new Promise((resolve) => {
        taskRunning = resolve;
    });

    const transport = async (url, options = {}) => {
        const reply = await app.inject({
            method: options.method ?? 'GET',
            url: new URL(url).pathname,
            headers: options.headers,
            ...(options.body ? { payload: options.body } : {}),
        });
        return new Response(reply.body, { status: reply.statusCode, headers: reply.headers });
    };

    const node = new ManagedNode({
        config: {
            centerUrl: 'http://127.0.0.1:3081',
            nodeId: registration.nodeId,
            token: registration.token,
            instanceId: registration.instanceId,
            workspaces: [
                {
                    workspaceId: registration.workspaceId,
                    label: '工作副本',
                    vcsType: 'git',
                    target: 'main',
                    supportsAuditAutoFix: true,
                },
            ],
        },
        journal,
        execute: async (command, _signal, emit) => {
            const info1 = '[stage] 开始初审 scan-1（runner=codex）';
            debugStore.append(command.commandId, 'info', info1);
            emit(info1, {
                stage: 'audit_scan',
                stages: [
                    { stage: 'audit_prepare', status: 'completed', detail: '已启动审查' },
                    { stage: 'audit_scan', status: 'running', detail: '正在执行 scan-1（codex）' },
                    { stage: 'audit_verify', status: 'pending' },
                    { stage: 'audit_patch', status: 'pending' },
                    { stage: 'audit_publish', status: 'pending' },
                ],
            });
            // 仅写本地调试日志，不上报中央
            debugStore.append(
                command.commandId,
                'debug',
                '[codex:stderr] OpenAI Codex session start',
            );
            debugStore.append(
                command.commandId,
                'debug',
                '[codex:stderr] reading large source file...',
            );
            taskRunning();
            await taskHold;
            debugStore.append(command.commandId, 'debug', '[codex:stderr] finished scan json');
            const info2 = '[stage] 完成 scan-1（发现 2 条线索）';
            debugStore.append(command.commandId, 'info', info2);
            emit(info2, {
                stage: 'audit_publish',
                stages: [
                    { stage: 'audit_prepare', status: 'completed' },
                    { stage: 'audit_scan', status: 'completed', detail: '发现 2 条线索' },
                    { stage: 'audit_verify', status: 'skipped' },
                    { stage: 'audit_patch', status: 'skipped' },
                    { stage: 'audit_publish', status: 'completed', detail: '已提交审查报告' },
                ],
            });
            return {
                outcome: { status: 'COMMITTED', commitRevision: 'rev-1', message: '审查完成' },
                delivery: { state: 'delivered', commitRevision: 'rev-1' },
            };
        },
        read: async (query) => ({
            queryId: query.queryId,
            vcsSnapshot: query.vcsSnapshot,
            status: 'ready',
            data: {},
        }),
        readDebugLogs: (query) => ({
            queryId: query.queryId,
            status: 'ready',
            data: debugStore.read(query.commandId, query.since),
        }),
        fetch: transport,
    });
    t.after(async () => {
        releaseTask?.();
        await node.stop();
        journal.close();
        await rm(directory, { recursive: true, force: true });
    });

    // 发起普通审查（autoFix=false）
    const created = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${project.projectId}/commands`,
        headers,
        payload: {
            operation: 'audit',
            idempotencyKey: 'audit-tiered-log-1',
            payload: { targetPath: '.', auditMode: 'economy' },
        },
    });
    assert.equal(created.statusCode, 202, created.body);
    const commandId = created.json().command.commandId;

    await node.tick();
    await taskStarted;
    await node.tick(); // 冲刷首段进度事件

    // 1. 验证常态中央日志仅包含 info 关键信息，绝不含 codex 原始流，且普通审查也有细化阶段进度条
    const cmdView = (
        await app.inject({ method: 'GET', url: `/api/v1/commands/${commandId}`, headers })
    ).json().command;
    assert.equal(cmdView.stage, 'audit_scan');
    assert.equal(cmdView.stages?.length, 5);

    const centralLogs = (
        await app.inject({ method: 'GET', url: `/api/v1/tasks/${commandId}/logs`, headers })
    ).json();
    assert.equal(centralLogs.log.length, 1);
    assert.match(centralLogs.log[0], /开始初审 scan-1/);
    assert.equal(
        centralLogs.log.some(
            (line) => line.includes('OpenAI Codex') || line.includes('large source'),
        ),
        false,
    );

    const waitDebugQuery = async (queryId) => {
        for (let i = 0; i < 40; i += 1) {
            const r = await app.inject({
                method: 'GET',
                url: `/api/v1/debug-log-queries/${queryId}`,
                headers,
            });
            assert.equal(r.statusCode, 200, r.body);
            const body = r.json();
            if (body.state !== 'pending') return body;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error(`等待调试日志查询 ${queryId} 完成超时`);
    };

    // 2. 在任务运行期间，显式按需请求调试日志（不被活动任务阻塞！）
    const req1 = await app.inject({
        method: 'GET',
        url: `/api/v1/tasks/${commandId}/debug-logs?since=0`,
        headers,
    });
    assert.equal(req1.statusCode, 202, req1.body);
    const { queryId: q1 } = req1.json();

    await node.tick(); // 节点无视活动任务，直接响应 debugLogQueries

    const body1 = await waitDebugQuery(q1);
    assert.equal(body1.state, 'ready');
    assert.equal(body1.data.available, true);
    assert.equal(body1.data.entries.length, 3);
    assert.equal(body1.data.entries[1].level, 'debug');
    assert.match(body1.data.entries[1].line, /OpenAI Codex session start/);

    // 3. 放行任务完成，验证按偏移增量回源后续 debug 日志
    releaseTask();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await node.tick();
    await node.tick();

    const req2 = await app.inject({
        method: 'GET',
        url: `/api/v1/tasks/${commandId}/debug-logs?since=${String(body1.data.logOffset)}`,
        headers,
    });
    assert.equal(req2.statusCode, 202, req2.body);
    const { queryId: q2 } = req2.json();
    await node.tick();

    const res2 = await waitDebugQuery(q2);
    assert.equal(res2.state, 'ready');
    assert.equal(res2.data.entries.length, 2);
    assert.match(res2.data.entries[0].line, /finished scan json/);
    assert.match(res2.data.entries[1].line, /完成 scan-1/);

    // 再次请求中央常态日志：仍只有 2 行关键 info，绝不含 debug 行
    const finalCentralLogs = (
        await app.inject({ method: 'GET', url: `/api/v1/tasks/${commandId}/logs`, headers })
    ).json();
    assert.equal(finalCentralLogs.log.length, 2);
    assert.equal(
        finalCentralLogs.log.some((line) => line.includes('codex:stderr')),
        false,
    );

    // 4. 节点离线后，未命中短缓存的调试日志请求返回 503 node_offline，但中央常态日志仍可读
    const disconnected = await app.inject({
        method: 'POST',
        url: '/node-api/v1/disconnect',
        headers: registration.headers,
        payload: { instanceId: registration.instanceId },
    });
    assert.equal(disconnected.statusCode, 200, disconnected.body);
    const offlineDebug = await app.inject({
        method: 'GET',
        url: `/api/v1/tasks/${commandId}/debug-logs?since=1`,
        headers,
    });
    assert.equal(offlineDebug.statusCode, 503, offlineDebug.body);
    assert.equal(offlineDebug.json().error.code, 'node_offline');

    const offlineCentralLogs = await app.inject({
        method: 'GET',
        url: `/api/v1/tasks/${commandId}/logs`,
        headers,
    });
    assert.equal(offlineCentralLogs.statusCode, 200);
    assert.equal(offlineCentralLogs.json().log.length, 2);
});
