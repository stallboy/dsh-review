/**
 * 同步写接口处理器（AC-RECOVERY-01 / G8）：
 * - `handleComment` 统一委派批量评论构建与写路径，消除重复逻辑；
 * - 全部写操作传入已加载 `detail` 消除双倍全仓 `findDuplicateFindingIdDirs` 扫描；
 * - 修复 `handleSync` 执行异常时被 `finally` 错误关闭写入窗口而非转入 `RECOVERY_REQUIRED` 的缺陷。
 */

import { commitWithThreeBranchRecovery } from '../domain/commit-recovery.js';
import { buildFindingView, parseDecisionRequest } from '../domain/issue-review.js';
import { anchorFromPatch } from '../domain/patch.js';
import {
    ApiError,
    type CommentAnchor,
    type CommentSide,
    type CommentStatus,
    type ConcurrencyGuard,
    type IssueSelection,
    type ReviewCandidate,
} from '../domain/types.js';
import { auditFiles } from '../store/audit-files.js';
import type { AddCommentInput, CandidateDetail } from '../store/index.js';
import type { SharedCandidateSource } from '../store/shared-facts.js';
import { gitBlobHash } from '../vcs/index.js';
import {
    guardFrom,
    isAnchor,
    numberField,
    readJson,
    selectionFrom,
    sendJson,
    sharedSourceFor,
    stringField,
    type ApiHost,
    type ApiRequest,
    type ApiResponse,
    type Runtime,
} from './context.js';

export function assertOwner(metaOwner: string, actor: string, actionLabel: string): void {
    if (metaOwner !== actor) {
        throw new ApiError(
            403,
            'forbidden',
            `仅当前共享负责人 ${metaOwner} 可执行${actionLabel}（当前操作者：${actor}）`,
        );
    }
}

async function readSharedBackupText(
    runtime: Runtime,
    candidate: ReviewCandidate,
    source?: SharedCandidateSource,
): Promise<string> {
    if (source) {
        const shared = await source.readReviewText(candidate.month, candidate.slug);
        if (shared !== null) return shared;
    }
    const relReview = `.ai-review/${candidate.id}/review.md`;
    const readRes = await auditFiles(runtime.root, { op: 'read', paths: [relReview] });
    if (!readRes.bytes) throw new ApiError(404, 'not_found', `问题记录不存在：${relReview}`);
    return readRes.bytes.toString('utf8');
}

function parseCommentLine(raw: unknown): number {
    if (raw === undefined) return 0;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
        throw new ApiError(422, 'bad_request', '评论 line 必须是非负整数');
    }
    return raw;
}

async function commitSingleReviewWithRecovery(
    host: ApiHost,
    runtime: Runtime,
    candidate: ReviewCandidate,
    backupText: string,
    commitMessage: string,
): Promise<string> {
    const relReview = `.ai-review/${candidate.id}/review.md`;
    const readRes = await auditFiles(runtime.root, { op: 'read', paths: [relReview] });
    if (!readRes.bytes) throw new ApiError(404, 'not_found', `问题记录不存在：${relReview}`);
    const expectedBlob = gitBlobHash(readRes.bytes);
    await host.recoveryStore.beginWriteWindow(runtime.root, {
        kind: 'commit',
        reason: 'SINGLE_REVIEW_COMMIT',
        detail: commitMessage,
        candidateId: candidate.id,
    });
    let outcome: Awaited<ReturnType<typeof commitWithThreeBranchRecovery>>;
    try {
        outcome = await commitWithThreeBranchRecovery({
            vcs: runtime.vcs,
            probePaths: [relReview],
            commitInput: {
                message: commitMessage,
                paths: [relReview],
                verifyEntries: [{ path: relReview, blobHash: expectedBlob }],
            },
            verifyOnProbeChange: async (probeAfter) => {
                const committedText = await runtime.vcs
                    .readFileAt(probeAfter, relReview)
                    .catch(() => null);
                return committedText !== null && gitBlobHash(committedText) === expectedBlob;
            },
            restoreOnProvenNotCommitted: async () => {
                await auditFiles(runtime.root, {
                    op: 'write',
                    paths: [relReview],
                    text: backupText,
                });
            },
            recoveryStore: host.recoveryStore,
            recoveryContext: { repoRoot: runtime.root, kind: 'commit', candidateId: candidate.id },
        });
    } finally {
        await host.recoveryStore.finishWriteWindow(runtime.root).catch(() => undefined);
    }

    if (outcome.status === 'committed') return outcome.commitRevision;
    if (outcome.status === 'recovery_required') {
        throw new ApiError(
            409,
            'conflict',
            `提交结果不明或恢复不完整，现场保留待人工核对：${outcome.detail}`,
            {
                status: 'RECOVERY_REQUIRED',
                reason: outcome.reason,
                detail: outcome.detail,
            },
        );
    }
    throw new ApiError(409, 'conflict', `提交 .ai-review 失败并已还原：${outcome.errorOutput}`);
}

