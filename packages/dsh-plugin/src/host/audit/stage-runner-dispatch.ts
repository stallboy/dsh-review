/**
 * 分阶段审查自动执行器路由、双外部 A → B 回退、熔断判定与子阶段交接强还原调度（AC-RUNNER-01 / I17 / I18）：
 * - 业务调用由 Host 自动选型与跨模型路由，不要求总调度传 `runner`；
 * - 支持外部 A → 外部 B → `dsh-subagent` 完整回退链（`never` 策略允许外部 A → 外部 B 但禁止降级至 `dsh-subagent`）；
 * - 仅对 `allowExplicitRunner: true` 的 `ephemeral` 节点自检会话开放显式目标执行器探测。
 */

import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { StageFallbackPolicy } from '../domain/types.js';
import { compatibleAuditBase } from '../store/stage-artifacts.js';
import type { AuditStage } from './prompts.js';
import { cleanupAfterSubStage } from './stage-evidence.js';
import {
    AuditStopUnknown,
    executeAuditCli,
    normalizeExecutorName,
    type AuditExecutor,
    type StageRunOutcome,
} from './stage-runner.js';
import { STAGE_MAX_TIMEOUT_MS, type AuditStageState } from './stage-state.js';

export interface AutoRoutePlan {
    candidates: AuditExecutor[];
    fallbackPolicy: StageFallbackPolicy;
    explicitRequested?: AuditExecutor;
    circuitShortCircuit: { reason: 'unavailable'; diagnostic: string } | null;
}

export function planAutoRunnerCandidates(
    state: AuditStageState,
    options?: {
        avoidExecutors?: ReadonlySet<AuditExecutor>;
        explicitRunner?: AuditExecutor;
    },
): AutoRoutePlan {
    const fallbackPolicy: StageFallbackPolicy = state.options.stageFallbackPolicy ?? 'on_failure';
    const configuredExternal: AuditExecutor[] = [];
    const seen = new Set<string>();
    for (const raw of state.options.stageExecutors) {
        const norm = normalizeExecutorName(raw);
        if (norm === 'dsh-subagent' || seen.has(norm)) continue;
        seen.add(norm);
        configuredExternal.push(norm);
    }

    if (options?.explicitRunner !== undefined) {
        if (!state.options.allowExplicitRunner) {
            throw new Error('业务审查阶段由 Host 自动路由执行器，不允许显式传入 runner 参数');
        }
        const explicit = normalizeExecutorName(options.explicitRunner);
        if (fallbackPolicy === 'direct') {
            return {
                candidates: ['dsh-subagent'],
                fallbackPolicy,
                explicitRequested: explicit,
                circuitShortCircuit: null,
            };
        }
        if (explicit === 'dsh-subagent') {
            if (fallbackPolicy === 'never') {
                return {
                    candidates: [],
                    fallbackPolicy,
                    explicitRequested: explicit,
                    circuitShortCircuit: {
                        reason: 'unavailable',
                        diagnostic: '当前策略 stageFallbackPolicy=never 禁止使用 dsh-subagent',
                    },
                };
            }
            return {
                candidates: ['dsh-subagent'],
                fallbackPolicy,
                explicitRequested: explicit,
                circuitShortCircuit: null,
            };
        }
        if (!seen.has(explicit)) {
            if (fallbackPolicy === 'never') {
                return {
                    candidates: [],
                    fallbackPolicy,
                    explicitRequested: explicit,
                    circuitShortCircuit: {
                        reason: 'unavailable',
                        diagnostic: `请求的外部执行器 ${explicit} 未在 stageExecutors 白名单中，且当前策略禁止降级`,
                    },
                };
            }
            return {
                candidates: ['dsh-subagent'],
                fallbackPolicy,
                explicitRequested: explicit,
                circuitShortCircuit: null,
            };
        }
        const prevReason = state.failedRunners.get(explicit);
        if (prevReason !== undefined) {
            if (fallbackPolicy === 'never') {
                return {
                    candidates: [],
                    fallbackPolicy,
                    explicitRequested: explicit,
                    circuitShortCircuit: {
                        reason: 'unavailable',
                        diagnostic: `外部执行器 ${explicit} 本轮已熔断（${prevReason}），且当前策略禁止降级`,
                    },
                };
            }
            return {
                candidates: ['dsh-subagent'],
                fallbackPolicy,
                explicitRequested: explicit,
                circuitShortCircuit: null,
            };
        }
        return {
            candidates: fallbackPolicy === 'on_failure' ? [explicit, 'dsh-subagent'] : [explicit],
            fallbackPolicy,
            explicitRequested: explicit,
            circuitShortCircuit: null,
        };
    }

    if (fallbackPolicy === 'direct') {
        return {
            candidates: ['dsh-subagent'],
            fallbackPolicy,
            circuitShortCircuit: null,
        };
    }

    const healthyExternals = configuredExternal.filter((exec) => !state.failedRunners.has(exec));
    const avoid = options?.avoidExecutors;
    const preferred = avoid
        ? healthyExternals.filter((exec) => !avoid.has(exec))
        : healthyExternals;
    const fallbackSame = avoid ? healthyExternals.filter((exec) => avoid.has(exec)) : [];
    const orderedExternals = [...preferred, ...fallbackSame];

    if (fallbackPolicy === 'never') {
        if (orderedExternals.length === 0) {
            const reasons = [...state.failedRunners.entries()]
                .map(([k, v]) => `${k}: ${v}`)
                .join('；');
            return {
                candidates: [],
                fallbackPolicy,
                circuitShortCircuit: {
                    reason: 'unavailable',
                    diagnostic: reasons
                        ? `全部外部执行器均已熔断或不可用（${reasons}），且当前降级策略为 never（禁止降级至 dsh-subagent）`
                        : '未配置可用外部执行器，且当前降级策略为 never（禁止降级至 dsh-subagent）',
                },
            };
        }
        return {
            candidates: orderedExternals,
            fallbackPolicy,
            circuitShortCircuit: null,
        };
    }

    return {
        candidates: [...orderedExternals, 'dsh-subagent'],
        fallbackPolicy,
        circuitShortCircuit: null,
    };
}

