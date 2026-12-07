/**
 * DSH 桌面宿主内建独立子会话执行器：
 * - 复用 host-services.ts 的统一工作区路径解析；
 * - 严格基于 turn/end 判定本轮 prompt 终态（移除测试桩兜底分支，防止多轮工具调用中途被误判完成）。
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
    isExternalAuthFailure,
    type StageRunOutcome,
    type StageRunRequest,
} from '../audit/stage-runner.js';
import { debugLog } from '../runtime/debug-log.js';
import { describeSessionError, resolveMatchingWorkspace } from './host-services.js';
import { parseJsonPayload } from '../runtime/stream.js';
import type {
    AuditSessionHost,
    DshSessionController,
    HostSubagentFailureInfo,
    HostSubagentSessionEvent,
    HostSubagentTurnInspection,
} from './types.js';

function extractFailureFromAttempts(
    events: readonly HostSubagentSessionEvent[],
): HostSubagentFailureInfo | undefined {
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (ev?.type !== 'assistant/attempt' || !Array.isArray(ev.data?.stream)) continue;
        for (let j = ev.data.stream.length - 1; j >= 0; j -= 1) {
            const failure = ev.data.stream[j]?.chunk?.reason?.failure;
            if (failure && (failure.message || failure.code)) return failure;
        }
    }
    return undefined;
}

/** 核对宿主内建子会话中本轮 prompt 对应的 turn/end 终态，避免失败退出（无 assistant/message）时无限空转。 */
export function inspectHostSubagentTurn(
    events: readonly HostSubagentSessionEvent[],
    requestId: string,
): HostSubagentTurnInspection {
    const admittedIndex = events.findIndex(
        (ev) => ev?.type === 'user/message' && ev.data?.source?.rpcId === requestId,
    );
    const relevant = admittedIndex >= 0 ? events.slice(admittedIndex + 1) : events;
    let lastTurnEnd: HostSubagentSessionEvent | undefined;
    for (const ev of relevant) {
        if (ev?.type === 'turn/start') lastTurnEnd = undefined;
        else if (ev?.type === 'turn/end') lastTurnEnd = ev;
    }
    if (!lastTurnEnd) {
        return { status: 'pending' };
    }
    const kind = lastTurnEnd.data?.reason?.kind;
    if (kind === 'completed') return { status: 'completed' };
    if (kind === 'aborted' || kind === 'cancelled' || kind === 'interrupted') {
        return {
            status: 'failed',
            reason: 'aborted',
            diagnostic: 'DSH 宿主内建子会话执行已取消',
        };
    }
    const failure = lastTurnEnd.data?.reason?.failure ?? extractFailureFromAttempts(relevant);
    const code = typeof failure?.code === 'string' ? failure.code.trim() : '';
    const message = typeof failure?.message === 'string' ? failure.message.trim() : '';
    const detail = [code, message].filter(Boolean).join(': ');
    const diagnostic = detail
        ? `DSH 宿主内建子会话执行失败：${detail}`
        : `DSH 宿主内建子会话以非完成状态结束（${kind ?? 'unknown'}）`;
    const isAuth =
        code.toUpperCase() === 'AUTH' ||
        code.toUpperCase() === 'UNAUTHORIZED' ||
        isExternalAuthFailure(detail, '');
    return {
        status: 'failed',
        reason: isAuth ? 'auth' : 'failed',
        diagnostic,
    };
}

export interface RunDshHostSubagentOptions {
    /** 非阻塞返回后让出事件循环的节流间隔（毫秒），默认 250ms。 */
    pollDelayMs?: number;
    /** 最小超时保护（毫秒），默认 10_000ms。 */
    minTimeoutMs?: number;
}

