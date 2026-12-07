/**
 * 五阶段审查统一分发入口（AC-HARNESS-READ / AC-RUNNER-01 / I17 / I18）：
 * 负责基线一致性校验、总预算检查与 history_review / scan / verify / patch 路由。
 */

import type { AuditHistorySnapshot } from '../domain/audit-history.js';
import { compatibleAuditBase } from '../store/stage-artifacts.js';
import type { AuditStage } from './prompts.js';
import { runHistoryReviewStage } from './stage-history-review.js';
import { runPatchStage } from './stage-patch.js';
import type { AuditExecutor } from './stage-runner.js';
import { runScanStage, runVerifyStage } from './stage-scan-verify.js';
import { asObj, buildActionHint, type AuditStageState } from './stage-state.js';

export async function dispatchAuditStage(params: {
    state: AuditStageState;
    stage: AuditStage;
    rawTask: unknown;
    signal: AbortSignal;
    getHistory: () => Promise<AuditHistorySnapshot>;
    explicitRunner?: AuditExecutor;
}): Promise<unknown> {
    const { state, stage, rawTask, signal, getHistory, explicitRunner } = params;
    if (
        !(await compatibleAuditBase(
            state.options.vcs,
            state.options.baseRevision,
            state.options.svnUrl,
        ))
    ) {
        throw new Error('审查基线已漂移，拒绝继续执行阶段任务');
    }

    const task = rawTask === undefined || rawTask === null ? {} : asObj(rawTask, 'task');

    const rawRemainingMs = Date.parse(state.options.deadlineAt) - Date.now();
    if (rawRemainingMs <= 0) {
        const clock = state.buildClock();
        const actionHint = buildActionHint(clock, 'deadline');
        return {
            ok: false,
            stage,
            taskId: `${stage}-${String(state.taskSeq + 1)}`,
            reason: 'timeout',
            stopReason: 'deadline',
            diagnostic:
                '本轮审查总时间预算（3 小时）已耗尽，请立即整理已有成果调用 publishAuditArtifacts 收口发布',
            executorsUsed: [],
            clock,
            ...(actionHint ? { actionHint } : {}),
        };
    }
    const remainingMs = Math.max(10_000, rawRemainingMs);

    if (stage === 'history_review') {
        return runHistoryReviewStage({
            state,
            task,
            remainingMs,
            signal,
            getHistory,
            ...(explicitRunner ? { explicitRunner } : {}),
        });
    }
    if (stage === 'scan') {
        return runScanStage({
            state,
            task,
            remainingMs,
            signal,
            getHistory,
            ...(explicitRunner ? { explicitRunner } : {}),
        });
    }
    if (stage === 'verify') {
        return runVerifyStage({
            state,
            task,
            remainingMs,
            signal,
            ...(explicitRunner ? { explicitRunner } : {}),
        });
    }
    return runPatchStage({
        state,
        task,
        remainingMs,
        signal,
        getHistory,
        ...(explicitRunner ? { explicitRunner } : {}),
    });
}
