/**
 * 全仓统一的协议消息校验器与查询参数白名单过滤（零 Node 依赖）。
 */

import {
    AUDIT_AUTO_FIX_OUTCOMES,
    ISSUE_RESOLUTIONS,
    ISSUE_VERIFICATIONS,
    REVIEW_STATUSES,
    type AuditAutoFixOutcome,
    type AuditAutoFixSummary,
} from './domain.js';
import {
    AUDIT_MODES,
    OPERATIONS,
    SCHEDULED_AUDIT_WAIT_MS,
    type AuditLeasePhase,
    type AuditLeaseSummary,
    type AuditMode,
    type ManagedCommand,
    type ManagedDebugLogQueryResult,
    type NodeRegistration,
    type Operation,
    type QueryKind,
    type TaskDebugLogEntry,
} from './execution.js';
import { APPROVAL_STAGE_ORDER, AUDIT_STAGE_ORDER } from './labels.js';
import {
    entityId,
    nonNegativeInteger,
    positiveInteger,
    ProtocolError,
    record,
    textValue,
    type JsonRecord,
} from './primitives.js';
import type { CandidateSummary, IssueFindingView, ProjectSnapshot } from './views.js';

export function validateRegistration(value: unknown): NodeRegistration {
    const input = record(value, 'registration');
    const protocolVersion = positiveInteger(input.protocolVersion, 'protocolVersion');
    const instanceId = entityId(input.instanceId, 'instanceId');
    const pluginVersion = textValue(input.pluginVersion, 'pluginVersion', 64);
    const dshVersion = textValue(input.dshVersion, 'dshVersion', 64);
    const platform = textValue(input.platform, 'platform', 64);
    if (!Array.isArray(input.workspaces))
        throw new ProtocolError('bad_request', '无效协议字段：workspaces');
    const seen = new Set<string>();
    const workspaces = input.workspaces.map((item) => {
        const entry = record(item, 'workspace');
        const workspaceId = entityId(entry.workspaceId, 'workspaceId');
        if (seen.has(workspaceId))
            throw new ProtocolError('bad_request', '无效协议字段：重复 workspaceId');
        seen.add(workspaceId);
        const rawVcsType = entry.vcsType;
        if (rawVcsType !== 'git' && rawVcsType !== 'svn')
            throw new ProtocolError('bad_request', '无效协议字段：workspace.vcsType');
        const vcsType: 'git' | 'svn' = rawVcsType;
        if (
            entry.executionConfigHash !== undefined &&
            (typeof entry.executionConfigHash !== 'string' ||
                !/^[a-f0-9]{64}$/.test(entry.executionConfigHash))
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.executionConfigHash');
        }
        if (entry.auditSelfTest !== undefined && typeof entry.auditSelfTest !== 'boolean') {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.auditSelfTest');
        }
        if (
            entry.supportsScheduledAudit !== undefined &&
            typeof entry.supportsScheduledAudit !== 'boolean'
        ) {
            throw new ProtocolError(
                'bad_request',
                '无效协议字段：workspace.supportsScheduledAudit',
            );
        }
        if (
            entry.scheduledAuditNotes !== undefined &&
            typeof entry.scheduledAuditNotes !== 'boolean'
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.scheduledAuditNotes');
        }
        if (
            entry.supportsAuditAutoFix !== undefined &&
            typeof entry.supportsAuditAutoFix !== 'boolean'
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.supportsAuditAutoFix');
        }
        if (
            entry.stageExecutors !== undefined &&
            (!Array.isArray(entry.stageExecutors) ||
                entry.stageExecutors.some((e) => typeof e !== 'string'))
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.stageExecutors');
        }
        return {
            workspaceId,
            label: textValue(entry.label, 'workspace.label', 160),
            vcsType,
            target: textValue(entry.target, 'workspace.target', 200),
            ...(entry.executionConfigHash
                ? { executionConfigHash: entry.executionConfigHash }
                : {}),
            ...(entry.auditSelfTest ? { auditSelfTest: true } : {}),
            ...(entry.supportsScheduledAudit ? { supportsScheduledAudit: true } : {}),
            ...(entry.scheduledAuditNotes ? { scheduledAuditNotes: true } : {}),
            ...(entry.supportsAuditAutoFix ? { supportsAuditAutoFix: true } : {}),
            ...(Array.isArray(entry.stageExecutors)
                ? { stageExecutors: entry.stageExecutors as string[] }
                : {}),
        };
    });
    return { protocolVersion, instanceId, pluginVersion, dshVersion, platform, workspaces };
}

