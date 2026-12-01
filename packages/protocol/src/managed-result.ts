/**
 * 托管指令回报（ManagedResult）的声明式协议校验器（AC-CENTRAL-08）。
 * 将 outcome.status、中止原因、提交版本一致性与远端交付义务按 operation 强绑定，
 * 同时保留未知扩展字段以兼容相邻版本滚动升级。
 */

import type { ManagedResult, Operation } from './index.js';
import { ProtocolError, record, textValue } from './primitives.js';

const DELIVERY_STATES = new Set<string>([
    'not_required',
    'pending',
    'delivered',
    'conflict',
    'unknown',
]);

const APPROVAL_OUTCOME_STATUSES = new Set<string>([
    'COMMITTED',
    'REPAIR_FAILED',
    'FALLBACK_TO_PENDING',
    'ABORTED',
    'RECOVERY_REQUIRED',
]);

const AI_FIX_OUTCOME_STATUSES = new Set<string>([
    'COMMITTED',
    'MANUAL_REQUIRED',
    'VALIDATION_FAILED',
    'ABORTED',
    'RECOVERY_REQUIRED',
]);

const SYNC_WRITE_OUTCOME_STATUSES = new Set<string>(['COMMITTED', 'ABORTED', 'RECOVERY_REQUIRED']);

const SELF_TEST_OUTCOME_STATUSES = new Set<string>(['SUCCEEDED', 'ABORTED']);

const CONTROL_OUTCOME_STATUSES = new Set<string>(['SUCCEEDED', 'ABORTED', 'RECOVERY_REQUIRED']);

const COMMITTED_ONLY = new Set<string>(['COMMITTED']);
const APPROVE_COMMIT_REQUIRED = new Set<string>(['COMMITTED', 'REPAIR_FAILED']);
const NO_COMMIT_REQUIRED = new Set<string>();
const APPROVAL_FORBIDDEN_ABORT_REASONS = new Set<string>(['REBASE_CONFLICT', 'BASE_UNCHANGED']);
const APPROVE_REPAIR_FAILED_REASONS = new Set<string>(['GATE_CHECK_FAILED']);
const APPROVE_FALLBACK_REASONS = new Set<string>(['PATCH_CONFLICT', 'MATERIAL_CHANGE']);

interface OperationResultRule {
    readonly allowedStatuses: ReadonlySet<string>;
    readonly requireCommitStatuses: ReadonlySet<string>;
    readonly allowsCommit: boolean;
    readonly forbiddenAbortReasons?: ReadonlySet<string>;
    readonly requiredReasonByStatus?: Readonly<Record<string, ReadonlySet<string>>>;
}

const AI_FIX_RULE: OperationResultRule = {
    allowedStatuses: AI_FIX_OUTCOME_STATUSES,
    requireCommitStatuses: COMMITTED_ONLY,
    allowsCommit: true,
};

const SYNC_WRITE_RULE: OperationResultRule = {
    allowedStatuses: SYNC_WRITE_OUTCOME_STATUSES,
    requireCommitStatuses: COMMITTED_ONLY,
    allowsCommit: true,
};

const CONTROL_NO_COMMIT_RULE: OperationResultRule = {
    allowedStatuses: CONTROL_OUTCOME_STATUSES,
    requireCommitStatuses: NO_COMMIT_REQUIRED,
    allowsCommit: false,
};

const OPERATION_RESULT_RULES: Readonly<Record<Operation, OperationResultRule>> = {
    approve: {
        allowedStatuses: APPROVAL_OUTCOME_STATUSES,
        requireCommitStatuses: APPROVE_COMMIT_REQUIRED,
        allowsCommit: true,
        forbiddenAbortReasons: APPROVAL_FORBIDDEN_ABORT_REASONS,
        requiredReasonByStatus: {
            REPAIR_FAILED: APPROVE_REPAIR_FAILED_REASONS,
            FALLBACK_TO_PENDING: APPROVE_FALLBACK_REASONS,
        },
    },
    'ai-fix': AI_FIX_RULE,
    rebase: AI_FIX_RULE,
    'candidate-finalize': AI_FIX_RULE,
    audit: AI_FIX_RULE,
    'audit-finalize': AI_FIX_RULE,
    comments: SYNC_WRITE_RULE,
    'comments-batch': SYNC_WRITE_RULE,
    'comment-status': SYNC_WRITE_RULE,
    takeover: SYNC_WRITE_RULE,
    resume: SYNC_WRITE_RULE,
    'finding-decision': SYNC_WRITE_RULE,
    'reviewers-init': SYNC_WRITE_RULE,
    'audit-self-test': {
        allowedStatuses: SELF_TEST_OUTCOME_STATUSES,
        requireCommitStatuses: NO_COMMIT_REQUIRED,
        allowsCommit: false,
    },
    'recovery-clear': CONTROL_NO_COMMIT_RULE,
    'audit-release': CONTROL_NO_COMMIT_RULE,
    sync: CONTROL_NO_COMMIT_RULE,
};

