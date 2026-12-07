/**
 * 托管节点指令执行器（AC-RECOVERY-01 / AC-CENTRAL-SCHEDULE-06）：
 * - `recovery-clear` 复用 `host/store/recovery-store.ts` 的 `verifyRecoveryClean()` 单一核验真源；
 * - 统一管理自检、恢复清除、同步写指令与异步 Job 进度/阶段流式回报及远端交付。
 */

import type {
    CommandStage,
    CommandStageEntry,
    ManagedCommand,
    ManagedResult,
    Operation,
    ProjectRecord,
} from '@dsh-review/protocol';
import { verifyRecoveryClean } from '../host/store/recovery-store.js';
import type { TaskDebugLogStore } from '../host/runtime/task-debug-log.js';
import type { ManagedJournal } from './managed-journal.js';
import {
    objectRecord,
    unknownResult,
    WorkspaceTargetError,
    type ManagedAuditSessions,
    type ProgressEmitter,
    type WorkspaceRuntime,
} from './types.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

const OPERATION_ROUTES: Record<Exclude<Operation, 'audit-self-test'>, string> = {
    approve: '/approve',
    comments: '/comments',
    'comments-batch': '/comments/batch',
    'comment-status': '/comment-status',
    takeover: '/takeover',
    'finding-decision': '/finding/decision',
    rebase: '/rebase',
    'ai-fix': '/ai-fix',
    audit: '/audit',
    'audit-finalize': '/audit/finalize',
    'audit-release': '/audit/release',
    'candidate-finalize': '/candidate/finalize',
    'recovery-clear': '/recovery/clear',
    sync: '/sync',
};

async function executeRecoveryClear(params: {
    runtime: WorkspaceRuntime;
    command: ManagedCommand;
    project: ProjectRecord;
    journal: ManagedJournal;
}): Promise<ManagedResult> {
    const { runtime, command, project, journal } = params;
    journal.checkpoint(command.commandId, {
        phase: 'invoking',
        workspaceId: project.workspaceId,
    });
    const response = await runtime.api.invoke({
        method: 'POST',
        path: '/recovery/clear',
        body: { ...command.payload },
        actor: { ...command.actor, commandId: command.commandId },
    });
    const data = objectRecord(response.body);
    let outcome: ManagedResult['outcome'];
    if (response.status >= 400) {
        const error = objectRecord(data.error);
        const details = objectRecord(error.details);
        outcome = {
            status: 'ABORTED',
            reason: details.reason ?? error.code ?? 'RECOVERY_STILL_BLOCKED',
            cleared: false,
            message: error.message ?? '无法解除恢复阻塞，请先清理工作区',
            httpStatus: response.status,
        };
    } else if (data.cleared === true) {
        outcome = {
            ...data,
            status: 'SUCCEEDED',
            cleared: true,
            message: '已核验工作区并解除恢复阻塞',
        };
    } else {
        // 本地未记录持久化 recoveryStore 阻塞时，仍复用 verifyRecoveryClean 核验工作区/.ai-review/Git 事务/SVN 影子合并态与租约。
        const verified = await runtime.api.withWriteLock(runtime.root, async () => {
            const current = await runtime.api.runtimeFor(new URL('http://managed/'));
            const blockingLease = runtime.api.auditLifecycle.blockingLeaseFor(runtime.root);
            const stage2Releasable =
                blockingLease &&
                blockingLease.state === 'releasable' &&
                blockingLease.phase &&
                blockingLease.phase !== 'auditing';
            try {
                await verifyRecoveryClean(runtime.root, current.vcs, {
                    blockingLeaseDetail:
                        blockingLease && !stage2Releasable
                            ? '存在未释放的审查租约，请先在任务页对原审查任务执行恢复核验（recover）'
                            : null,
                    shadowGitRoot: runtime.api.currentSettings().shadowGitRoot,
                });
                if (stage2Releasable && blockingLease.commitOutcomeUnknown) {
                    await runtime.api.auditLifecycle.transition(
                        blockingLease.auditId,
                        'releasable',
                        false,
                    );
                }
                return {
                    ok: true as const,
                    message: stage2Releasable
                        ? '已核验工作区与 VCS 状态干净，已清除阶段二未知阻塞；请继续执行「收尾」完成报告对账与释放租约'
                        : '已核验工作区与 VCS 状态干净，恢复阻塞已解除',
                };
            } catch (error) {
                return {
                    ok: false as const,
                    message: error instanceof Error ? error.message : String(error),
                };
            }
        });
        outcome = verified.ok
            ? { status: 'SUCCEEDED', cleared: true, message: verified.message }
            : {
                  status: 'ABORTED',
                  reason: 'RECOVERY_STILL_BLOCKED',
                  cleared: false,
                  message: verified.message,
              };
    }
    const result: ManagedResult = { outcome, delivery: { state: 'not_required' } };
    if (outcome.status === 'SUCCEEDED' && outcome.cleared === true) {
        journal.settleProjectRecoveryCleared(command.projectId, command.commandId);
    }
    journal.checkpoint(command.commandId, { phase: 'finished', result });
    return result;
}