const VALID_STATUS_SET = new Set<string>(REVIEW_STATUSES);
const VALID_VERIFICATION_SET = new Set<string>(ISSUE_VERIFICATIONS);
const VALID_RESOLUTION_SET = new Set<string>(ISSUE_RESOLUTIONS);
const APPROVAL_STAGE_SET = new Set<string>(APPROVAL_STAGE_ORDER);
const AUDIT_STAGE_SET = new Set<string>(AUDIT_STAGE_ORDER);
const STAGE_STATUS_SET = new Set<string>(['pending', 'running', 'completed', 'skipped', 'failed']);
const LEASE_PHASE_SET = new Set<string>(['auditing', 'auto_fixing', 'finalizing_report']);
const AUTO_FIX_OUTCOME_SET = new Set<string>(AUDIT_AUTO_FIX_OUTCOMES);

function validateAutoFixSummary(value: unknown, label: string): AuditAutoFixSummary {
    const entry = record(value, label);
    const outcome = entry.outcome;
    if (typeof outcome !== 'string' || !AUTO_FIX_OUTCOME_SET.has(outcome)) {
        throw new ProtocolError('bad_request', `无效协议字段：${label}.outcome`);
    }
    const commitRevision =
        entry.commitRevision === null
            ? null
            : textValue(entry.commitRevision, `${label}.commitRevision`, 200);
    if (outcome === 'committed' && !commitRevision) {
        throw new ProtocolError(
            'bad_request',
            `无效协议字段：${label}.commitRevision（committed 必填）`,
        );
    }
    if (outcome !== 'committed' && commitRevision !== null) {
        throw new ProtocolError(
            'bad_request',
            `无效协议字段：${label}.commitRevision（非 committed 必须为 null）`,
        );
    }
    return {
        id: textValue(entry.id, `${label}.id`, 200),
        findingId: textValue(entry.findingId, `${label}.findingId`, 120),
        optionId: textValue(entry.optionId, `${label}.optionId`, 120),
        patchId: positiveInteger(entry.patchId, `${label}.patchId`),
        outcome: outcome as AuditAutoFixOutcome,
        commitRevision,
        reason: textValue(entry.reason, `${label}.reason`, 1000),
    };
}

function validateOptionalStringArray(value: unknown, field: string): void {
    if (value === undefined) return;
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new ProtocolError('bad_request', `无效协议字段：${field}`);
    }
}

