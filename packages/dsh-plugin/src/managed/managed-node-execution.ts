/**
 * 托管节点错误类型、URL 校验与单指令执行封装（从 `managed-node.ts` 拆离）：
 * 统一承载 HTTP/注册错误、日志批量冲刷、停机检查点等待与异常转恢复态兜底。
 */

import type { ManagedCommand, ManagedResult, ProjectRecord } from '@dsh-review/protocol';
import type { ManagedJournal } from './managed-journal.js';
import type { ProgressEmitter } from './types.js';

export class ManagedHttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

export const registrationFailures = {
    instance_conflict: '相同节点已有活动实例',
    binding_mismatch: '既有项目的工作副本目标不能变更',
    configuration_required: '节点必须继续提供已登记的执行配置摘要',
    project_busy: '项目有未决操作，不能更改执行配置',
};

export const registrationFields = [
    'registration',
    'protocolVersion',
    'instanceId',
    'pluginVersion',
    'dshVersion',
    'platform',
    'workspaces',
    'workspace',
    'workspaceId',
    '重复 workspaceId',
    'workspace.label',
    'workspace.vcsType',
    'workspace.target',
    'workspace.executionConfigHash',
    'workspace.supportsScheduledAudit',
    'workspace.auditSelfTest',
    'workspace.supportsAuditAutoFix',
    'workspace.stageExecutors',
];

export class NodeRegistrationError extends Error {
    readonly code:
        | keyof typeof registrationFailures
        | 'registration_rejected'
        | 'workspace_rejected'
        | 'registration_field_invalid';

    constructor(
        readonly status?: number,
        rejection?: keyof typeof registrationFailures,
        readonly protocolField?: string,
    ) {
        super(
            protocolField
                ? `无效协议字段：${protocolField}`
                : rejection
                  ? registrationFailures[rejection]
                  : status
                    ? '中央服务器拒绝注册节点'
                    : '节点注册请求失败',
        );
        this.code =
            rejection ??
            (protocolField === 'workspace'
                ? 'workspace_rejected'
                : protocolField
                  ? 'registration_field_invalid'
                  : 'registration_rejected');
    }
}

export function managedCenterUrl(value: string): URL {
    const url = new URL(value.replace(/\/?$/, '/'));
    if (url.username || url.password || url.search || url.hash) {
        throw new Error('中央地址不能包含凭据、查询参数或片段');
    }
    if (
        url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    ) {
        throw new Error('跨机器节点通信必须使用 HTTPS');
    }
    return url;
}

export interface RunManagedCommandParams {
    command: ManagedCommand;
    project: ProjectRecord;
    signal: AbortSignal;
    shutdownSignal: AbortSignal;
    journal: ManagedJournal;
    execute(
        command: ManagedCommand,
        signal: AbortSignal,
        emit: ProgressEmitter,
        project: ProjectRecord,
        reportStopping?: (line: string) => Promise<void>,
        nodeShutdown?: AbortSignal,
    ): Promise<ManagedResult>;
}

const LOG_BATCH_MAX = 100;
const LOG_FLUSH_MS = 250;

/** 执行单条托管指令并返回结果；若因节点停机信号中止则返回 undefined（保留本地日志待重启恢复）。 */
export async function runManagedCommand(
    params: RunManagedCommandParams,
): Promise<ManagedResult | undefined> {
    const { command, project, signal, shutdownSignal, journal, execute } = params;
    try {
        if (signal.aborted) {
            return {
                outcome: {
                    status: 'ABORTED',
                    reason: command.operation === 'approve' ? 'COMMIT_FAILED' : 'CANCELLED',
                    message: '执行前已取消，没有产生副作用',
                    ...(command.operation === 'audit-self-test' ? { step: 'coordinator' } : {}),
                },
                delivery: { state: 'not_required' },
            };
        }

        let pendingLogs: string[] = [];
        let logFlushTimer: ReturnType<typeof setTimeout> | null = null;
        let finished = false;
        const flushPendingLogs = (allowFinal = false) => {
            if (logFlushTimer) {
                clearTimeout(logFlushTimer);
                logFlushTimer = null;
            }
            if (finished && !allowFinal) return;
            if (pendingLogs.length === 0) return;
            const batch = pendingLogs;
            pendingLogs = [];
            for (let i = 0; i < batch.length; i += LOG_BATCH_MAX) {
                journal.emit(command.commandId, 'progress', batch.slice(i, i + LOG_BATCH_MAX));
            }
        };

        try {
            return await execute(
                command,
                signal,
                (line, stageMeta) => {
                    if (finished) return;
                    if (stageMeta) {
                        flushPendingLogs();
                        journal.emit(
                            command.commandId,
                            'progress',
                            line ? [line] : undefined,
                            undefined,
                            undefined,
                            stageMeta,
                        );
                        return;
                    }
                    if (line) {
                        pendingLogs.push(line);
                        if (pendingLogs.length >= LOG_BATCH_MAX) {
                            flushPendingLogs();
                        } else if (!logFlushTimer) {
                            logFlushTimer = setTimeout(() => flushPendingLogs(), LOG_FLUSH_MS);
                            logFlushTimer.unref?.();
                        }
                        return;
                    }
                    flushPendingLogs();
                    journal.emit(command.commandId, 'progress');
                },
                project,
                async (line) => {
                    if (finished) return;
                    flushPendingLogs();
                    journal.checkpoint(command.commandId, {
                        ...journal.recoveryData(command.commandId),
                        timeoutStopping: true,
                    });
                    const { sequence } = journal.emit(
                        command.commandId,
                        'progress',
                        [line],
                        undefined,
                        true,
                    );
                    while (journal.hasPendingEvent(command.commandId, sequence)) {
                        shutdownSignal.throwIfAborted();
                        await new Promise((resolve) => setTimeout(resolve, 100));
                    }
                },
                shutdownSignal,
            );
        } finally {
            finished = true;
            flushPendingLogs(true);
        }
    } catch (error) {
        if (shutdownSignal.aborted && error === shutdownSignal.reason) {
            return undefined;
        }
        return command.operation === 'audit-self-test'
            ? {
                  outcome: {
                      status: 'ABORTED',
                      reason: 'SELF_TEST_FAILED',
                      step: journal.recoveryData(command.commandId)?.step ?? 'workspace',
                      message: error instanceof Error ? error.message : '自检执行器异常',
                  },
                  delivery: { state: 'not_required' },
              }
            : {
                  outcome: {
                      status: 'RECOVERY_REQUIRED',
                      reason: 'EXECUTION_EXCEPTION',
                      detail: error instanceof Error ? error.message : '执行器异常，需要核验现场',
                  },
                  delivery: { state: 'unknown' },
              };
    }
}
