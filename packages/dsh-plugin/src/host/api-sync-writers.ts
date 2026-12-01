/**
 * 同步写接口处理器：
 * 承载设置、reviewers.yml 初始化、评论/状态/接手/恢复/人工处置与工作区同步，
 * 以及共享的三分支提交恢复与负责人/行号校验原语。
 */

import { existsSync } from 'node:fs';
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
} from './api-context.js';
import { auditFiles } from './audit-files.js';
import { commitWithThreeBranchRecovery } from './commit-recovery.js';
import { buildFindingView, parseDecisionRequest } from './issue-review.js';
import { anchorFromPatch } from './patch.js';
import { loadReviewers, reviewersPath, serializeInitialReviewers } from './reviewers.js';
import { validateSettings } from './settings.js';
import type { SharedCandidateSource } from './shared-facts.js';
import type { AddCommentInput } from './store.js';
import { gitBlobHash } from './vcs.js';
import {
    ApiError,
    type CommentAnchor,
    type CommentSide,
    type CommentStatus,
    type JobRecord,
    type ReviewCandidate,
} from './types.js';

export function assertOwner(metaOwner: string, actor: string, actionLabel: string): void {
    if (metaOwner !== actor) {
        throw new ApiError(
            403,
            'forbidden',
            `仅当前共享负责人 ${metaOwner} 可执行${actionLabel}（当前操作者：${actor}）`,
        );
    }
}

/** 优先从共享快照读取恢复备份文本，避免未提交草稿覆盖共享备份；仅在非共享场景下经 auditFiles 读取。 */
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

/** 解析并严格校验评论行号：非法类型、小数或负数返回 422。 */
function parseCommentLine(raw: unknown): number {
    if (raw === undefined) return 0;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
        throw new ApiError(422, 'bad_request', '评论 line 必须是非负整数');
    }
    return raw;
}

/** 同步写操作统一三分支提交恢复（含崩溃重启写入窗口保护，遵循 AC-RECOVERY-01）。 */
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
    let outcome;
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

export async function handlePutSettings(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
): Promise<void> {
    const body = await readJson(req);
    const saved = await host.deps.saveSettings({ ...host.currentSettings(), ...body });
    host.updateSettings(saved);
    const validation = await validateSettings(saved);
    sendJson(res, 200, { settings: saved, validation });
}

