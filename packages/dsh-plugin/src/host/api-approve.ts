/**
 * 审批交付写接口处理器（AC-APPROVE-01）：
 * 校验审批前置条件（并发守卫、状态、封禁、负向记忆、人工判断覆盖）并启动异步批准事务作业。
 */

import { blockingUnresolvedCommentsForOption } from '@dsh-review/protocol';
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
} from './api-context.js';
import { assertOwner } from './api-sync-writers.js';
import { runApprovalTransaction, validateHumanDecisionsCoverage } from './approval.js';
import { normalizeCommitDetail } from './domain/commit-message.js';
import { isPatchBanned, isPaused, requireExplicitSelection } from './domain/issue-review.js';
import { ApiError, type WaivedDecision } from './domain/types.js';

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
    const detail = await runtime.store.get(id, null, source, undefined, selection);
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    const meta = detail.candidate.meta;

    runtime.store.checkGuard(meta, guard);
    assertOwner(meta.owner, actor, '批准并交付');
    if (meta.status !== 'open') {
        throw new ApiError(409, 'conflict', `仅 open 状态允许批准（当前为 ${meta.status}）`);
    }
    if (isPaused(meta)) {
        throw new ApiError(
            409,
            'conflict',
            '问题当前处于延期（defer）暂停态，请先执行 resume_review',
        );
    }
    const { option, patch } = requireExplicitSelection(meta, selection);
    if (isPatchBanned(meta, option.id, patch.id)) {
        throw new ApiError(
            409,
            'conflict',
            `方案 ${option.id} 的补丁 #${String(patch.id)} 曾验证失败已被永久封禁，禁止直接批准`,
        );
    }
    const blockingComments = blockingUnresolvedCommentsForOption(meta, option.id);
    if (blockingComments.length > 0 && acknowledgeUnresolvedComments !== true) {
        throw new ApiError(
            409,
            'conflict',
            `存在 ${String(blockingComments.length)} 条未解决评论，请先处理或显式确认跳过（acknowledgeUnresolvedComments: true）`,
            {
                reason: 'UNRESOLVED_COMMENTS',
                unresolvedCommentIds: blockingComments.map((c) => c.id),
            },
        );
    }

    const duplicate = await runtime.store.findDuplicateForCandidate(
        detail.candidate,
        source,
        source,
    );
    if (duplicate) {
        throw new ApiError(
            409,
            'conflict',
            `命中负向记忆重复指纹（${duplicate.candidateId}：${duplicate.reason}）`,
            {
                duplicateOf: duplicate.candidateId,
            },
        );
    }

    const decisionError = validateHumanDecisionsCoverage(meta, confirmedDecisions, waivedDecisions);
    if (decisionError) {
        throw new ApiError(422, 'bad_request', decisionError);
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
                    id,
                    guard,
                    optionId: option.id,
                    patchId: patch.id,
                    confirmedDecisions,
                    waivedDecisions,
                    ...(acknowledgeUnresolvedComments !== undefined
                        ? { acknowledgeUnresolvedComments }
                        : {}),
                    ...(commitMessage !== undefined ? { commitMessage } : {}),
                    ...(commitDetail ? { commitDetail } : {}),
                    actor,
                },
            );
        });
    });

    sendJson(res, 202, { jobId: job.id, job });
}
