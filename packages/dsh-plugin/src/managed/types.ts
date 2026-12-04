/**
 * 托管节点层共享类型、配置哈希规范化与配置异常类：
 * 独立于 `managed-config.ts` 与 `managed-operations.ts`，彻底消除双向循环依赖。
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
    ApprovalStage,
    ApprovalStageEntry,
    JsonRecord,
    ManagedResult,
    ProjectSnapshot,
    WorkspaceRegistration,
} from '@dsh-review/protocol';
import type { ReviewApi } from '../host/api/api.js';
import type { ApiDeps } from '../host/api/context.js';
import type { AppSettings } from '../host/domain/types.js';
import { normalizeNodeExecutionSettings } from '../host/runtime/settings.js';
import type { ManagedDelivery } from './managed-delivery.js';

export type ManagedAuditSessions = Pick<
    ApiDeps,
    | 'createAuditSession'
    | 'withAuditSessionIdle'
    | 'stopAuditSession'
    | 'auditSessionTools'
    | 'auditStageExecutor'
    | 'auditHostSubagent'
    | 'hasAuditHostSubagent'
    | 'auditStageGates'
>;

export interface ManagedWorkspace {
    workspaceId: string;
    label: string;
    root: string;
    enabled?: boolean;
    vcsType?: 'git' | 'svn';
    target?: string;
    settings?: Partial<
        Pick<
            AppSettings,
            | 'runner'
            | 'dshCommand'
            | 'externalCommand'
            | 'gateTimeoutMs'
            | 'syncBeforeApprove'
            | 'autoFixOnFailure'
            | 'stageExecutors'
            | 'stageFallbackPolicy'
            | 'shadowGitRoot'
        >
    >;
}

export interface WorkspaceRuntime {
    registration: WorkspaceRegistration;
    root: string;
    api: ReviewApi;
    delivery: ManagedDelivery;
}

export interface RecoveryExecutionOptions {
    discardUnpublishedAudit?: boolean;
}

export type SnapshotPayload = Pick<
    ProjectSnapshot,
    'vcsSnapshot' | 'queue' | 'findings' | 'audits' | 'errors'
> &
    Partial<Pick<ProjectSnapshot, 'currentBase' | 'counts' | 'auditLease'>>;

export type ProgressEmitter = (
    line: string,
    stageMeta?: { stage?: ApprovalStage; stages?: ApprovalStageEntry[] },
) => void;

export const objectRecord = (value: unknown): JsonRecord =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};

export const unknownResult = (detail: string): ManagedResult => ({
    outcome: { status: 'RECOVERY_REQUIRED', reason: 'COMMIT_OUTCOME_UNKNOWN', detail },
    delivery: { state: 'unknown' },
});

export function normalizedShadowGitRoot(value?: string): string {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed.length > 0 ? path.resolve(trimmed) : '';
}

/** 强制经 `normalizeNodeExecutionSettings` 规范化后计算执行配置摘要，防止等价配置因键序/默认值差异导致哈希抖动。 */
export function executionConfigHash(config: ManagedWorkspace): string {
    const settings = normalizeNodeExecutionSettings(config.settings);
    const shadowGitRoot = normalizedShadowGitRoot(settings.shadowGitRoot);
    return createHash('sha256')
        .update(
            JSON.stringify({
                runner: settings.runner,
                dshCommand: settings.dshCommand,
                externalCommand: settings.externalCommand,
                gateTimeoutMs: settings.gateTimeoutMs,
                syncBeforeApprove: settings.syncBeforeApprove,
                autoFixOnFailure: settings.autoFixOnFailure,
                stageExecutors: settings.stageExecutors,
                ...(settings.stageFallbackPolicy && settings.stageFallbackPolicy !== 'on_failure'
                    ? { stageFallbackPolicy: settings.stageFallbackPolicy }
                    : {}),
                ...(shadowGitRoot ? { shadowGitRoot } : {}),
            }),
        )
        .digest('hex');
}

export class WorkspaceConfigurationError extends Error {}

export class WorkspaceTargetError extends WorkspaceConfigurationError {
    constructor(expected?: string, actual?: string) {
        const display = (value: string) =>
            value
                .replace(/[\r\n\t]/g, ' ')
                .replace(/[^\s/]+:\/\/[^\s]+/g, '[已隐藏]')
                .slice(0, 180);
        super(
            '工作副本的目标分支不匹配。期望 ' +
                (expected ? display(expected) : '明确目标') +
                '，实际 ' +
                (actual === undefined ? '读取失败' : actual ? display(actual) : '无明确目标'),
        );
    }
}