/** POST /reviewers/init — 工作区干净且 reviewers.yml 不存在时初始化并原子提交。 */
export async function handleReviewersInit(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const requestedOwner = stringField(body, 'defaultOwner').trim() || actor;
    if (!requestedOwner) {
        throw new ApiError(
            422,
            'bad_request',
            '无法确定默认负责人，请传入非空 defaultOwner 或先配置 owner',
        );
    }

    const source = await sharedSourceFor(runtime);
    const sharedText = source ? await source.readReviewersText().catch(() => null) : null;
    const diskPath = reviewersPath(runtime.root);
    if (sharedText !== null || existsSync(diskPath)) {
        throw new ApiError(409, 'conflict', '.ai-review/reviewers.yml 已存在，不能重复初始化');
    }

    const clean = await runtime.vcs.ensureCleanWorkspace();
    if (!clean.clean) {
        throw new ApiError(
            409,
            'conflict',
            `初始化 reviewers.yml 前业务工作区必须干净：${clean.message}`,
        );
    }

    const content = serializeInitialReviewers(requestedOwner);
    const relPath = '.ai-review/reviewers.yml';
    await auditFiles(runtime.root, {
        op: 'write',
        paths: [relPath],
        text: content,
        createOnly: true,
    });

    const expectedBlob = gitBlobHash(Buffer.from(content, 'utf8'));
    await host.recoveryStore.beginWriteWindow(runtime.root, {
        kind: 'commit',
        reason: 'REVIEWERS_INIT_COMMIT',
        detail: '初始化 reviewers.yml',
    });
    let commitOutcome;
    try {
        commitOutcome = await commitWithThreeBranchRecovery({
            vcs: runtime.vcs,
            probePaths: [relPath],
            commitInput: {
                message: `review: 初始化 reviewers.yml（default_owner: ${requestedOwner}） [skip ci]`,
                paths: [relPath],
                verifyEntries: [{ path: relPath, blobHash: expectedBlob }],
            },
            verifyOnProbeChange: async (probeAfter) => {
                const committedText = await runtime.vcs
                    .readFileAt(probeAfter, relPath)
                    .catch(() => null);
                return committedText !== null && gitBlobHash(committedText) === expectedBlob;
            },
            restoreOnProvenNotCommitted: async () => {
                await auditFiles(runtime.root, { op: 'remove', paths: [relPath] });
            },
            recoveryStore: host.recoveryStore,
            recoveryContext: { repoRoot: runtime.root, kind: 'commit' },
        });
    } finally {
        await host.recoveryStore.finishWriteWindow(runtime.root).catch(() => undefined);
    }

    if (commitOutcome.status === 'recovery_required') {
        throw new ApiError(
            409,
            'conflict',
            `提交 reviewers.yml 结果不明，现场保留：${commitOutcome.detail}`,
            {
                status: 'RECOVERY_REQUIRED',
                reason: commitOutcome.reason,
                detail: commitOutcome.detail,
            },
        );
    }
    if (commitOutcome.status === 'failed_restored') {
        throw new ApiError(
            409,
            'conflict',
            `提交 reviewers.yml 失败：${commitOutcome.errorOutput}`,
        );
    }

    const commitRevision = commitOutcome.commitRevision;
    const config = await loadReviewers(runtime.root);
    sendJson(res, 200, { config, commitRevision });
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
    const content = stringField(body, 'content').trim();
    if (!content) throw new ApiError(422, 'bad_request', '评论内容不能为空');

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await runtime.store.get(id, null, source);
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, '提交审核意见');

    const file = stringField(body, 'file').trim();
    const line = parseCommentLine(body['line']);
    if (!file && line > 0) {
        throw new ApiError(422, 'bad_request', '总体评论的 line 必须为 0');
    }
    if (file && line <= 0) {
        throw new ApiError(422, 'bad_request', '行内评论必须提供正整数 line');
    }
    const rawSide = stringField(body, 'side').trim();
    const side = rawSide ? (rawSide as CommentSide) : undefined;
    const rawRevision = body['revision'] === undefined ? undefined : numberField(body, 'revision');
    const selection = selectionFrom(body);
    const providedAnchor =
        body['anchor'] === undefined
            ? undefined
            : isAnchor(body['anchor'])
              ? body['anchor']
              : (() => {
                    throw new ApiError(422, 'bad_request', 'anchor 格式无效');
                })();

    let anchor = providedAnchor;
    if (file && line > 0 && (side === 'LEFT' || side === 'RIGHT') && selection) {
        const patchEntry = detail.candidate.meta.patches.find(
            (p) => p.id === selection.patchId && p.optionId === selection.optionId,
        );
        if (patchEntry) {
            const patchText = await runtime.store
                .readPatch(id, patchEntry.patch, source)
                .catch(() => '');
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

    const isGeneral = !file && line === 0;
    // 总体评论启用 autoFix 时允许在请求顶层指定目标方案（仅用于触发修订，不绑定到总体评论本身）。
    const commentSelection = isGeneral && body['autoFix'] === true ? undefined : selection;
    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const { candidate: updated, comment } = await runtime.store.addComment(
        id,
        guard,
        {
            author: actor,
            content,
            ...(rawRevision !== undefined ? { revision: rawRevision } : {}),
            ...(commentSelection
                ? { optionId: commentSelection.optionId, patchId: commentSelection.patchId }
                : {}),
            ...(file ? { file } : {}),
            ...(line > 0 ? { line } : {}),
            ...(side ? { side } : {}),
            ...(anchor ? { anchor } : {}),
        },
        source,
    );

    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 新增审核意见 ${comment.id} [skip ci]`,
    );

    let job: JobRecord | undefined;
    let autoFixError: string | undefined;
    if (body['autoFix'] === true) {
        const targetSelection =
            selection ??
            (updated.meta.options.length === 1
                ? {
                      optionId: updated.meta.options[0]!.id,
                      patchId: updated.meta.options[0]!.currentPatch,
                  }
                : undefined);
        if (!targetSelection) {
            autoFixError = 'autoFix 必须显式指定 optionId 与 patchId';
        } else {
            try {
                job = await host.startAiFixJob(
                    runtime,
                    id,
                    {
                        expectedRevision: updated.meta.recordRevision,
                        expectedOwner: updated.meta.owner,
                        expectedUpdatedAt: updated.meta.updatedAt,
                    },
                    targetSelection,
                    'revise',
                );
            } catch (error) {
                autoFixError = error instanceof Error ? error.message : String(error);
            }
        }
    }

    sendJson(res, 200, {
        candidate: updated,
        comment,
        commit: { success: true, commitRevision },
        ...(job ? { job } : {}),
        ...(autoFixError ? { autoFixError } : {}),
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
    const topSelection = selectionFrom(body);
    if (body['autoFix'] === true && !topSelection) {
        throw new ApiError(
            400,
            'bad_request',
            '批量评论启用 autoFix 时顶层必须显式提供 optionId 与 patchId',
        );
    }

    const runtime = await host.runtimeFor(url);
    const actor = await host.ownerFor(runtime.root);
    const source = await sharedSourceFor(runtime);
    const detail = await runtime.store.get(id, null, source);
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, '批量提交审核意见');

    const inputs: AddCommentInput[] = [];
    for (const rawItem of body['comments']) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
            throw new ApiError(422, 'bad_request', 'comments 数组元素必须是对象');
        }
        const item = rawItem as Record<string, unknown>;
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
            : (selectionFrom(item) ?? topSelection);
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
                const patchText = await runtime.store
                    .readPatch(id, patchEntry.patch, source)
                    .catch(() => '');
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

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const { candidate: updated, added } = await runtime.store.addCommentsBatch(
        id,
        guard,
        inputs,
        source,
    );
    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 批量新增 ${String(added.length)} 条审核意见 [skip ci]`,
    );

    let job: JobRecord | undefined;
    let autoFixError: string | undefined;
    if (body['autoFix'] === true && topSelection) {
        try {
            job = await host.startAiFixJob(
                runtime,
                id,
                {
                    expectedRevision: updated.meta.recordRevision,
                    expectedOwner: updated.meta.owner,
                    expectedUpdatedAt: updated.meta.updatedAt,
                },
                topSelection,
                'revise',
            );
        } catch (error) {
            autoFixError = error instanceof Error ? error.message : String(error);
        }
    }

    sendJson(res, 200, {
        candidate: updated,
        comments: added,
        commit: { success: true, commitRevision },
        ...(job ? { job } : {}),
        ...(autoFixError ? { autoFixError } : {}),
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
    const detail = await runtime.store.get(id, null, source);
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, '修改评论状态');

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const updated = await runtime.store.setCommentStatus(id, guard, commentId, status, source);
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
    const targetOwner = stringField(body, 'owner').trim() || actor;
    const source = await sharedSourceFor(runtime);
    const detail = await runtime.store.get(id, null, source);
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const updated = await runtime.store.takeover(id, guard, targetOwner, source);
    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 负责人变更为 ${targetOwner} [skip ci]`,
    );

    sendJson(res, 200, { candidate: updated, commit: { success: true, commitRevision } });
}

export async function handleResume(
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
    const source = await sharedSourceFor(runtime);
    const detail = await runtime.store.get(id, null, source);
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, '恢复待审核状态');

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const updated = await runtime.store.resume(id, guard, source);
    const commitRevision = await commitSingleReviewWithRecovery(
        host,
        runtime,
        updated,
        backupText,
        `review(${id}): 恢复为 pending [skip ci]`,
    );

    sendJson(res, 200, { candidate: updated, commit: { success: true, commitRevision } });
}

/** POST /finding/decision — 统一 {id, ...guard, action, ...}，更新原 review.md。 */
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
    const detail = await runtime.store.get(id, null, source);
    if (detail.candidate.parseError)
        throw new ApiError(409, 'conflict', `问题记录损坏：${detail.candidate.parseError}`);
    runtime.store.checkGuard(detail.candidate.meta, guard);
    assertOwner(detail.candidate.meta.owner, actor, `执行人工处置（${decisionRequest.action}）`);

    const backupText = await readSharedBackupText(runtime, detail.candidate, source);
    const updated = await runtime.store.applyDecision(id, guard, decisionRequest, actor, source);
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
    const result = await runtime.vcs.syncAndGetLatestBase();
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
    sendJson(res, 200, result);
}