function recordRunnerOutcome(
    state: AuditStageState,
    outcome: StageRunOutcome,
    attemptedRunner: AuditExecutor,
): void {
    if (outcome.ok && !outcome.degradedFrom && attemptedRunner !== 'dsh-subagent') {
        state.runnerFailureCounts.delete(attemptedRunner);
        return;
    }
    if (!outcome.ok && attemptedRunner !== 'dsh-subagent') {
        if (outcome.reason === 'unavailable' || outcome.reason === 'auth') {
            state.failedRunners.set(attemptedRunner, outcome.diagnostic || outcome.reason);
        } else if (outcome.reason === 'failed' || outcome.reason === 'invalid_output') {
            const count = (state.runnerFailureCounts.get(attemptedRunner) ?? 0) + 1;
            state.runnerFailureCounts.set(attemptedRunner, count);
            if (count >= 2) {
                state.failedRunners.set(attemptedRunner, outcome.diagnostic || outcome.reason);
            }
        }
        return;
    }
    if (outcome.ok && outcome.degradedFrom && outcome.degradedFrom !== 'dsh-subagent') {
        const reason = outcome.degradedReason;
        if (reason === 'unavailable' || reason === 'auth') {
            state.failedRunners.set(
                outcome.degradedFrom,
                `外部执行器不可用或鉴权失败（${reason}），已降级`,
            );
        } else if (reason === 'failed' || reason === 'invalid_output') {
            const count = (state.runnerFailureCounts.get(outcome.degradedFrom) ?? 0) + 1;
            state.runnerFailureCounts.set(outcome.degradedFrom, count);
            if (count >= 2) {
                state.failedRunners.set(
                    outcome.degradedFrom,
                    '外部执行器连续失败或输出非法并已降级',
                );
            }
        }
    }
}

async function prepareForNextCandidate(
    state: AuditStageState,
    stage: AuditStage,
    artifactDir?: string,
): Promise<void> {
    if (
        !(await compatibleAuditBase(
            state.options.vcs,
            state.options.baseRevision,
            state.options.svnUrl,
        ))
    ) {
        throw new Error('外部执行器失败后审查基线已漂移，中止回退至下一执行器');
    }
    await cleanupAfterSubStage(state);
    if (stage === 'patch' && artifactDir) {
        const entries = await readdir(artifactDir).catch(() => []);
        for (const name of entries) {
            await rm(path.join(artifactDir, name), { recursive: true, force: true });
        }
    }
}

