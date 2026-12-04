/**
 * 分阶段审查统一阶段分发入口（AC-RUNNER-01 / I18）：
 * 负责基线一致性校验、总预算检查与 scan / verify / patch 路由。
 */

import type { AuditHistorySnapshot } from '../domain/audit-history.js';
import type { AuditStage } from './prompts.js';
import { compatibleAuditBase } from '../store/stage-artifacts.js';
import { runPatchStage } from './stage-patch.js';
import type { AuditExecutor } from './stage-runner.js';
import { resolveEffectiveRunner } from './stage-runner-dispatch.js';
import { runScanStage, runVerifyStage } from './stage-scan-verify.js';
import { asObj, type AuditStageState } from './stage-state.js';

export async function dispatchAuditStage(params: {
    state: AuditStageState;
    stage: AuditStage;
    requestedRunner: AuditExecutor;
    rawTask: unknown;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
}): Promise<unknown> {
    const { state, stage, requestedRunner, rawTask, signal, getHistory } = params;
    if (
        !(await compatibleAuditBase(
            state.options.vcs,
            state.options.baseRevision,
            state.options.svnUrl,
        ))
    ) {
        throw new Error('审查基线已漂移，拒绝继续执行阶段任务');
    }

    const task = asObj(rawTask, 'task');
    const decision = resolveEffectiveRunner(state, requestedRunner);

    const rawRemainingMs = Date.parse(state.options.deadlineAt) - Date.now();
    if (rawRemainingMs <= 0) {
        return {
            ok: false,
            stage,
            taskId: `${stage}-${String(state.taskSeq + 1)}`,
            reason: 'timeout',
            diagnostic:
                '本轮审查总时间预算（3 小时）已耗尽，请立即整理已有成果调用 publishAuditArtifacts 收口发布',
            circuitOpenRunners: [...state.failedRunners.keys()],
            clock: state.buildClock(),
        };
    }
    const remainingMs = Math.max(10_000, rawRemainingMs);

    if (stage === 'scan') {
        return runScanStage({ state, task, decision, remainingMs, signal, getHistory });
    }
    if (stage === 'verify') {
        return runVerifyStage({ state, task, decision, remainingMs, signal, getHistory });
    }
    return runPatchStage({ state, task, decision, remainingMs, signal, getHistory });
}
