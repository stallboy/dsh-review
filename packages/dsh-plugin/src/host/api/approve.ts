/**
 * 审批交付写接口处理器（AC-APPROVE-01）：
 * 直接复用 `approval/preconditions.ts` 的唯一前置校验入口（validateApprovalPreconditions），
 * 仅做入参解析、HTTP 错误码映射与异步批准事务作业调度。
 */

import {
    validateApprovalPreconditions,
    type ApprovalDeps,
    type ApproveInput,
} from '../approval/preconditions.js';
import { runApprovalTransaction } from '../approval/transaction.js';
import { normalizeCommitDetail } from '../domain/commit-message.js';
import { ApiError, type ApprovalOutcome, type WaivedDecision } from '../domain/types.js';
import {
    currentTrustedActor,
    guardFrom,
    readJson,
    requireSelectionFrom,
    sendJson,
    sharedSourceFor,
    stringField,
    type ApiHost,
    type ApiRequest,
    type ApiResponse,
} from './context.js';

function mapPreconditionAbortToApiError(
    outcome: Extract<ApprovalOutcome, { status: 'ABORTED' }>,
): ApiError {
    if (outcome.reason === 'DECISIONS_UNCONFIRMED') {
        return new ApiError(422, 'bad_request', outcome.message);
    }
    if (outcome.reason === 'UNRESOLVED_COMMENTS') {
        return new ApiError(409, 'conflict', outcome.message, {
            reason: 'UNRESOLVED_COMMENTS',
            unresolvedCommentIds: outcome.detail
                ? outcome.detail
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean)
                : [],
        });
    }
    if (outcome.reason === 'DUPLICATE_CANDIDATE') {
        return new ApiError(409, 'conflict', outcome.message, {
            ...(outcome.duplicateOf ? { duplicateOf: outcome.duplicateOf } : {}),
        });
    }
    if (
        outcome.reason === 'CONCURRENCY_MISMATCH' &&
        outcome.message.startsWith('仅当前共享负责人')
    ) {
        return new ApiError(403, 'forbidden', outcome.message);
    }
    return new ApiError(409, 'conflict', outcome.message);
}

