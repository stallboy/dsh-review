/**
 * 分阶段审查执行器白名单/熔断判定与子阶段交接强还原调度（AC-RUNNER-01 / I18）。
 */

import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { StageFallbackPolicy } from '../domain/types.js';
import type { AuditStage } from './prompts.js';
import { compatibleAuditBase } from '../store/stage-artifacts.js';
import { cleanupAfterSubStage } from './stage-evidence.js';
import {
    AuditStopUnknown,
    executeAuditCli,
    normalizeExecutorName,
    type AuditExecutor,
    type StageRunOutcome,
} from './stage-runner.js';
import { STAGE_MAX_TIMEOUT_MS, type AuditStageState } from './stage-state.js';

export interface EffectiveRunnerDecision {
    requestedNormalized: AuditExecutor;
    runner: AuditExecutor;
    fallbackPolicy: StageFallbackPolicy;
    whitelistDegradedFrom?: AuditExecutor;
    circuitShortCircuit: { reason: 'unavailable'; diagnostic: string } | null;
}

export function resolveEffectiveRunner(
    state: AuditStageState,
    requestedRunner: AuditExecutor,
): EffectiveRunnerDecision {
    const requestedNormalized = normalizeExecutorName(requestedRunner);
    const fallbackPolicy: StageFallbackPolicy = state.options.stageFallbackPolicy ?? 'on_failure';
    const allowedExternal = new Set(
        state.options.stageExecutors
            .map(normalizeExecutorName)
            .filter((name) => name !== 'dsh-subagent'),
    );
    let runner: AuditExecutor = requestedNormalized;
    let whitelistDegradedFrom: AuditExecutor | undefined;
    let circuitShortCircuit: { reason: 'unavailable'; diagnostic: string } | null = null;

    if (fallbackPolicy === 'direct') {
        if (runner !== 'dsh-subagent') {
            whitelistDegradedFrom = runner;
            runner = 'dsh-subagent';
            state.options.onLog?.(
                `[降级] 当前降级策略为 direct，跳过外部执行器 ${whitelistDegradedFrom} 直接改用本 Harness 独立子代理 dsh-subagent`,
            );
        }
    } else if (runner !== 'dsh-subagent' && !allowedExternal.has(runner)) {
        if (fallbackPolicy === 'never') {
            circuitShortCircuit = {
                reason: 'unavailable',
                diagnostic: `请求的外部执行器 ${runner} 未在 stageExecutors 白名单中，且当前降级策略为 never（禁止降级）`,
            };
        } else {
            whitelistDegradedFrom = runner;
            runner = 'dsh-subagent';
            state.options.onLog?.(
                `[降级] 请求的外部执行器 ${whitelistDegradedFrom} 未在 stageExecutors 白名单中，自动改用本 Harness 独立子代理 dsh-subagent`,
            );
        }
    } else if (runner !== 'dsh-subagent') {
        const prevReason = state.failedRunners.get(runner);
        if (prevReason !== undefined) {
            if (fallbackPolicy === 'never') {
                circuitShortCircuit = {
                    reason: 'unavailable',
                    diagnostic: `外部执行器 ${runner} 本轮已熔断（${prevReason}），且当前降级策略为 never（禁止降级）`,
                };
            } else {
                whitelistDegradedFrom = runner;
                runner = 'dsh-subagent';
                state.options.onLog?.(
                    `[降级] 外部执行器 ${whitelistDegradedFrom} 本轮已熔断（${prevReason}），跳过重试直接改用 dsh-subagent`,
                );
            }
        }
    }

    return {
        requestedNormalized,
        runner,
        fallbackPolicy,
        ...(whitelistDegradedFrom ? { whitelistDegradedFrom } : {}),
        circuitShortCircuit,
    };
}

function recordRunnerOutcome(
    state: AuditStageState,
    outcome: StageRunOutcome,
    usedRunner: AuditExecutor,
    whitelistDegradedFrom: AuditExecutor | undefined,
): void {
    if (outcome.ok && !outcome.degradedFrom && usedRunner !== 'dsh-subagent') {
        state.runnerFailureCounts.delete(usedRunner);
        return;
    }
    if (!outcome.ok && usedRunner !== 'dsh-subagent') {
        if (outcome.reason === 'unavailable' || outcome.reason === 'auth') {
            state.failedRunners.set(usedRunner, outcome.diagnostic || outcome.reason);
        } else if (outcome.reason === 'failed' || outcome.reason === 'invalid_output') {
            const count = (state.runnerFailureCounts.get(usedRunner) ?? 0) + 1;
            state.runnerFailureCounts.set(usedRunner, count);
            if (count >= 2) {
                state.failedRunners.set(usedRunner, outcome.diagnostic || outcome.reason);
            }
        }
        return;
    }
    if (
        outcome.ok &&
        outcome.degradedFrom &&
        outcome.degradedFrom !== 'dsh-subagent' &&
        !whitelistDegradedFrom
    ) {
        const reason = outcome.degradedReason;
        if (reason === 'unavailable' || reason === 'auth') {
            state.failedRunners.set(
                outcome.degradedFrom,
                `外部执行器不可用或鉴权失败（${reason}），已降级至 dsh-subagent`,
            );
        } else if (reason === 'failed' || reason === 'invalid_output') {
            const count = (state.runnerFailureCounts.get(outcome.degradedFrom) ?? 0) + 1;
            state.runnerFailureCounts.set(outcome.degradedFrom, count);
            if (count >= 2) {
                state.failedRunners.set(
                    outcome.degradedFrom,
                    '外部执行器连续失败或输出非法并已降级至 dsh-subagent',
                );
            }
        }
    }
}

