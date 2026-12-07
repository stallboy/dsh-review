/**
 * 工具运行时与平台调度协议类型（审批流水线进度、审查租约、中央指令信封与结果回报）。
 * 与持久化业务领域模型（domain.ts）严格分离。
 */

import type { AuditAutoFixSummary } from './domain.js';
import type { JsonRecord } from './primitives.js';

export const PROTOCOL_VERSION = 1;
export const SCHEDULED_AUDIT_WAIT_MS = 30 * 60_000;
export const SCHEDULED_AUDIT_ACTOR = 'system-scheduled-audit';

export const OPERATIONS = [
    'comments',
    'comments-batch',
    'comment-status',
    'takeover',
    'approve',
    'ai-fix',
    'rebase',
    'finding-decision',
    'audit',
    'audit-finalize',
    'audit-release',
    'candidate-finalize',
    'audit-self-test',
    'recovery-clear',
    'sync',
] as const;

export type Operation = (typeof OPERATIONS)[number];

export const QUERY_KINDS = [
    'candidate',
    'diff',
    'patch',
    'audit',
    'reviewers',
    'findings',
] as const;

export type QueryKind = (typeof QUERY_KINDS)[number];

export type ApprovalStage =
    | 'workspace_check'
    | 'sync'
    | 'apply'
    | 'agent_assist'
    | 'gate_checks'
    | 'commit'
    | 'deliver';

export type AuditStage =
    | 'audit_prepare'
    | 'audit_scan'
    | 'audit_verify'
    | 'audit_patch'
    | 'audit_publish'
    | 'auto_fix_select'
    | 'auto_fix_apply'
    | 'audit_report'
    | 'deliver';

export type CommandStage = ApprovalStage | AuditStage;

export type ApprovalStageStatus = 'pending' | 'running' | 'completed' | 'skipped' | 'failed';

export interface ApprovalStageEntry {
    stage: ApprovalStage;
    status: ApprovalStageStatus;
    startedAt?: string;
    finishedAt?: string;
    detail?: string;
}

export interface CommandStageEntry {
    stage: CommandStage;
    status: ApprovalStageStatus;
    startedAt?: string;
    finishedAt?: string;
    detail?: string;
}

export interface Actor {
    userId: string;
    reviewIdentity: string;
}

export const AUDIT_MODES = ['economy', 'deep'] as const;
export type AuditMode = (typeof AUDIT_MODES)[number];
export const DEFAULT_AUDIT_MODE: AuditMode = 'economy';

export function normalizeAuditMode(
    value: unknown,
    fallback: AuditMode = DEFAULT_AUDIT_MODE,
): AuditMode {
    return value === 'economy' || value === 'deep' ? value : fallback;
}

export type AuditRecurrence =
    | { kind: 'daily' }
    | { kind: 'weekly'; weekdays: number[] }
    | { kind: 'interval'; days: number; startDate: string };

export interface AuditPlanSettings {
    name: string;
    enabled: boolean;
    startTime: string;
    timeZone: string;
    recurrence: AuditRecurrence;
    note: string;
    auditMode?: AuditMode;
    autoFix?: boolean;
    reviewIdentity?: string;
}

export interface ScheduledAudit {
    scheduledAt: string;
    expiresAt: string;
}

export interface CommandGuard {
    expectedRevision: number;
    expectedOwner: string;
    expectedUpdatedAt: string;
}

export interface ManagedCommand {
    commandId: string;
    requestHash: string;
    projectId: string;
    nodeId: string;
    bindingGeneration: number;
    projectConfigRevision: number;
    actor: Actor;
    operation: Operation;
    payload: JsonRecord;
    guard?: CommandGuard;
    scheduledAudit?: ScheduledAudit;
    createdAt: string;
}

export interface ManagedQuery {
    queryId: string;
    projectId: string;
    bindingGeneration: number;
    vcsSnapshot: string;
    kind: QueryKind;
    params: JsonRecord;
}