/** POST /approve — 统一 {id, ...guard, optionId, patchId, confirmedDecisions?, waivedDecisions?, acknowledgeUnresolvedComments?, commitMessage?, commitDetail?}。 */
export async function handleApprove(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    const selection = requireSelectionFrom(body);

    if (
        body['commitDetail'] !== undefined &&
        normalizeCommitDetail(body['commitDetail']) === undefined
    ) {
        throw new ApiError(422, 'bad_request', 'commitDetail 只能是 simple 或 detailed');
    }
    const commitDetail = normalizeCommitDetail(body['commitDetail']);

    const confirmedDecisions =
        body['confirmedDecisions'] === undefined
            ? []
            : Array.isArray(body['confirmedDecisions']) &&
                body['confirmedDecisions'].every((v) => typeof v === 'string')
              ? (body['confirmedDecisions'] as string[])
              : (() => {
                    throw new ApiError(422, 'bad_request', 'confirmedDecisions 必须是字符串数组');
                })();

    const waivedDecisions: WaivedDecision[] =
        body['waivedDecisions'] === undefined
            ? []
            : Array.isArray(body['waivedDecisions'])
              ? (body['waivedDecisions'] as unknown[]).map((item) => {
                    if (!item || typeof item !== 'object' || Array.isArray(item)) {
                        throw new ApiError(422, 'bad_request', 'waivedDecisions 项必须是对象');
                    }
                    const entry = item as Record<string, unknown>;
                    return { id: stringField(entry, 'id'), reason: stringField(entry, 'reason') };
                })
              : (() => {
                    throw new ApiError(422, 'bad_request', 'waivedDecisions 必须是数组');
                })();

    const commitMessage =
        body['commitMessage'] === undefined
            ? undefined
            : typeof body['commitMessage'] === 'string'
              ? body['commitMessage']
              : (() => {
                    throw new ApiError(422, 'bad_request', 'commitMessage 必须是字符串');
                })();

    const acknowledgeUnresolvedComments =
        body['acknowledgeUnresolvedComments'] === undefined
            ? undefined
            : typeof body['acknowledgeUnresolvedComments'] === 'boolean'
              ? body['acknowledgeUnresolvedComments']
              : (() => {
                    throw new ApiError(
                        422,
                        'bad_request',
                        'acknowledgeUnresolvedComments 必须是布尔值',
                    );
                })();

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);

    const approveInput: ApproveInput = {
        id,
        guard,
        optionId: selection.optionId,
        patchId: selection.patchId,
        confirmedDecisions,
        waivedDecisions,
        ...(acknowledgeUnresolvedComments !== undefined ? { acknowledgeUnresolvedComments } : {}),
        ...(commitMessage !== undefined ? { commitMessage } : {}),
        ...(commitDetail ? { commitDetail } : {}),
        actor,
    };

    const precheckDeps: ApprovalDeps = {
        store: runtime.store,
        vcs: runtime.vcs,
        settings: host.currentSettings(),
        jobId: 'precheck',
        log: () => undefined,
        sharedSource: async () => source,
    };
    const prechecked = await validateApprovalPreconditions(precheckDeps, approveInput);
    let resolvedSelection = selection;
    if ('status' in prechecked) {
        if (prechecked.status === 'ABORTED') {
            // COMMIT_MESSAGE_MISMATCH 契约要求通过异步作业返回 ABORTED/COMMIT_MESSAGE_MISMATCH，而非同步 409。
            if (prechecked.reason !== 'COMMIT_MESSAGE_MISMATCH') {
                throw mapPreconditionAbortToApiError(prechecked);
            }
        } else {
            throw new ApiError(409, 'conflict', prechecked.message);
        }
    } else {
        resolvedSelection = {
            optionId: prechecked.option.id,
            patchId: prechecked.patchEntry.id,
        };
    }

    const isManaged = Boolean(currentTrustedActor()?.commandId);
    const job = host.jobManager.start('approve', async (ctx) => {
        return host.withWriteLock(runtime.root, async () => {
            const existingBlocker = host.recoveryStore.blockerFor(runtime.root);
            if (existingBlocker) {
                const reason:
                    | 'COMMIT_OUTCOME_UNKNOWN'
                    | 'SYNC_STATE_UNKNOWN'
                    | 'RESTORE_INCOMPLETE' =
                    existingBlocker.reason === 'COMMIT_OUTCOME_UNKNOWN' ||
                    existingBlocker.reason === 'SYNC_STATE_UNKNOWN' ||
                    existingBlocker.reason === 'RESTORE_INCOMPLETE'
                        ? existingBlocker.reason
                        : 'COMMIT_OUTCOME_UNKNOWN';
                return {
                    jobId: ctx.id,
                    status: 'RECOVERY_REQUIRED' as const,
                    reason,
                    detail: existingBlocker.detail,
                    message: `操作需要人工恢复后才能继续：${existingBlocker.detail}`,
                };
            }
            try {
                host.ensureNoAuditRunning(runtime.root);
            } catch (error) {
                return {
                    jobId: ctx.id,
                    status: 'ABORTED' as const,
                    reason: 'STATE_CONFLICT' as const,
                    message: error instanceof Error ? error.message : String(error),
                };
            }
            return runApprovalTransaction(
                {
                    store: runtime.store,
                    vcs: runtime.vcs,
                    settings: host.currentSettings(),
                    jobId: ctx.id,
                    log: ctx.log,
                    debugLog: ctx.debug,
                    onStage: ctx.setStage,
                    sharedSource: () => sharedSourceFor(runtime),
                    signal: ctx.signal,
                    ...(host.deps.resolveCredential
                        ? { resolveCredential: host.deps.resolveCredential }
                        : {}),
                    ...(host.deps.auditStageGates ? { runGates: host.deps.auditStageGates } : {}),
                    ...(host.deps.runModeC ? { runModeC: host.deps.runModeC } : {}),
                    isManaged,
                    recoveryStore: host.recoveryStore,
                },
                {
                    ...approveInput,
                    optionId: resolvedSelection.optionId,
                    patchId: resolvedSelection.patchId,
                },
            );
        });
    });

    sendJson(res, 202, { jobId: job.id, job });
}