async function resolveAnchorForInlineComment(
    runtime: Runtime,
    patchText: string,
    baseRevision: string,
    file: string,
    line: number,
    side: CommentSide,
    providedAnchor?: CommentAnchor,
): Promise<CommentAnchor | undefined> {
    if (providedAnchor) return providedAnchor;
    const fromPatch = anchorFromPatch(patchText, file, line, side);
    if (fromPatch && fromPatch.snippet.trim().length > 0) return fromPatch;
    if (side === 'LEFT' && baseRevision) {
        const baseText = await runtime.vcs.readFileAt(baseRevision, file).catch(() => null);
        if (baseText !== null) {
            const lines = baseText.replace(/\r\n/g, '\n').split('\n');
            const snippet = lines[line - 1];
            if (snippet && snippet.trim().length > 0) {
                return {
                    snippet,
                    ...(line > 1 && lines[line - 2] !== undefined
                        ? { before: lines[line - 2] }
                        : {}),
                    ...(lines[line] !== undefined ? { after: lines[line] } : {}),
                };
            }
        }
    }
    return undefined;
}

async function buildCommentInputs(params: {
    runtime: Runtime;
    id: string;
    actor: string;
    detail: CandidateDetail;
    rawItems: readonly Record<string, unknown>[];
    fallbackSelection?: IssueSelection;
    source?: SharedCandidateSource;
}): Promise<AddCommentInput[]> {
    const { runtime, id, actor, detail, rawItems, fallbackSelection, source } = params;
    const patchTextCache = new Map<string, string>();
    const inputs: AddCommentInput[] = [];

    for (const item of rawItems) {
        const content = stringField(item, 'content').trim();
        if (!content) throw new ApiError(422, 'bad_request', '评论内容不能为空');
        const file = stringField(item, 'file').trim();
        const line = parseCommentLine(item['line']);
        if (!file && line > 0) {
            throw new ApiError(422, 'bad_request', '总体评论的 line 必须为 0');
        }
        if (file && line <= 0) {
            throw new ApiError(422, 'bad_request', '行内评论必须提供正整数 line');
        }
        const rawSide = stringField(item, 'side').trim();
        const side = rawSide ? (rawSide as CommentSide) : undefined;
        const rawRevision =
            item['revision'] === undefined ? undefined : numberField(item, 'revision');
        const isGeneral = file === '' && line === 0;
        const itemSelection = isGeneral
            ? selectionFrom(item)
            : (selectionFrom(item) ?? fallbackSelection);
        const providedAnchor =
            item['anchor'] === undefined
                ? undefined
                : isAnchor(item['anchor'])
                  ? item['anchor']
                  : (() => {
                        throw new ApiError(422, 'bad_request', 'anchor 格式无效');
                    })();

        let anchor = providedAnchor;
        if (!isGeneral && (side === 'LEFT' || side === 'RIGHT') && itemSelection) {
            const patchEntry = detail.candidate.meta.patches.find(
                (p) => p.id === itemSelection.patchId && p.optionId === itemSelection.optionId,
            );
            if (patchEntry) {
                let patchText = patchTextCache.get(patchEntry.patch);
                if (patchText === undefined) {
                    patchText = await runtime.store
                        .readPatch(id, patchEntry.patch, source)
                        .catch(() => '');
                    patchTextCache.set(patchEntry.patch, patchText);
                }
                anchor = await resolveAnchorForInlineComment(
                    runtime,
                    patchText,
                    patchEntry.baseRevision,
                    file,
                    line,
                    side,
                    providedAnchor,
                );
            }
        }

        inputs.push({
            author: actor,
            content,
            ...(rawRevision !== undefined ? { revision: rawRevision } : {}),
            ...(itemSelection
                ? { optionId: itemSelection.optionId, patchId: itemSelection.patchId }
                : {}),
            ...(file ? { file } : {}),
            ...(line > 0 ? { line } : {}),
            ...(side ? { side } : {}),
            ...(anchor ? { anchor } : {}),
        });
    }
    return inputs;
}