export async function runStageWithAutoRouting(params: {
    state: AuditStageState;
    stage: AuditStage;
    route: AutoRoutePlan;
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
        route,
        remainingMs,
        taskId,
        prompt,
        schema,
        signal,
        artifactDir,
        timeoutOverrideMs,
    } = params;

    if (route.circuitShortCircuit || route.candidates.length === 0) {
        const diag = route.circuitShortCircuit?.diagnostic ?? '无可用阶段执行器';
        state.emitLog(`${taskId} 被熔断/策略拦截：${diag}`, {
            stage,
            taskId,
            fallbackPolicy: route.fallbackPolicy,
        });
        return {
            ok: false,
            reason: 'unavailable',
            diagnostic: diag,
            ...(route.explicitRequested ? { executorUsed: route.explicitRequested } : {}),
        };
    }

    const execute = state.options.executor ?? executeAuditCli;
    const isProductionCli = execute === executeAuditCli;
    const hostSubagentAvailable = state.options.hasHostSubagent
        ? state.options.hasHostSubagent()
        : Boolean(state.options.hostSubagent);

    let stopUnknown = false;
    let firstDegradedFrom: AuditExecutor | undefined =
        route.explicitRequested && route.candidates[0] !== route.explicitRequested
            ? route.explicitRequested
            : undefined;
    let firstDegradedReason: StageRunOutcome['degradedReason'];
    let lastOutcome: StageRunOutcome | null = null;
    const failureNotes: string[] = [];

    await state.options.onStageStateChange?.(true);
    try {
        for (let idx = 0; idx < route.candidates.length; idx += 1) {
            const candidate = route.candidates[idx];
            if (!candidate) continue;
            const hasMore = idx + 1 < route.candidates.length;
            const startedAt = Date.now();
            const liveRemainingMs = Math.max(
                10_000,
                Math.min(remainingMs, Date.parse(state.options.deadlineAt) - startedAt),
            );
            const attemptTimeoutMs = Math.min(
                liveRemainingMs,
                timeoutOverrideMs ?? STAGE_MAX_TIMEOUT_MS[stage],
            );
            state.emitLog(
                `开始执行 ${taskId}（mode=${state.auditMode}, runner=${candidate}${firstDegradedFrom ? `, degradedFrom=${firstDegradedFrom}` : ''}, timeout=${String(Math.round(attemptTimeoutMs / 60_000))}m）`,
                {
                    stage,
                    taskId,
                    auditMode: state.auditMode,
                    runner: candidate,
                    timeoutMs: attemptTimeoutMs,
                },
            );

            let cleanupAttempted = false;
            let skipCatchCleanup = false;
            let outcome: StageRunOutcome;
            try {
                await state.options.onBeforeStage?.(stage, candidate);
                // 生产 executeAuditCli 在存在后续候选（如外部 A -> 外部 B）时传入 never，由本路由器按完整候选链精确推进。
                const perCallPolicy: StageFallbackPolicy =
                    isProductionCli && candidate !== 'dsh-subagent' && hasMore
                        ? 'never'
                        : candidate === 'dsh-subagent'
                          ? 'direct'
                          : route.fallbackPolicy;
                outcome = await execute({
                    stage,
                    runner: candidate,
                    cwd: state.options.root,
                    ...(artifactDir ? { artifactDir } : {}),
                    prompt,
                    schema,
                    timeoutMs: attemptTimeoutMs,
                    signal,
                    ...(state.options.dshCommand ? { dshCommand: state.options.dshCommand } : {}),
                    fallbackPolicy: perCallPolicy,
                    ...(hostSubagentAvailable && state.options.hostSubagent
                        ? { hostSubagent: state.options.hostSubagent }
                        : {}),
                    ...(state.options.onLog ? { onLog: state.options.onLog } : {}),
                    onDebugLog: (line) => state.emitDebugLog(line),
                    beforeFallback: async () => {
                        try {
                            await prepareForNextCandidate(state, stage, artifactDir);
                        } catch (error) {
                            skipCatchCleanup = true;
                            throw error;
                        }
                    },
                });
                // I18：无论成功或失败，在清理工作区前均先核验审查基线未漂移，绝不误还原漂移现场。
                if (
                    !(await compatibleAuditBase(
                        state.options.vcs,
                        state.options.baseRevision,
                        state.options.svnUrl,
                    ))
                ) {
                    skipCatchCleanup = true;
                    throw new Error('子阶段执行后审查基线已漂移，中止自动清理与后续流转');
                }
                const willFallback =
                    !outcome.ok &&
                    hasMore &&
                    outcome.reason !== 'aborted' &&
                    outcome.reason !== 'timeout';
                // 若即将进入同轮回退分支，交由 prepareForNextCandidate 单次完成清理与 artifactDir 重置，避免重复触发 git 清理。
                if (!willFallback) {
                    cleanupAttempted = true;
                    await cleanupAfterSubStage(state);
                }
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
                            cleanupError instanceof Error
                                ? cleanupError.message
                                : String(cleanupError);
                        throw new Error(`${cleanDetail}（原阶段错误：${origDetail}）`);
                    }
                }
                throw error;
            }

            recordRunnerOutcome(state, outcome, candidate);
            const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
            const used = outcome.executorUsed ?? candidate;
            const failDiag =
                !outcome.ok && outcome.diagnostic
                    ? `：${outcome.diagnostic.replace(/\s+/g, ' ').slice(0, 220)}`
                    : '';
            state.emitLog(
                `完成 ${taskId}（ok=${String(outcome.ok)}, executor=${used}, ${String(elapsedSec)}s${!outcome.ok ? `, reason=${outcome.reason}${failDiag}` : ''}）`,
                { stage, taskId, ok: outcome.ok, executorUsed: used, elapsedSec },
            );
            if (!outcome.ok && outcome.diagnostic && outcome.diagnostic.length > 220) {
                state.emitDebugLog(`[stage:${taskId}:diagnostic] ${outcome.diagnostic}`);
            }

            if (outcome.ok) {
                const finalDegradedFrom = outcome.degradedFrom ?? firstDegradedFrom;
                const finalDegradedReason = outcome.degradedReason ?? firstDegradedReason;
                return {
                    ...outcome,
                    executorUsed: used,
                    ...(finalDegradedFrom && finalDegradedFrom !== used
                        ? { degradedFrom: finalDegradedFrom }
                        : {}),
                    ...(finalDegradedReason ? { degradedReason: finalDegradedReason } : {}),
                };
            }

            lastOutcome = outcome;
            if (outcome.reason === 'aborted' || outcome.reason === 'timeout') {
                return outcome;
            }

            if (!firstDegradedFrom && candidate !== 'dsh-subagent') {
                firstDegradedFrom = candidate;
                firstDegradedReason = outcome.reason;
            }
            failureNotes.push(`${candidate}: ${outcome.diagnostic ?? outcome.reason ?? 'failed'}`);

            if (!hasMore) {
                break;
            }

            const nextCandidate = route.candidates[idx + 1];
            const shortDiag = (outcome.diagnostic ?? outcome.reason ?? 'unknown')
                .replace(/\s+/g, ' ')
                .slice(0, 200);
            state.emitLog(
                `[回退] 执行器 ${candidate} 失败（${shortDiag}），自动切换至 ${String(nextCandidate)}`,
                { stage, taskId, from: candidate, to: nextCandidate },
            );
            await prepareForNextCandidate(state, stage, artifactDir);
        }

        return {
            ok: false,
            reason: lastOutcome?.reason ?? 'unavailable',
            diagnostic:
                failureNotes.length > 1
                    ? `全部候选执行器均失败（${failureNotes.join('；')}）`
                    : (lastOutcome?.diagnostic ?? '阶段执行器不可用'),
            ...(lastOutcome?.executorUsed ? { executorUsed: lastOutcome.executorUsed } : {}),
            ...(firstDegradedFrom ? { degradedFrom: firstDegradedFrom } : {}),
            ...(firstDegradedReason ? { degradedReason: firstDegradedReason } : {}),
        };
    } finally {
        if (!stopUnknown && !state.stopUnknownReason) {
            await state.options.onStageStateChange?.(false).catch(() => undefined);
        }
    }
}