export async function runStageWithHandoffCleanup(params: {
    state: AuditStageState;
    stage: AuditStage;
    decision: EffectiveRunnerDecision;
    remainingMs: number;
    taskId: string;
    prompt: string;
    schema: Record<string, unknown>;
    signal: AbortSignal;
    artifactDir?: string;
    timeoutOverrideMs?: number;
}): Promise<StageRunOutcome> {
    const {
        state,
        stage,
        decision,
        remainingMs,
        taskId,
        prompt,
        schema,
        signal,
        artifactDir,
        timeoutOverrideMs,
    } = params;
    const {
        requestedNormalized,
        runner,
        fallbackPolicy,
        whitelistDegradedFrom,
        circuitShortCircuit,
    } = decision;
    const effectiveTimeoutMs = Math.min(
        remainingMs,
        timeoutOverrideMs ?? STAGE_MAX_TIMEOUT_MS[stage],
    );

    if (circuitShortCircuit) {
        state.emitLog(`${taskId} 被熔断/策略拦截：${circuitShortCircuit.diagnostic}`, {
            stage,
            taskId,
            runner: requestedNormalized,
            fallbackPolicy,
        });
        return {
            ok: false,
            reason: circuitShortCircuit.reason,
            diagnostic: circuitShortCircuit.diagnostic,
            executorUsed: requestedNormalized,
        };
    }

    const startedAt = Date.now();
    state.emitLog(
        `开始执行 ${taskId}（mode=${state.auditMode}, runner=${runner}${whitelistDegradedFrom ? `, degradedFrom=${whitelistDegradedFrom}` : ''}, timeout=${String(Math.round(effectiveTimeoutMs / 60_000))}m）`,
        { stage, taskId, auditMode: state.auditMode, runner, timeoutMs: effectiveTimeoutMs },
    );

    const execute = state.options.executor ?? executeAuditCli;
    let stopUnknown = false;
    let cleanupAttempted = false;
    let skipCatchCleanup = false;
    const hostSubagentAvailable = state.options.hasHostSubagent
        ? state.options.hasHostSubagent()
        : Boolean(state.options.hostSubagent);

    await state.options.onStageStateChange?.(true);
    try {
        const outcome = await execute({
            stage,
            runner,
            cwd: state.options.root,
            ...(artifactDir ? { artifactDir } : {}),
            prompt,
            schema,
            timeoutMs: effectiveTimeoutMs,
            signal,
            ...(state.options.dshCommand ? { dshCommand: state.options.dshCommand } : {}),
            fallbackPolicy,
            ...(hostSubagentAvailable && state.options.hostSubagent
                ? { hostSubagent: state.options.hostSubagent }
                : {}),
            ...(state.options.onLog ? { onLog: state.options.onLog } : {}),
            onDebugLog: (line) => state.emitDebugLog(line),
            beforeFallback: async () => {
                if (
                    !(await compatibleAuditBase(
                        state.options.vcs,
                        state.options.baseRevision,
                        state.options.svnUrl,
                    ))
                ) {
                    skipCatchCleanup = true;
                    throw new Error('外部执行器失败后审查基线已漂移，中止降级至 dsh-subagent');
                }
                try {
                    await cleanupAfterSubStage(state);
                    if (stage === 'patch' && artifactDir) {
                        const entries = await readdir(artifactDir).catch(() => []);
                        for (const name of entries) {
                            await rm(path.join(artifactDir, name), {
                                recursive: true,
                                force: true,
                            });
                        }
                    }
                } catch (error) {
                    skipCatchCleanup = true;
                    throw error;
                }
            },
        });
        cleanupAttempted = true;
        await cleanupAfterSubStage(state);
        recordRunnerOutcome(state, outcome, runner, whitelistDegradedFrom);
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        const failDiag =
            !outcome.ok && outcome.diagnostic
                ? `：${outcome.diagnostic.replace(/\s+/g, ' ').slice(0, 220)}`
                : '';
        state.emitLog(
            `完成 ${taskId}（ok=${String(outcome.ok)}, executor=${outcome.executorUsed ?? runner}, ${String(elapsedSec)}s${!outcome.ok ? `, reason=${outcome.reason}${failDiag}` : ''}）`,
            {
                stage,
                taskId,
                ok: outcome.ok,
                executorUsed: outcome.executorUsed ?? runner,
                elapsedSec,
            },
        );
        if (!outcome.ok && outcome.diagnostic && outcome.diagnostic.length > 220) {
            state.emitDebugLog(`[stage:${taskId}:diagnostic] ${outcome.diagnostic}`);
        }
        if (whitelistDegradedFrom && !outcome.degradedFrom) {
            return { ...outcome, degradedFrom: whitelistDegradedFrom };
        }
        return outcome;
    } catch (error) {
        if (error instanceof AuditStopUnknown) {
            stopUnknown = true;
            state.stopUnknownReason = error.message;
            await state.persist();
            throw error;
        }
        if (!cleanupAttempted && !skipCatchCleanup) {
            try {
                await cleanupAfterSubStage(state);
            } catch (cleanupError) {
                const origDetail = error instanceof Error ? error.message : String(error);
                const cleanDetail =
                    cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
                throw new Error(`${cleanDetail}（原阶段错误：${origDetail}）`);
            }
        }
        throw error;
    } finally {
        if (!stopUnknown && !state.stopUnknownReason) {
            await state.options.onStageStateChange?.(false).catch(() => undefined);
        }
    }
}