async function loadAndCheckWritableCandidate(
    runtime: Runtime,
    id: string,
    guard: ConcurrencyGuard,
    source?: SharedCandidateSource,
): Promise<CandidateDetail> {
    const detail = await runtime.store.get(id, null, source);
    if (detail.candidate.parseError) {
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    }
    runtime.store.checkGuard(detail.candidate.meta, guard);
    return detail;
}

export async function handleComment(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    if (body['autoFix'] === true) {
        throw new ApiError(
            422,
            'bad_request',
            'comments 不支持 autoFix，请先提交评论，再单独发起 ai-fix',
        );
    }

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await loadAndCheckWritableCandidate(runtime, id, guard, source);
    // G8 / AC-API-01：意见评论对所有已认证评审用户开放（记录真实 author: actor），处理与状态流转仅限当前 Owner。
    const inputs = await buildCommentInputs({
        runtime,
        id,
        actor,
        detail,
        rawItems: [body],
        source,
    });

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const { candidate: updated, added } = await runtime.store.addCommentsBatch(
        id,
        guard,
        inputs,
        source,
        new Date(),
        detail,
    );
    const comment = added[0];
    if (!comment) throw new Error('新增审核意见失败：未生成意见记录');
    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 新增审核意见 ${comment.id} [skip ci]`,
    );

    sendJson(res, 200, {
        candidate: updated,
        comment,
        commit: { success: true, commitRevision },
    });
}

export async function handleCommentsBatch(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    if (!Array.isArray(body['comments']) || body['comments'].length === 0) {
        throw new ApiError(400, 'bad_request', 'comments 必须是非空数组');
    }
    if (body['autoFix'] === true) {
        throw new ApiError(
            422,
            'bad_request',
            'comments-batch 不支持 autoFix，请先提交评论，再单独发起 ai-fix',
        );
    }
    const topSelection = selectionFrom(body);
    const rawItems: Record<string, unknown>[] = [];
    for (const rawItem of body['comments']) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
            throw new ApiError(422, 'bad_request', 'comments 数组元素必须是对象');
        }
        rawItems.push(rawItem as Record<string, unknown>);
    }

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await loadAndCheckWritableCandidate(runtime, id, guard, source);
    // G8 / AC-API-01：意见评论对所有已认证评审用户开放（记录真实 author: actor），处理与状态流转仅限当前 Owner。
    const inputs = await buildCommentInputs({
        runtime,
        id,
        actor,
        detail,
        rawItems,
        ...(topSelection ? { fallbackSelection: topSelection } : {}),
        source,
    });

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const { candidate: updated, added } = await runtime.store.addCommentsBatch(
        id,
        guard,
        inputs,
        source,
        new Date(),
        detail,
    );
    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 批量新增 ${String(added.length)} 条审核意见 [skip ci]`,
    );

    sendJson(res, 200, {
        candidate: updated,
        comments: added,
        commit: { success: true, commitRevision },
    });
}