export function hasHostSubagentCapability(host: AuditSessionHost): boolean {
    const controller = host.get('sessionController') as Record<string, unknown> | undefined;
    const agents = host.get('agents') as Record<string, unknown> | undefined;
    const ok =
        typeof controller?.['create'] === 'function' &&
        typeof controller?.['prompt'] === 'function' &&
        typeof controller?.['wait'] === 'function' &&
        typeof agents?.['get'] === 'function';
    if (!ok) {
        debugLog('host-subagent', '运行时探测桌面宿主子会话能力未就绪', {
            hasController: Boolean(controller),
            hasCreate: typeof controller?.['create'] === 'function',
            hasPrompt: typeof controller?.['prompt'] === 'function',
            hasWait: typeof controller?.['wait'] === 'function',
            hasAgents: Boolean(agents),
            hasAgentsGet: typeof agents?.['get'] === 'function',
        });
    }
    return ok;
}

export async function runDshHostSubagent(
    host: AuditSessionHost,
    request: StageRunRequest,
    options: RunDshHostSubagentOptions = {},
): Promise<StageRunOutcome> {
    const controller = host.get('sessionController') as DshSessionController | undefined;
    const agents = host.get('agents') as
        | {
              get?(id: string):
                  | {
                        session?: {
                            snapshotEvents?(from: number): ReadonlyArray<HostSubagentSessionEvent>;
                        };
                    }
                  | undefined;
          }
        | undefined;
    if (
        typeof controller?.create !== 'function' ||
        typeof controller.prompt !== 'function' ||
        typeof controller.wait !== 'function' ||
        typeof agents?.get !== 'function'
    ) {
        return {
            ok: false,
            reason: 'unavailable',
            diagnostic: '当前 DSH 宿主未提供完整内建子会话控制能力（sessionController/agents）',
        };
    }

    const promptWithSchema = [
        request.prompt,
        '',
        '## 输出 JSON Schema（必须严格满足并仅输出合法 JSON 对象）',
        '```json',
        JSON.stringify(request.schema, null, 2),
        '```',
    ].join('\n');

    const minTimeoutMs = Math.max(10, options.minTimeoutMs ?? 10_000);
    const effectiveTimeoutMs = Math.max(minTimeoutMs, request.timeoutMs);
    const pollDelayMs = Math.max(10, options.pollDelayMs ?? 250);
    const deadline = Date.now() + effectiveTimeoutMs;
    const timeoutController = new AbortController();
    const timer = setTimeout(
        () => timeoutController.abort(new Error('host_subagent_timeout')),
        effectiveTimeoutMs,
    );
    timer.unref?.();
    const combinedSignal = AbortSignal.any([request.signal, timeoutController.signal]);

    let sessionId = '';
    try {
        const matchedWorkspace = await resolveMatchingWorkspace(host, request.cwd, {
            strictExact: true,
            requireSingle: false,
        }).catch(() => undefined);
        const created = matchedWorkspace
            ? await controller.create({ workspaceId: matchedWorkspace.id })
            : await controller.create({ cwd: request.cwd });
        sessionId = typeof created?.sessionId === 'string' ? created.sessionId : '';
        if (!sessionId) {
            return {
                ok: false,
                reason: 'failed',
                diagnostic: 'DSH 宿主创建子会话未返回 sessionId',
            };
        }
        debugLog('host-subagent', '已创建宿主内建子会话', {
            stage: request.stage,
            sessionId,
            workspaceId: matchedWorkspace?.id ?? null,
            cwd: request.cwd,
        });
        request.onDebugLog?.(
            `[dsh-subagent] 已创建桌面宿主内建子会话 ${sessionId}（stage=${request.stage}）`,
        );
        await controller
            .rename?.({ sessionId, title: `审查子阶段（${request.stage}）` })
            .catch(() => undefined);
        const promptRequestId = `dsh-stage-${randomUUID()}`;
        const prompted = await controller.prompt(
            {
                requestId: promptRequestId,
                sessionId,
                mode: 'queue',
                content: [{ type: 'text', text: promptWithSchema }],
            },
            combinedSignal,
        );
        if (prompted?.accepted !== true) {
            return { ok: false, reason: 'failed', diagnostic: 'DSH 宿主子会话拒绝受理提示词' };
        }
        while (!combinedSignal.aborted) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                timeoutController.abort(new Error('host_subagent_timeout'));
                break;
            }
            const waitStartedAt = Date.now();
            const waited = await controller.wait(
                { sessionId, timeoutMs: Math.min(30_000, Math.max(1, remaining)), maxMessages: 1 },
                combinedSignal,
            );
            const state = waited.state;
            if (!state.active) break;
            if (waited.reason === 'input-required') {
                debugLog('host-subagent', '宿主子会话暂停等待交互审批', {
                    stage: request.stage,
                    sessionId,
                });
                return {
                    ok: false,
                    reason: 'failed',
                    diagnostic:
                        'DSH 宿主内建子会话因需要交互审批而暂停，无法在非交互阶段自动继续（请检查桌面权限预设或在节点配置中设置 dshCommand）',
                };
            }
            const queueEmpty = !Array.isArray(state.queue) || state.queue.length === 0;
            const pendingEmpty =
                !Array.isArray(state.pendingInput) || state.pendingInput.length === 0;
            if (waited.reason === 'idle' && !state.running && queueEmpty && pendingEmpty) {
                const evs = agents.get(sessionId)?.session?.snapshotEvents?.(0) ?? [];
                const turn = inspectHostSubagentTurn(evs, promptRequestId);
                if (turn.status === 'completed') break;
                if (turn.status === 'failed') {
                    debugLog('host-subagent', '宿主子会话异常结束', {
                        stage: request.stage,
                        sessionId,
                        reason: turn.reason,
                        diagnostic: turn.diagnostic,
                    });
                    return {
                        ok: false,
                        reason: turn.reason,
                        diagnostic: turn.diagnostic,
                    };
                }
            }
            if (Date.now() >= deadline) {
                timeoutController.abort(new Error('host_subagent_timeout'));
                break;
            }
            if (waited.reason !== 'timeout' || Date.now() - waitStartedAt < pollDelayMs) {
                await delay(pollDelayMs, undefined, { signal: combinedSignal });
            }
        }
        if (request.signal.aborted) {
            return { ok: false, reason: 'aborted', diagnostic: '宿主子会话阶段已取消' };
        }
        if (timeoutController.signal.aborted) {
            return { ok: false, reason: 'timeout', diagnostic: '宿主子会话阶段超时' };
        }
        const events = agents.get(sessionId)?.session?.snapshotEvents?.(0) ?? [];
        for (let i = events.length - 1; i >= 0; i -= 1) {
            const ev = events[i];
            if (ev?.type !== 'assistant/message') continue;
            const parts = ev.data?.message?.content ?? [];
            const text = parts
                .filter(
                    (p): p is { type: string; text: string } =>
                        p?.type === 'text' && typeof p.text === 'string',
                )
                .map((p) => p.text)
                .join('\n')
                .trim();
            if (!text) continue;
            const parsed = parseJsonPayload(text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                request.onDebugLog?.(
                    `[dsh-subagent] 桌面宿主内建子会话 ${sessionId} 已返回合法结构化输出`,
                );
                return { ok: true, output: parsed, executorUsed: 'dsh-subagent' };
            }
        }
        const finalTurn = inspectHostSubagentTurn(events, promptRequestId);
        if (finalTurn.status === 'failed') {
            debugLog('host-subagent', '宿主子会话结束且无合法输出', {
                stage: request.stage,
                sessionId,
                reason: finalTurn.reason,
                diagnostic: finalTurn.diagnostic,
            });
            return {
                ok: false,
                reason: finalTurn.reason,
                diagnostic: finalTurn.diagnostic,
            };
        }
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: 'DSH 宿主子会话未输出合法结构化 JSON 对象',
        };
    } catch (error) {
        if (request.signal.aborted) {
            return { ok: false, reason: 'aborted', diagnostic: '宿主子会话阶段已取消' };
        }
        if (timeoutController.signal.aborted) {
            return { ok: false, reason: 'timeout', diagnostic: '宿主子会话阶段超时' };
        }
        return {
            ok: false,
            reason: 'failed',
            diagnostic: `DSH 宿主子会话执行失败：${describeSessionError(error)}`,
        };
    } finally {
        clearTimeout(timer);
        if (sessionId && typeof controller.cancel === 'function') {
            try {
                await controller.cancel({ sessionId });
            } catch {
                /* ignore */
            }
        }
    }
}