/**
 * 校验节点上报的 ManagedResult 是否符合指定 operation 的终态枚举、提交版本与远端交付义务。
 * 故意保留对象上的未知扩展字段，避免相邻版本滚动升级时误拒新字段。
 */
export function validateManagedResult(operation: Operation, value: unknown): ManagedResult {
    const rule = OPERATION_RESULT_RULES[operation];
    if (!rule) {
        throw new ProtocolError('bad_request', `不支持的操作类型：operation=${String(operation)}`);
    }

    const result = record(value, 'result');
    const outcome = record(result.outcome, 'outcome');
    const status = textValue(outcome.status, 'outcome.status', 80);
    if (!rule.allowedStatuses.has(status)) {
        throw new ProtocolError('bad_request', `操作 ${operation} 不允许上报结果状态：${status}`);
    }

    if (status === 'ABORTED' && rule.forbiddenAbortReasons && outcome.reason !== undefined) {
        if (typeof outcome.reason !== 'string') {
            throw new ProtocolError('bad_request', '无效协议字段：outcome.reason');
        }
        if (rule.forbiddenAbortReasons.has(outcome.reason)) {
            throw new ProtocolError(
                'bad_request',
                `操作 ${operation} 的 ABORTED 不允许携带跨协议原因：${outcome.reason}`,
            );
        }
    }

    const expectedReasons = rule.requiredReasonByStatus?.[status];
    if (expectedReasons) {
        if (typeof outcome.reason !== 'string' || !expectedReasons.has(outcome.reason)) {
            throw new ProtocolError(
                'bad_request',
                `操作 ${operation} 的 ${status} 原因必须为 ${[...expectedReasons].join(' / ')}`,
            );
        }
    }

    const outcomeCommit =
        outcome.commitRevision === undefined || outcome.commitRevision === null
            ? null
            : textValue(outcome.commitRevision, 'outcome.commitRevision', 200);

    const delivery = record(result.delivery, 'delivery');
    const deliveryState =
        typeof delivery.state === 'string' && DELIVERY_STATES.has(delivery.state)
            ? (delivery.state as ManagedResult['delivery']['state'])
            : (() => {
                  throw new ProtocolError('bad_request', '交付状态无效');
              })();

    const deliveryCommit =
        delivery.commitRevision === undefined
            ? null
            : textValue(delivery.commitRevision, 'delivery.commitRevision', 200);

    if (
        delivery.reason !== undefined &&
        (typeof delivery.reason !== 'string' || delivery.reason.length > 4000)
    ) {
        throw new ProtocolError('bad_request', '无效协议字段：delivery.reason');
    }

    if (!rule.allowsCommit) {
        if (outcomeCommit !== null || deliveryCommit !== null) {
            throw new ProtocolError(
                'bad_request',
                `无提交操作 ${operation} 不允许携带 commitRevision`,
            );
        }
        const allowedDelivery =
            status === 'RECOVERY_REQUIRED'
                ? deliveryState === 'not_required' || deliveryState === 'unknown'
                : deliveryState === 'not_required';
        if (!allowedDelivery) {
            throw new ProtocolError(
                'bad_request',
                `无提交操作 ${operation} 不允许上报交付状态：${deliveryState}`,
            );
        }
        return result as unknown as ManagedResult;
    }

    if (rule.requireCommitStatuses.has(status) && outcomeCommit === null) {
        throw new ProtocolError(
            'bad_request',
            `操作 ${operation} 的 ${status} 结果必须包含非空 outcome.commitRevision`,
        );
    }

    // 凡存在业务提交或规范要求提交的状态，首份结果即强制绑定远端交付义务，禁止以 not_required 提前解除阻塞。
    const hasCommitObligation =
        outcomeCommit !== null || deliveryCommit !== null || rule.requireCommitStatuses.has(status);
    if (hasCommitObligation && deliveryState === 'not_required') {
        throw new ProtocolError(
            'bad_request',
            '包含业务提交的结果必须声明远端交付状态，不能为 not_required',
        );
    }

    if (deliveryState === 'delivered' && deliveryCommit === null) {
        throw new ProtocolError(
            'bad_request',
            '交付状态为 delivered 时必须提供非空 delivery.commitRevision',
        );
    }

    if (outcomeCommit !== null && deliveryCommit !== null && outcomeCommit !== deliveryCommit) {
        throw new ProtocolError(
            'bad_request',
            'delivery.commitRevision 与 outcome.commitRevision 不一致',
        );
    }

    return result as unknown as ManagedResult;
}