export async function handleCommentStatus(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    const commentId = stringField(body, 'commentId').trim();
    const status = stringField(body, 'status').trim() as CommentStatus;
    if (!commentId || !['unresolved', 'partial', 'resolved'].includes(status)) {
        throw new ApiError(
            422,
            'bad_request',
            '必须提供合法的 commentId 与 status（unresolved / partial / resolved）',
        );
    }

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await loadAndCheckWritableCandidate(runtime, id, guard, source);
    assertOwner(detail.candidate.meta.owner, actor, '修改评论状态');

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const updated = await runtime.store.setCommentStatus(
        id,
        guard,
        commentId,
        status,
        source,
        new Date(),
        detail,
    );
    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 更新评论 ${commentId} 状态为 ${status} [skip ci]`,
    );

    sendJson(res, 200, { candidate: updated, commit: { success: true, commitRevision } });
}

export async function handleTakeover(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const requestedOwner = stringField(body, 'owner').trim();
    const targetOwner = requestedOwner || actor;
    const source = await sharedSourceFor(runtime);
    const detail = await loadAndCheckWritableCandidate(runtime, id, guard, source);
    if (detail.candidate.meta.status === 'closed') {
        throw new ApiError(409, 'conflict', '已关闭的问题不能变更负责人');
    }
    const currentOwner = detail.candidate.meta.owner;
    if (actor !== currentOwner && targetOwner !== actor) {
        throw new ApiError(
            403,
            'forbidden',
            `仅当前共享负责人 ${currentOwner} 可将问题派发给其他成员（非负责人仅可接管给自己，当前操作者：${actor}）`,
        );
    }
    if (targetOwner === currentOwner) {
        throw new ApiError(422, 'bad_request', `问题当前负责人已是 ${currentOwner}，无需重复变更`);
    }

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const updated = await runtime.store.takeover(
        id,
        guard,
        targetOwner,
        source,
        new Date(),
        detail,
    );
    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 负责人变更为 ${targetOwner} [skip ci]`,
    );

    sendJson(res, 200, { candidate: updated, commit: { success: true, commitRevision } });
}

export async function handleFindingDecision(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    const decisionRequest = parseDecisionRequest(body);

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await loadAndCheckWritableCandidate(runtime, id, guard, source);
    assertOwner(detail.candidate.meta.owner, actor, `执行人工处置（${decisionRequest.action}）`);

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const updated = await runtime.store.applyDecision(
        id,
        guard,
        decisionRequest,
        actor,
        source,
        new Date(),
        detail,
    );
    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 人工处置 ${decisionRequest.action} [skip ci]`,
    );

    sendJson(res, 200, { candidate: updated, finding: buildFindingView(updated), commitRevision });
}

export async function handleSync(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const runtime = await host.runtimeFor(url);
    await host.recoveryStore.beginWriteWindow(runtime.root, {
        kind: 'sync',
        reason: 'SYNC_STATE_UNKNOWN',
        detail: '同步远端基线',
    });

    let result: Awaited<ReturnType<typeof runtime.vcs.syncAndGetLatestBase>>;
    try {
        result = await runtime.vcs.syncAndGetLatestBase();
    } catch (error) {
        const detail = `同步远端基线时发生未预期异常：${error instanceof Error ? error.message : String(error)}`;
        await host.recoveryStore
            .markRecoveryRequired(runtime.root, {
                kind: 'sync',
                reason: 'SYNC_STATE_UNKNOWN',
                detail,
            })
            .catch(() => undefined);
        throw new ApiError(409, 'conflict', `同步后仓库状态不明，请人工核查：${detail}`, {
            status: 'RECOVERY_REQUIRED',
            reason: 'SYNC_STATE_UNKNOWN',
            detail,
        });
    }

    if (result.uncertain) {
        await host.recoveryStore.markRecoveryRequired(runtime.root, {
            kind: 'sync',
            reason: 'SYNC_STATE_UNKNOWN',
            detail: result.message,
        });
        throw new ApiError(409, 'conflict', `同步后仓库状态不明，请人工核查：${result.message}`, {
            status: 'RECOVERY_REQUIRED',
            reason: 'SYNC_STATE_UNKNOWN',
            detail: result.message,
        });
    }

    await host.recoveryStore.finishWriteWindow(runtime.root);
    sendJson(res, 200, result);
}