export interface ManagedQueryResult {
    queryId: string;
    vcsSnapshot: string;
    status: 'ready' | 'snapshot_moved' | 'error';
    data?: unknown;
    error?: string;
}

export type TaskLogLevel = 'info' | 'debug';

export interface TaskDebugLogEntry {
    at: string;
    level: TaskLogLevel;
    line: string;
}

export interface ManagedDebugLogQuery {
    queryId: string;
    commandId: string;
    since: number;
}

export interface ManagedDebugLogQueryResult {
    queryId: string;
    status: 'ready' | 'not_found' | 'error';
    data?: {
        log: string[];
        entries?: TaskDebugLogEntry[];
        logOffset: number;
        totalLogLines: number;
        earliestLogOffset: number;
        logResetRequired: boolean;
        available: boolean;
        hasMore?: boolean;
        message?: string;
    };
    error?: string;
}

export interface WorkspaceRegistration {
    workspaceId: string;
    label: string;
    vcsType: 'git' | 'svn';
    target: string;
    executionConfigHash?: string;
    auditSelfTest?: boolean;
    supportsScheduledAudit?: boolean;
    scheduledAuditNotes?: boolean;
    supportsAuditAutoFix?: boolean;
    stageExecutors?: string[];
}

export interface NodeRegistration {
    protocolVersion: number;
    instanceId: string;
    pluginVersion: string;
    dshVersion: string;
    platform: string;
    workspaces: WorkspaceRegistration[];
}

export interface NodeRecord extends NodeRegistration {
    nodeId: string;
    name: string;
    enabled: boolean;
    lastSeenAt: string | null;
    online: boolean;
    compatible: boolean;
}

export interface ProjectRecord {
    projectId: string;
    name: string;
    nodeId: string;
    workspaceId: string;
    bindingGeneration: number;
    projectConfigRevision: number;
    vcsType: 'git' | 'svn';
    target: string;
    executionConfigHash?: string;
    enabled: boolean;
}

export type AuditLeasePhase = 'auditing' | 'auto_fixing' | 'finalizing_report';

export interface AuditSummary {
    auditId: string;
    createdAt: string;
    baseRevision: string;
    scope: string;
    trigger: 'manual' | 'scheduled';
    issueCount: number;
    issues: string[];
    autoFix?: boolean;
    autoFixes?: AuditAutoFixSummary[];
    autoFixedCount?: number;
}

export interface AuditLeaseSummary {
    auditId: string;
    state: 'active' | 'releasable';
    trigger: 'manual' | 'scheduled';
    createdAt: string;
    owner: string;
    baseRevision: string;
    targetPath: string;
    sessionId?: string;
    commitOutcomeUnknown?: true;
    autoFix?: boolean;
    phase?: AuditLeasePhase;
}

export interface PendingCommandSummary {
    commandId: string;
    projectId: string;
    operation: string;
    state: 'queued' | 'dispatched' | 'accepted' | 'executing' | 'recovery_required';
    detail?: string;
}

export interface CommandRecord extends ManagedCommand {
    state: 'queued' | 'dispatched' | 'accepted' | 'executing' | 'completed' | 'recovery_required';
    cancelRequested: boolean;
    updatedAt: string;
    stage?: CommandStage;
    stages?: CommandStageEntry[];
    result?: ManagedResult;
}

export interface ManagedResult {
    outcome: JsonRecord & { status: string };
    delivery: {
        state: 'not_required' | 'pending' | 'delivered' | 'conflict' | 'unknown';
        commitRevision?: string;
        reason?: string;
    };
}

export interface NodeEvent {
    commandId: string;
    sequence: number;
    type: 'accepted' | 'progress' | 'result' | 'recovery_required';
    at?: string;
    logs?: string[];
    stage?: CommandStage;
    stages?: CommandStageEntry[];
    result?: ManagedResult;
    auditTimeoutStopping?: true;
    event?: JsonRecord;
}