async function pollManagedJob(params: {
    runtime: WorkspaceRuntime;
    command: ManagedCommand;
    project: ProjectRecord;
    jobId: string;
    inSession: boolean;
    session?: { auditId: string; sessionId: string };
    signal: AbortSignal;
    nodeShutdown?: AbortSignal;
    emit: ProgressEmitter;
    journal: ManagedJournal;
}): Promise<ManagedResult['outcome']> {
    const {
        runtime,
        command,
        project,
        jobId,
        inSession,
        session,
        signal,
        nodeShutdown,
        emit,
        journal,
    } = params;
    journal.checkpoint(command.commandId, {
        ...journal.recoveryData(command.commandId),
        phase: 'job',
        workspaceId: project.workspaceId,
        jobId,
        ...session,
    });
    let offset = 0;
    let lastStageKey = '';
    let lastStages: CommandStageEntry[] | undefined;
    const cancel = () => runtime.api.jobManager.abort(jobId);
    if (!inSession) {
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
    }
    let outcome: ManagedResult['outcome'];
    try {
        for (;;) {
            const job = runtime.api.jobManager.get(jobId);
            if (!job) throw new Error('执行 Job 记录丢失，需要核验现场');
            const start = job.logStartOffset ?? 0;
            const newLines = job.log.slice(Math.max(0, offset - start));
            const stageMeta =
                job.stage || job.stages?.length
                    ? {
                          ...(job.stage ? { stage: job.stage as CommandStage } : {}),
                          ...(job.stages?.length
                              ? {
                                    stages: structuredClone(job.stages) as CommandStageEntry[],
                                }
                              : {}),
                      }
                    : undefined;
            if (stageMeta?.stages) lastStages = stageMeta.stages;
            const stageKey = stageMeta ? JSON.stringify(stageMeta) : '';
            const stageChanged = Boolean(stageMeta && stageKey !== lastStageKey);
            if (newLines.length > 0) {
                for (let i = 0; i < newLines.length; i += 1) {
                    const line = newLines[i] ?? '';
                    emit(line, i === newLines.length - 1 && stageChanged ? stageMeta : undefined);
                }
                if (stageChanged) lastStageKey = stageKey;
            } else if (stageChanged) {
                emit('', stageMeta);
                lastStageKey = stageKey;
            }
            offset = start + job.log.length;
            if (
                job.status === 'running' &&
                nodeShutdown?.aborted &&
                session &&
                runtime.api.isAuditStopping(session.auditId)
            ) {
                nodeShutdown.throwIfAborted();
            }
            if (job.status !== 'running') {
                outcome =
                    job.status === 'succeeded' &&
                    typeof objectRecord(job.result).status === 'string'
                        ? (objectRecord(job.result) as ManagedResult['outcome'])
                        : unknownResult(job.error ?? '任务没有可证明的结果').outcome;
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    } finally {
        signal.removeEventListener('abort', cancel);
    }
    if (lastStages && (command.operation === 'approve' || command.operation === 'audit')) {
        journal.checkpoint(command.commandId, {
            ...journal.recoveryData(command.commandId),
            stages: lastStages,
        });
    }
    return outcome;
}

export async function executeManagedCommand(params: {
    registry: WorkspaceRegistry;
    journal: ManagedJournal;
    debugLogStore?: TaskDebugLogStore;
    auditSessions?: ManagedAuditSessions;
    command: ManagedCommand;
    signal: AbortSignal;
    emit: ProgressEmitter;
    project: ProjectRecord;
    reportStopping?: (line: string) => Promise<void>;
    nodeShutdown?: AbortSignal;
}): Promise<ManagedResult> {
    const {
        registry,
        journal,
        debugLogStore,
        auditSessions,
        command,
        signal,
        emit,
        project,
        reportStopping,
        nodeShutdown,
    } = params;
    const runtime = await registry.runtime(project);
    try {
        await registry.checkTarget(runtime);
    } catch (error) {
        if (!(error instanceof WorkspaceTargetError)) throw error;
        return {
            outcome: {
                status: 'ABORTED',
                reason: 'STATE_CONFLICT',
                message: error.message,
                ...(command.operation === 'audit-self-test' ? { step: 'workspace' } : {}),
            },
            delivery: { state: 'not_required' },
        };
    }
    if (
        command.projectId !== project.projectId ||
        command.bindingGeneration !== project.bindingGeneration ||
        command.projectConfigRevision !== project.projectConfigRevision
    ) {
        throw new Error('执行配置已过期');
    }
    if (command.operation === 'audit-self-test') {
        const outcome = await runtime.api.runAuditSelfTest(
            signal,
            (step, message) => {
                journal.checkpoint(command.commandId, { phase: 'test', step });
                debugLogStore?.append(command.commandId, 'info', message);
                emit(message);
            },
            (debugLine) => {
                debugLogStore?.append(command.commandId, 'debug', debugLine);
            },
        );
        const result: ManagedResult = {
            outcome: outcome as unknown as ManagedResult['outcome'],
            delivery: { state: 'not_required' },
        };
        journal.checkpoint(command.commandId, { phase: 'finished', result });
        return result;
    }
    if (command.operation === 'recovery-clear') {
        return executeRecoveryClear({ runtime, command, project, journal });
    }
    if (
        (command.operation === 'comments' || command.operation === 'comments-batch') &&
        command.payload.autoFix === true
    ) {
        return {
            outcome: {
                status: 'ABORTED',
                reason: 'STATE_CONFLICT',
                message: 'comments/comments-batch 不支持 autoFix，请先提交评论，再单独发起 ai-fix',
            },
            delivery: { state: 'not_required' },
        };
    }
    if (command.scheduledAudit && !runtime.registration.supportsScheduledAudit) {
        return {
            outcome: {
                status: 'ABORTED',
                reason: 'RUNNER_UNAVAILABLE',
                message: '此工作副本未配置进程型审查 Runner',
            },
            delivery: { state: 'not_required' },
        };
    }

    journal.checkpoint(command.commandId, {
        phase: 'invoking',
        workspaceId: project.workspaceId,
    });
    const inSession =
        command.operation === 'audit' &&
        !command.scheduledAudit &&
        Boolean(auditSessions?.createAuditSession);
    let session: { auditId: string; sessionId: string } | undefined;
    let stage1Delivery: { commitRevision: string; delivery: ManagedResult['delivery'] } | undefined;
    const response = await runtime.api.invoke({
        method: 'POST',
        path: inSession ? '/audit/session' : OPERATION_ROUTES[command.operation],
        body: {
            ...command.payload,
            ...command.guard,
            ...(command.operation === 'takeover'
                ? {
                      owner:
                          typeof command.payload.owner === 'string' && command.payload.owner.trim()
                              ? command.payload.owner.trim()
                              : command.actor.reviewIdentity,
                  }
                : {}),
        },
        actor: {
            ...command.actor,
            commandId: command.commandId,
            ...(command.operation === 'audit' && runtime.registration.vcsType === 'git'
                ? {
                      onStage1Committed: async (commitRevision: string) => {
                          const delivery = await runtime.api.withWriteLock(runtime.root, () =>
                              runtime.delivery.deliver(commitRevision, nodeShutdown),
                          );
                          stage1Delivery = { commitRevision, delivery };
                      },
                  }
                : {}),
            ...(inSession
                ? {
                      managedAuditSession: {
                          signal,
                          ...(reportStopping ? { reportStopping } : {}),
                          ...(nodeShutdown ? { nodeShutdown } : {}),
                          onCreated: (auditId: string, sessionId: string) => {
                              session = { auditId, sessionId };
                              journal.checkpoint(command.commandId, {
                                  phase: 'session',
                                  workspaceId: project.workspaceId,
                                  ...session,
                              });
                              const sessionCreatedLine = `已在 DSH 项目中创建审查会话：${sessionId}`;
                              debugLogStore?.append(command.commandId, 'info', sessionCreatedLine);
                              emit(sessionCreatedLine);
                          },
                      },
                  }
                : {}),
            ...(command.scheduledAudit
                ? {
                      scheduledAudit: {
                          ...command.scheduledAudit,
                          target: runtime.registration.target,
                          signal,
                      },
                  }
                : {}),
        },
    });
    const data = objectRecord(response.body);
    let outcome: ManagedResult['outcome'];
    if (response.status >= 400) {
        const error = objectRecord(data.error);
        const details = objectRecord(error.details);
        outcome =
            details.status === 'RECOVERY_REQUIRED'
                ? { ...details, status: 'RECOVERY_REQUIRED', message: error.message }
                : {
                      status: response.status < 500 ? 'ABORTED' : 'RECOVERY_REQUIRED',
                      reason: details.reason ?? error.code ?? 'EXECUTION_EXCEPTION',
                      message: error.message,
                      httpStatus: response.status,
                  };
    } else if (typeof data.jobId === 'string') {
        outcome = await pollManagedJob({
            runtime,
            command,
            project,
            jobId: data.jobId,
            inSession,
            ...(session ? { session } : {}),
            signal,
            ...(nodeShutdown ? { nodeShutdown } : {}),
            emit,
            journal,
        });
    } else {
        const commitRevision = data.commitRevision ?? objectRecord(data.commit).commitRevision;
        outcome = {
            ...data,
            status: typeof commitRevision === 'string' ? 'COMMITTED' : 'SUCCEEDED',
            ...(typeof commitRevision === 'string' ? { commitRevision } : {}),
        };
    }

    if (session) outcome = { ...outcome, ...session };
    const unverifiedRecovery = outcome.status === 'RECOVERY_REQUIRED';
    const stageLease =
        inSession && unverifiedRecovery && session && outcome.stageFailure
            ? runtime.api.leaseLookup(session.auditId)
            : undefined;
    let commit = typeof outcome.commitRevision === 'string' ? outcome.commitRevision : null;
    if (!commit && (!stageLease || stageLease.stageSeal || stageLease.commitOutcomeUnknown)) {
        commit = await runtime.delivery.findCommandCommit(command.commandId, nodeShutdown);
    }
    const result: ManagedResult = {
        outcome,
        delivery: unverifiedRecovery
            ? { state: 'unknown', ...(commit ? { commitRevision: commit } : {}) }
            : commit
              ? { state: 'pending', commitRevision: commit }
              : { state: 'not_required' },
    };
    journal.checkpoint(command.commandId, {
        phase: 'business_finished',
        result,
        ...session,
    });

    if (commit && !unverifiedRecovery) {
        const deliveryCommit = commit;
        const reuseStage1Delivery =
            stage1Delivery &&
            stage1Delivery.commitRevision === deliveryCommit &&
            ['delivered', 'conflict', 'unknown'].includes(stage1Delivery.delivery.state)
                ? stage1Delivery.delivery
                : undefined;
        const recovery = journal.recoveryData(command.commandId);
        const savedStages = Array.isArray(recovery?.stages)
            ? (structuredClone(recovery.stages) as CommandStageEntry[])
            : undefined;
        if (savedStages) {
            const deliverStart = new Date().toISOString();
            const withRunning: CommandStageEntry[] = [
                ...savedStages.filter((s) => s.stage !== 'deliver'),
                { stage: 'deliver', status: 'running', startedAt: deliverStart },
            ];
            const deliverStartMsg = reuseStage1Delivery
                ? '复用阶段一远端交付结果…'
                : '正在交付远端…';
            debugLogStore?.append(command.commandId, 'info', deliverStartMsg);
            emit(deliverStartMsg, {
                stage: 'deliver',
                stages: withRunning,
            });
            result.delivery =
                reuseStage1Delivery ??
                (await runtime.api.withWriteLock(runtime.root, () =>
                    runtime.delivery.deliver(deliveryCommit, nodeShutdown),
                ));
            const deliveredOk =
                result.delivery.state === 'delivered' || result.delivery.state === 'not_required';
            const withDone: CommandStageEntry[] = [
                ...savedStages.filter((s) => s.stage !== 'deliver'),
                {
                    stage: 'deliver',
                    status: deliveredOk ? 'completed' : 'failed',
                    startedAt: deliverStart,
                    finishedAt: new Date().toISOString(),
                    ...(result.delivery.reason ? { detail: result.delivery.reason } : {}),
                },
            ];
            const deliverDoneMsg = deliveredOk
                ? '远端交付完成'
                : `远端交付未完成：${result.delivery.reason ?? result.delivery.state}`;
            debugLogStore?.append(command.commandId, 'info', deliverDoneMsg);
            emit(deliverDoneMsg, { stage: 'deliver', stages: withDone });
        } else {
            result.delivery =
                reuseStage1Delivery ??
                (await runtime.api.withWriteLock(runtime.root, () =>
                    runtime.delivery.deliver(deliveryCommit, nodeShutdown),
                ));
        }
    }

    if (
        command.operation === 'audit-finalize' &&
        (result.outcome.status === 'COMMITTED' ||
            (result.outcome.status === 'VALIDATION_FAILED' &&
                Boolean(result.outcome.commitRevision))) &&
        (result.delivery.state === 'delivered' || result.delivery.state === 'not_required')
    ) {
        journal.settleProjectAuditFinalized(project.projectId, command.commandId);
    }
    journal.checkpoint(command.commandId, {
        phase: 'finished',
        result,
        ...session,
    });
    return result;
}