function validateQueueItem(item: unknown, index: number): CandidateSummary {
    const entry = record(item, `queue[${index}]`);
    textValue(entry.id, `queue[${index}].id`, 200);
    if (typeof entry.title !== 'string')
        throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].title`);
    if (typeof entry.owner !== 'string')
        throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].owner`);
    const health = entry.health;
    if (health !== 'ok' && health !== 'broken') {
        throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].health`);
    }
    if (health === 'broken') {
        if (entry.status !== null) {
            throw new ProtocolError(
                'bad_request',
                `无效协议字段：queue[${index}].status（broken 项必须为 null）`,
            );
        }
        return entry as unknown as CandidateSummary;
    }
    if (typeof entry.status !== 'string' || !VALID_STATUS_SET.has(entry.status)) {
        throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].status`);
    }
    if (
        entry.verification !== undefined &&
        entry.verification !== null &&
        (typeof entry.verification !== 'string' || !VALID_VERIFICATION_SET.has(entry.verification))
    ) {
        throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].verification`);
    }
    if (
        entry.resolution !== undefined &&
        entry.resolution !== null &&
        (typeof entry.resolution !== 'string' || !VALID_RESOLUTION_SET.has(entry.resolution))
    ) {
        throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].resolution`);
    }
    // 扩展字段按“存在即校验”策略，兼容精简快照协议与完整投影。
    if (entry.recordRevision !== undefined) {
        positiveInteger(entry.recordRevision, `queue[${index}].recordRevision`);
    }
    if (entry.updatedAt !== undefined && typeof entry.updatedAt !== 'string') {
        throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].updatedAt`);
    }
    validateOptionalStringArray(entry.tags, `queue[${index}].tags`);
    validateOptionalStringArray(entry.targetFiles, `queue[${index}].targetFiles`);
    return entry as unknown as CandidateSummary;
}

function validateFindingItem(item: unknown, index: number): IssueFindingView {
    const entry = record(item, `findings[${index}]`);
    if (entry.id !== undefined) textValue(entry.id, `findings[${index}].id`, 200);
    if (entry.status !== undefined) {
        if (typeof entry.status !== 'string' || !VALID_STATUS_SET.has(entry.status)) {
            throw new ProtocolError('bad_request', `无效协议字段：findings[${index}].status`);
        }
    }
    if (
        entry.verification !== undefined &&
        entry.verification !== null &&
        (typeof entry.verification !== 'string' || !VALID_VERIFICATION_SET.has(entry.verification))
    ) {
        throw new ProtocolError('bad_request', `无效协议字段：findings[${index}].verification`);
    }
    if (
        entry.resolution !== undefined &&
        entry.resolution !== null &&
        (typeof entry.resolution !== 'string' || !VALID_RESOLUTION_SET.has(entry.resolution))
    ) {
        throw new ProtocolError('bad_request', `无效协议字段：findings[${index}].resolution`);
    }
    validateOptionalStringArray(entry.targetFiles, `findings[${index}].targetFiles`);
    return entry as unknown as IssueFindingView;
}

export function validateSnapshot(value: unknown): ProjectSnapshot {
    const input = record(value, 'snapshot');
    const collectedAt = textValue(input.collectedAt, 'collectedAt', 64);
    if (Number.isNaN(Date.parse(collectedAt)))
        throw new ProtocolError('bad_request', 'collectedAt 格式无效');
    if (!Array.isArray(input.queue))
        throw new ProtocolError('bad_request', 'snapshot.queue 必须是数组');
    if (!Array.isArray(input.audits))
        throw new ProtocolError('bad_request', 'snapshot.audits 必须是数组');
    if (!Array.isArray(input.errors))
        throw new ProtocolError('bad_request', 'snapshot.errors 必须是数组');
    const findings = Array.isArray(input.findings) ? input.findings : [];
    const counts = input.counts === undefined ? {} : record(input.counts, 'counts');
    const normalizedCounts: Record<string, number> = {};
    for (const [key, count] of Object.entries(counts)) {
        normalizedCounts[key] = nonNegativeInteger(count, `counts.${key}`);
    }
    const artifacts =
        input.artifacts === undefined
            ? undefined
            : !Array.isArray(input.artifacts)
              ? (() => {
                    throw new ProtocolError('bad_request', 'artifacts 必须是数组');
                })()
              : input.artifacts.map((item, index) => {
                    const entry = record(item, `artifacts[${index}]`);
                    const hash = textValue(entry.hash, 'artifact.hash', 64);
                    if (!/^[a-f0-9]{64}$/.test(hash))
                        throw new ProtocolError('bad_request', 'artifact.hash 必须是 SHA-256 摘要');
                    return { hash, size: nonNegativeInteger(entry.size, 'artifact.size') };
                });
    const auditLeaseInput =
        input.auditLease === undefined || input.auditLease === null
            ? undefined
            : record(input.auditLease, 'auditLease');
    let auditLease: AuditLeaseSummary | undefined;
    if (auditLeaseInput) {
        const leaseState = auditLeaseInput.state;
        if (leaseState !== 'active' && leaseState !== 'releasable') {
            throw new ProtocolError('bad_request', 'auditLease.state 必须是 active 或 releasable');
        }
        const leaseTrigger = auditLeaseInput.trigger;
        if (leaseTrigger !== 'manual' && leaseTrigger !== 'scheduled') {
            throw new ProtocolError('bad_request', 'auditLease.trigger 必须是 manual 或 scheduled');
        }
        const leaseCreatedAt = textValue(auditLeaseInput.createdAt, 'auditLease.createdAt', 64);
        if (Number.isNaN(Date.parse(leaseCreatedAt))) {
            throw new ProtocolError('bad_request', 'auditLease.createdAt 格式无效');
        }
        const rawTargetPath = auditLeaseInput.targetPath;
        if (
            typeof rawTargetPath !== 'string' ||
            rawTargetPath.length > 200 ||
            /[\r\n\0]/.test(rawTargetPath)
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：auditLease.targetPath');
        }
        const normalizedLeaseTarget = rawTargetPath.trim().replaceAll('\\', '/');
        if (
            normalizedLeaseTarget &&
            (normalizedLeaseTarget.startsWith('/') ||
                /^[A-Za-z]:/.test(normalizedLeaseTarget) ||
                normalizedLeaseTarget.split('/').includes('..'))
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：auditLease.targetPath');
        }
        if (auditLeaseInput.autoFix !== undefined && typeof auditLeaseInput.autoFix !== 'boolean') {
            throw new ProtocolError('bad_request', '无效协议字段：auditLease.autoFix');
        }
        if (
            auditLeaseInput.phase !== undefined &&
            (typeof auditLeaseInput.phase !== 'string' ||
                !LEASE_PHASE_SET.has(auditLeaseInput.phase))
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：auditLease.phase');
        }
        auditLease = {
            auditId: textValue(auditLeaseInput.auditId, 'auditLease.auditId', 120),
            state: leaseState,
            trigger: leaseTrigger,
            createdAt: leaseCreatedAt,
            owner: textValue(auditLeaseInput.owner, 'auditLease.owner', 160),
            baseRevision: textValue(auditLeaseInput.baseRevision, 'auditLease.baseRevision', 200),
            targetPath: rawTargetPath.trim(),
            ...(auditLeaseInput.sessionId !== undefined
                ? { sessionId: textValue(auditLeaseInput.sessionId, 'auditLease.sessionId', 160) }
                : {}),
            ...(auditLeaseInput.commitOutcomeUnknown === true
                ? { commitOutcomeUnknown: true }
                : {}),
            ...(auditLeaseInput.autoFix !== undefined ? { autoFix: auditLeaseInput.autoFix } : {}),
            ...(auditLeaseInput.phase !== undefined
                ? { phase: auditLeaseInput.phase as AuditLeasePhase }
                : {}),
        };
    }
    return {
        projectId: entityId(input.projectId, 'projectId'),
        bindingGeneration: positiveInteger(input.bindingGeneration, 'bindingGeneration'),
        projectConfigRevision: positiveInteger(
            input.projectConfigRevision,
            'projectConfigRevision',
        ),
        vcsSnapshot: textValue(input.vcsSnapshot, 'vcsSnapshot', 512),
        snapshotSequence: positiveInteger(input.snapshotSequence, 'snapshotSequence'),
        collectedAt,
        currentBase:
            input.currentBase === undefined || input.currentBase === null
                ? null
                : textValue(input.currentBase, 'currentBase', 200),
        counts: normalizedCounts,
        queue: input.queue.map(validateQueueItem),
        audits: input.audits.map((item, index) => {
            const entry = record(item, `audits[${index}]`);
            const issues = Array.isArray(entry.issues)
                ? entry.issues.map((v, i) => textValue(v, `audits[${index}].issues[${i}]`, 200))
                : [];
            const auditCreatedAt = textValue(entry.createdAt, `audits[${index}].createdAt`, 64);
            if (Number.isNaN(Date.parse(auditCreatedAt))) {
                throw new ProtocolError('bad_request', `audits[${index}].createdAt 格式无效`);
            }
            if (entry.trigger !== 'manual' && entry.trigger !== 'scheduled') {
                throw new ProtocolError(
                    'bad_request',
                    `audits[${index}].trigger 必须是 manual 或 scheduled`,
                );
            }
            if (entry.autoFix !== undefined && typeof entry.autoFix !== 'boolean') {
                throw new ProtocolError('bad_request', `audits[${index}].autoFix 必须是布尔值`);
            }
            if (entry.autoFixes !== undefined && !Array.isArray(entry.autoFixes)) {
                throw new ProtocolError('bad_request', `audits[${index}].autoFixes 必须是数组`);
            }
            const autoFixes = Array.isArray(entry.autoFixes)
                ? entry.autoFixes.map((af, afIdx) =>
                      validateAutoFixSummary(af, `audits[${index}].autoFixes[${afIdx}]`),
                  )
                : undefined;
            const autoFixedCount =
                entry.autoFixedCount === undefined
                    ? undefined
                    : nonNegativeInteger(entry.autoFixedCount, `audits[${index}].autoFixedCount`);
            return {
                auditId: textValue(entry.auditId, 'auditId', 120),
                createdAt: auditCreatedAt,
                baseRevision: textValue(entry.baseRevision, 'baseRevision', 200),
                scope: textValue(entry.scope, 'scope', 200),
                trigger: entry.trigger,
                issueCount:
                    entry.issueCount === undefined
                        ? issues.length
                        : nonNegativeInteger(entry.issueCount, 'issueCount'),
                issues,
                ...(entry.autoFix !== undefined ? { autoFix: entry.autoFix } : {}),
                ...(autoFixes !== undefined ? { autoFixes } : {}),
                ...(autoFixedCount !== undefined ? { autoFixedCount } : {}),
            };
        }),
        findings: findings.map(validateFindingItem),
        errors: input.errors.map((item, index) => textValue(item, `errors[${index}]`, 2000)),
        ...(auditLease ? { auditLease } : {}),
        ...(artifacts ? { artifacts } : {}),
    };
}

const GUARDED_OPERATIONS = new Set<Operation>([
    'comments',
    'comments-batch',
    'comment-status',
    'takeover',
    'approve',
    'ai-fix',
    'rebase',
    'finding-decision',
    'candidate-finalize',
]);

export function validateCommand(value: unknown): ManagedCommand {
    const input = record(value, 'command');
    const operation = input.operation as Operation;
    if (!OPERATIONS.includes(operation))
        throw new ProtocolError(
            'bad_request',
            `不支持的操作类型：operation=${String(input.operation)}`,
        );
    const actorInput = record(input.actor, 'actor');
    const guardInput = input.guard === undefined ? undefined : record(input.guard, 'guard');
    if (GUARDED_OPERATIONS.has(operation) && !guardInput) {
        throw new ProtocolError('bad_request', `${operation} 缺少必需的 guard`);
    }
    const guard = guardInput
        ? (() => {
              const expectedUpdatedAt = textValue(
                  guardInput.expectedUpdatedAt,
                  'guard.expectedUpdatedAt',
                  64,
              );
              if (Number.isNaN(Date.parse(expectedUpdatedAt))) {
                  throw new ProtocolError('bad_request', 'guard.expectedUpdatedAt 格式无效');
              }
              return {
                  expectedRevision: positiveInteger(
                      guardInput.expectedRevision,
                      'guard.expectedRevision',
                  ),
                  expectedOwner: textValue(guardInput.expectedOwner, 'guard.expectedOwner', 160),
                  expectedUpdatedAt,
              };
          })()
        : undefined;
    const payload = record(input.payload, 'payload');
    if ('owner' in payload && operation !== 'takeover') {
        throw new ProtocolError('bad_request', '禁止在 payload.owner 伪造负责人');
    }
    if ('patchText' in payload) {
        throw new ProtocolError('bad_request', '不支持 payload.patchText');
    }
    if (operation === 'audit') {
        if (
            payload.auditMode !== undefined &&
            !AUDIT_MODES.includes(payload.auditMode as AuditMode)
        ) {
            throw new ProtocolError('bad_request', 'payload.auditMode 必须是 economy 或 deep');
        }
        if (payload.autoFix !== undefined && typeof payload.autoFix !== 'boolean') {
            throw new ProtocolError('bad_request', 'payload.autoFix 必须是布尔值');
        }
    }
    if (operation === 'approve') {
        if (
            payload.acknowledgeUnresolvedComments !== undefined &&
            typeof payload.acknowledgeUnresolvedComments !== 'boolean'
        ) {
            throw new ProtocolError(
                'bad_request',
                'payload.acknowledgeUnresolvedComments 必须是布尔值',
            );
        }
    }
    if (operation === 'comments') {
        const file = typeof payload.file === 'string' ? payload.file : '';
        if (payload.line !== undefined && typeof payload.line !== 'number') {
            throw new ProtocolError('bad_request', 'payload.line 必须是数字');
        }
        const line = payload.line === undefined ? 0 : payload.line;
        if (file !== '' && (!Number.isSafeInteger(line) || line <= 0)) {
            throw new ProtocolError('bad_request', '行内评论的 payload.line 必须是正整数');
        }
        if (file === '' && line !== 0) {
            throw new ProtocolError('bad_request', '总体评论的 payload.line 必须为 0');
        }
    }
    const scheduledInput =
        input.scheduledAudit === undefined
            ? undefined
            : record(input.scheduledAudit, 'scheduledAudit');
    const scheduledAudit = scheduledInput
        ? {
              scheduledAt: textValue(scheduledInput.scheduledAt, 'scheduledAudit.scheduledAt', 64),
              expiresAt: textValue(scheduledInput.expiresAt, 'scheduledAudit.expiresAt', 64),
          }
        : undefined;
    if (scheduledAudit) {
        if (operation !== 'audit')
            throw new ProtocolError('bad_request', '定时审查参数只适用于 audit 操作');
        const scheduled = Date.parse(scheduledAudit.scheduledAt);
        const expires = Date.parse(scheduledAudit.expiresAt);
        if (
            !Number.isFinite(scheduled) ||
            !Number.isFinite(expires) ||
            expires - scheduled !== SCHEDULED_AUDIT_WAIT_MS
        ) {
            throw new ProtocolError('bad_request', 'scheduledAudit 窗口无效');
        }
    }
    return {
        commandId: entityId(input.commandId, 'commandId'),
        requestHash: textValue(input.requestHash, 'requestHash', 128),
        projectId: entityId(input.projectId, 'projectId'),
        nodeId: entityId(input.nodeId, 'nodeId'),
        bindingGeneration: positiveInteger(input.bindingGeneration, 'bindingGeneration'),
        projectConfigRevision: positiveInteger(
            input.projectConfigRevision,
            'projectConfigRevision',
        ),
        actor: {
            userId: textValue(actorInput.userId, 'actor.userId', 128),
            reviewIdentity: textValue(actorInput.reviewIdentity, 'actor.reviewIdentity', 160),
        },
        operation,
        payload,
        ...(guard ? { guard } : {}),
        ...(scheduledAudit ? { scheduledAudit } : {}),
        createdAt: textValue(input.createdAt, 'createdAt', 64),
    };
}

/** 校验节点回报的流水线阶段进度载荷（按指令 operation 分流校验 approve 与 audit 阶段枚举）。 */
export function validateStageProgress(event: JsonRecord, operation?: Operation): void {
    const allowedStages = operation === 'audit' ? AUDIT_STAGE_SET : APPROVAL_STAGE_SET;
    const label = operation === 'audit' ? '审查阶段' : '审批阶段';
    if (
        event.stage !== undefined &&
        (typeof event.stage !== 'string' || !allowedStages.has(event.stage))
    ) {
        throw new ProtocolError('bad_request', `${label}标识无效`);
    }
    if (event.stages === undefined) return;
    if (!Array.isArray(event.stages) || event.stages.length > 16) {
        throw new ProtocolError('bad_request', `${label}进度列表无效`);
    }
    for (const entry of event.stages) {
        const item = record(entry, 'stage');
        if (typeof item.stage !== 'string' || !allowedStages.has(item.stage)) {
            throw new ProtocolError('bad_request', `${label}名称无效`);
        }
        if (typeof item.status !== 'string' || !STAGE_STATUS_SET.has(item.status)) {
            throw new ProtocolError('bad_request', `${label}状态无效`);
        }
        if (
            item.startedAt !== undefined &&
            (typeof item.startedAt !== 'string' || item.startedAt.length > 64)
        ) {
            throw new ProtocolError('bad_request', `${label}开始时间无效`);
        }
        if (
            item.finishedAt !== undefined &&
            (typeof item.finishedAt !== 'string' || item.finishedAt.length > 64)
        ) {
            throw new ProtocolError('bad_request', `${label}结束时间无效`);
        }
        if (
            item.detail !== undefined &&
            (typeof item.detail !== 'string' || item.detail.length > 1000)
        ) {
            throw new ProtocolError('bad_request', `${label}详情无效`);
        }
    }
}

export const QUERY_PARAM_WHITELIST: Readonly<Record<QueryKind, readonly string[]>> = {
    candidate: ['id', 'optionId', 'patchId'],
    patch: ['id', 'name'],
    diff: ['id', 'from', 'to', 'optionId', 'patchId'],
    audit: ['id'],
    reviewers: [],
    findings: [
        'scope',
        'statuses',
        'paused',
        'verification',
        'resolution',
        'owner',
        'text',
        'findingId',
    ],
};

/** AC-CENTRAL-05：按 QueryKind 白名单过滤查询参数，避免无关参数放大缓存键。 */
export function filterQueryParams(kind: QueryKind, raw: unknown): JsonRecord {
    const allowed = QUERY_PARAM_WHITELIST[kind];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const source = raw as Record<string, unknown>;
    const filtered: JsonRecord = {};
    for (const key of allowed) {
        const value = source[key];
        if (typeof value === 'string') {
            if (value !== '') filtered[key] = value;
        } else if (typeof value === 'number' || typeof value === 'boolean') {
            filtered[key] = String(value);
        } else if (Array.isArray(value)) {
            const first = value.find((item) => typeof item === 'string' && item !== '');
            if (typeof first === 'string') filtered[key] = first;
        }
    }
    return filtered;
}

const VALID_DEBUG_LOG_STATUSES = new Set(['ready', 'not_found', 'error']);
const VALID_LOG_LEVELS = new Set(['info', 'debug']);

/** 校验节点回传的任务调试日志按需回源结果（AC-TASK-LOG-01）。 */
export function validateDebugLogQueryResult(value: unknown): ManagedDebugLogQueryResult {
    const input = record(value, 'debugLogQueryResult');
    const queryId = entityId(input.queryId, 'queryId');
    const status = input.status;
    if (typeof status !== 'string' || !VALID_DEBUG_LOG_STATUSES.has(status)) {
        throw new ProtocolError('bad_request', '调试日志查询结果状态无效');
    }
    const error =
        input.error !== undefined
            ? textValue(input.error, 'debugLogQueryResult.error', 1000)
            : undefined;
    if (status !== 'ready') {
        return {
            queryId,
            status: status as 'not_found' | 'error',
            ...(error ? { error } : {}),
        };
    }
    const data = record(input.data, 'debugLogQueryResult.data');
    if (
        !Array.isArray(data.log) ||
        data.log.length > 8000 ||
        data.log.some((line) => typeof line !== 'string' || line.length > 4200)
    ) {
        throw new ProtocolError('bad_request', '调试日志内容列表无效');
    }
    const logOffset = nonNegativeInteger(data.logOffset, 'debugLogQueryResult.data.logOffset');
    const totalLogLines = nonNegativeInteger(
        data.totalLogLines,
        'debugLogQueryResult.data.totalLogLines',
    );
    const earliestLogOffset = nonNegativeInteger(
        data.earliestLogOffset,
        'debugLogQueryResult.data.earliestLogOffset',
    );
    if (typeof data.logResetRequired !== 'boolean') {
        throw new ProtocolError(
            'bad_request',
            'debugLogQueryResult.data.logResetRequired 必须是布尔值',
        );
    }
    if (typeof data.available !== 'boolean') {
        throw new ProtocolError('bad_request', 'debugLogQueryResult.data.available 必须是布尔值');
    }
    if (data.hasMore !== undefined && typeof data.hasMore !== 'boolean') {
        throw new ProtocolError('bad_request', 'debugLogQueryResult.data.hasMore 必须是布尔值');
    }
    const message =
        data.message !== undefined
            ? textValue(data.message, 'debugLogQueryResult.data.message', 500)
            : undefined;
    let entries: TaskDebugLogEntry[] | undefined;
    if (data.entries !== undefined) {
        if (!Array.isArray(data.entries) || data.entries.length > 8000) {
            throw new ProtocolError('bad_request', '调试日志条目列表无效');
        }
        entries = data.entries.map((raw, idx) => {
            const item = record(raw, `entries[${idx}]`);
            const level = item.level;
            if (typeof level !== 'string' || !VALID_LOG_LEVELS.has(level)) {
                throw new ProtocolError('bad_request', `entries[${idx}].level 无效`);
            }
            if (typeof item.line !== 'string' || item.line.length > 4200) {
                throw new ProtocolError('bad_request', `entries[${idx}].line 无效`);
            }
            return {
                at: textValue(item.at, `entries[${idx}].at`, 64),
                level: level as 'info' | 'debug',
                line: item.line,
            };
        });
    }
    return {
        queryId,
        status: 'ready',
        data: {
            log: data.log as string[],
            ...(entries ? { entries } : {}),
            logOffset,
            totalLogLines,
            earliestLogOffset,
            logResetRequired: data.logResetRequired,
            available: data.available,
            ...(data.hasMore !== undefined ? { hasMore: data.hasMore } : {}),
            ...(message ? { message } : {}),
        },
    };
}
