/**
 * 审查收尾、租约释放与任务取消控制 API（AC-RECOVERY-01 / AC-SCHEDULE-01）：
 * - 修复 `/audit/finalize` 后台作业锁内租约 TOCTOU 竞态（进入写锁后重新读取并复验租约状态）；
 * - 使用显式 `recoverySession.publishRecovery()` 替代空跑 `queryHistory()` 的 hack。
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { reconcileStage2AfterRestart } from '../audit/auto-fix.js';
import { AuditStageSession } from '../audit/stage-session.js';
import { finalizeIssueAudit } from '../domain/issue-finalize.js';
import { ApiError } from '../domain/types.js';
import { sameRepoRoot } from '../store/recovery-store.js';
import { compatibleAuditBase } from '../store/stage-artifacts.js';
import {
    applyAuditLeaseOutcome,
    auditStateFilePath,
    createStageSessionForLease,
} from './audit-session.js';
import {
    readJson,
    sendJson,
    sharedSourceFor,
    stringField,
    type ApiHost,
    type ApiRequest,
    type ApiResponse,
} from './context.js';

/** POST /audit/finalize — Host 校验、还原非 .ai-review/ 改动、原子提交并释放租约。 */
export async function handleAuditFinalize(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const auditId = stringField(body, 'auditId').trim();
    if (!auditId) throw new ApiError(400, 'bad_request', '缺少 auditId');
    const runtime = await host.runtimeFor(url);
    const initialLease = host.leaseLookup(auditId);
    if (!initialLease || !sameRepoRoot(initialLease.root, runtime.root)) {
        throw new ApiError(404, 'not_found', `审查租约不存在：${auditId}`);
    }
    if (initialLease.state === 'released') {
        throw new ApiError(409, 'conflict', `审查租约 ${auditId} 已释放，不能重复收尾`);
    }
    if (initialLease.commitOutcomeUnknown) {
        throw new ApiError(
            409,
            'conflict',
            `审查租约 ${auditId} 的前一次提交结果不明，禁止重复收尾，请先人工核验后再释放租约`,
        );
    }
    if (initialLease.stageProcessActive) {
        throw new ApiError(409, 'conflict', '审查子阶段进程仍在运行，请等待或取消后再收尾');
    }

    const job = host.jobManager.start('audit', async (ctx) => {
        return host.withWriteLock(runtime.root, async () => {
            // 修复 TOCTOU：进入写锁后重新读取并复验租约最新状态与恢复阻塞，防止并发 release/finalize 穿透。
            const lease = host.leaseLookup(auditId);
            if (!lease || !sameRepoRoot(lease.root, runtime.root) || lease.state === 'released') {
                return {
                    manual: false,
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    auditId,
                    created: [],
                    issues: [],
                    report: null,
                    commitRevision: null,
                    baseRevision: initialLease.baseRevision,
                    targetPath: initialLease.targetPath,
                    warnings: [],
                    message: `审查租约 ${auditId} 已释放或失效，终止重复收尾`,
                };
            }
            if (lease.commitOutcomeUnknown) {
                return {
                    manual: false,
                    status: 'RECOVERY_REQUIRED',
                    reason: 'COMMIT_OUTCOME_UNKNOWN',
                    detail: `审查租约 ${auditId} 的前一次提交结果不明，禁止重复收尾`,
                    auditId,
                    created: [],
                    issues: [],
                    report: null,
                    commitRevision: null,
                    baseRevision: lease.baseRevision,
                    targetPath: lease.targetPath,
                    warnings: [],
                    message: '前一次提交结果不明，禁止重复收尾',
                };
            }
            if (lease.stageProcessActive) {
                return {
                    manual: false,
                    status: 'ABORTED',
                    reason: 'STATE_CONFLICT',
                    auditId,
                    created: [],
                    issues: [],
                    report: null,
                    commitRevision: null,
                    baseRevision: lease.baseRevision,
                    targetPath: lease.targetPath,
                    warnings: [],
                    message: '审查子阶段进程仍在运行，暂不收尾',
                };
            }

            try {
                host.recoveryStore.assertNotBlocked(runtime.root);
            } catch {
                const blocker = host.recoveryStore.blockerFor(runtime.root);
                return {
                    manual: false,
                    status: 'RECOVERY_REQUIRED',
                    reason: blocker?.reason ?? 'SYNC_STATE_UNKNOWN',
                    detail: blocker?.detail ?? '仓库处于待恢复态，禁止执行审查收尾',
                    auditId,
                    created: [],
                    issues: [],
                    report: null,
                    commitRevision: null,
                    baseRevision: lease.baseRevision,
                    targetPath: lease.targetPath,
                    warnings: [],
                    message: '仓库处于待恢复态，已阻止审查收尾并保留现场',
                };
            }

            if (lease.sessionId && host.deps.stopAuditSession) {
                const stopped = await host.deps
                    .stopAuditSession(lease.sessionId, ctx.signal, Promise.resolve(true))
                    .catch(() => false);
                if (!stopped) {
                    await host.auditLifecycle.markReleasable(auditId);
                    return {
                        manual: false,
                        status: 'RECOVERY_REQUIRED',
                        reason: 'SYNC_STATE_UNKNOWN',
                        detail: `无法确认审查会话 ${lease.sessionId} 已完全停止`,
                        auditId,
                        created: [],
                        issues: [],
                        report: null,
                        commitRevision: null,
                        baseRevision: lease.baseRevision,
                        targetPath: lease.targetPath,
                        warnings: [],
                        message: '审查会话未能确认停止，暂不收尾',
                    };
                }
            }

            const freshSource = await sharedSourceFor(runtime);

            // SPEC §5.6：阶段二中断/重启后绝不重跑阶段一，直接对账共享快照并补写最终 audit.md 收口。
            if (lease.phase === 'auto_fixing' || lease.phase === 'finalizing_report') {
                const reconciled = await reconcileStage2AfterRestart({
                    store: runtime.store,
                    vcs: runtime.vcs,
                    settings: host.currentSettings(),
                    lease,
                    ...(freshSource ? { source: freshSource } : {}),
                    recoveryStore: host.recoveryStore,
                    log: ctx.log,
                    signal: ctx.signal,
                });
                await applyAuditLeaseOutcome(host, runtime, lease, reconciled, {
                    keepActiveOnAbort: true,
                });
                const outcome = {
                    manual: false,
                    status: reconciled.status,
                    auditId,
                    created: [],
                    issues: reconciled.issues,
                    report: {
                        path: reconciled.reportPath,
                        text: reconciled.body,
                        issues: reconciled.issues,
                    },
                    commitRevision: reconciled.commitRevision,
                    baseRevision: lease.baseRevision,
                    targetPath: lease.targetPath,
                    warnings: reconciled.warnings,
                    ...(reconciled.reason ? { reason: reconciled.reason } : {}),
                    ...(reconciled.detail ? { detail: reconciled.detail } : {}),
                    message: reconciled.message,
                };
                for (const [jid, lid] of host.auditJobLeases) {
                    if (lid === auditId) {
                        host.auditJobFinishes.get(jid)?.(outcome);
                    }
                }
                return outcome;
            }

            const reportDiskPath = path.join(
                runtime.root,
                '.ai-review',
                'audits',
                lease.auditId,
                'audit.md',
            );
            if (
                !lease.stageSeal &&
                !existsSync(reportDiskPath) &&
                !host.recoveryStore.blockerFor(runtime.root)
            ) {
                const recoverySession = createStageSessionForLease({
                    host,
                    runtime,
                    lease,
                    note: '',
                    now: new Date(),
                    ...(freshSource ? { source: freshSource } : {}),
                    onLog: ctx.log,
                    onDebugLog: ctx.debug,
                });
                const restored = await recoverySession.restoreFromDisk();
                if (
                    restored &&
                    !recoverySession.getStopUnknownReason() &&
                    !recoverySession.getDirtyWorkspaceReason() &&
                    (await compatibleAuditBase(runtime.vcs, lease.baseRevision, lease.svnUrl))
                ) {
                    const recoveryPub = await recoverySession.buildRecoveryPublication();
                    if (recoveryPub) {
                        await runtime.vcs.revertBusinessWorkspace().catch(() => undefined);
                        const cleanNow = await runtime.vcs.ensureCleanWorkspace().catch(() => null);
                        if (cleanNow?.clean) {
                            try {
                                await recoverySession.publishRecovery(recoveryPub, ctx.signal);
                                ctx.log(
                                    `[stage] 已基于持久化阶段状态自动收缩发布 ${lease.auditId} 的已核验成果`,
                                );
                            } catch (recoveryError) {
                                ctx.log(
                                    `[stage] 重启收缩发布未满足全部门禁，交由收尾校验处理：${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
                                );
                            }
                        }
                    }
                }
            }

            // 重新读取租约以捕获 recoverySession.publishRecovery 刚写入的 stageSeal / publishedIssueIds。
            const effectiveLease = host.leaseLookup(auditId) ?? lease;
            const result = await finalizeIssueAudit(
                {
                    store: runtime.store,
                    vcs: runtime.vcs,
                    log: ctx.log,
                    ...(freshSource ? { candidateSource: freshSource } : {}),
                    signal: ctx.signal,
                    recoveryStore: host.recoveryStore,
                },
                {
                    auditId: effectiveLease.auditId,
                    baseRevision: effectiveLease.baseRevision,
                    targetPath: effectiveLease.targetPath,
                    trigger: effectiveLease.trigger,
                    owner: effectiveLease.owner,
                    ...(effectiveLease.svnUrl ? { svnUrl: effectiveLease.svnUrl } : {}),
                    beforeIds: new Set(effectiveLease.candidateIdsBefore),
                    ...(effectiveLease.publishedIssueIds
                        ? { publishedIssueIds: effectiveLease.publishedIssueIds }
                        : {}),
                    ...(effectiveLease.stageSeal ? { stageSeal: effectiveLease.stageSeal } : {}),
                    ...(effectiveLease.autoFix
                        ? {
                              autoFix: true,
                              stage2SkippedNote:
                                  '人工或重启收尾仅完成阶段一安全交付，已跳过阶段二后置自动修复',
                          }
                        : {}),
                    runError: null,
                },
            );

            await applyAuditLeaseOutcome(host, runtime, effectiveLease, result, {
                keepActiveOnAbort: true,
            });

            const outcome = {
                manual: false,
                status: result.status,
                auditId,
                created: result.created,
                issues: result.issues,
                report: { path: result.reportPath, text: result.body, issues: result.issues },
                commitRevision: result.commitRevision,
                baseRevision: effectiveLease.baseRevision,
                targetPath: effectiveLease.targetPath,
                warnings: result.warnings,
                dataValidation: result.dataValidation,
                ...(result.reason ? { reason: result.reason } : {}),
                ...(result.detail ? { detail: result.detail } : {}),
                message: result.message,
            };
            for (const [jid, lid] of host.auditJobLeases) {
                if (lid === auditId) {
                    host.auditJobFinishes.get(jid)?.(outcome);
                }
            }
            return outcome;
        });
    });

    sendJson(res, 202, { jobId: job.id, job });
}

/** POST /audit/release — 仅已取消/超时（releasable）租约可用，经确认停止与工作区核验后释放。 */
export async function handleAuditRelease(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const auditId = stringField(body, 'auditId').trim();
    if (!auditId) throw new ApiError(400, 'bad_request', '缺少 auditId');
    const runtime = await host.runtimeFor(url);
    host.recoveryStore.assertNotBlocked(runtime.root);
    await host.auditLifecycle.expireOverdue();
    const lease = host.leaseLookup(auditId);
    if (!lease || !sameRepoRoot(lease.root, runtime.root)) {
        throw new ApiError(404, 'not_found', `审查租约不存在：${auditId}`);
    }
    if (lease.state === 'released') {
        sendJson(res, 200, { released: true, auditId });
        return;
    }
    if (lease.state !== 'releasable') {
        throw new ApiError(
            409,
            'conflict',
            `仅处于 releasable 状态的租约允许手动释放（当前为 ${lease.state}），请先取消任务或直接收尾`,
        );
    }
    if (lease.phase && lease.phase !== 'auditing') {
        throw new ApiError(
            409,
            'conflict',
            `审查租约 ${auditId} 已完成阶段一提交并进入阶段二（${lease.phase}），禁止静默释放，请先清理现场后执行 audit-finalize 完成报告回写与远端交付`,
        );
    }
    if (body['confirmStopped'] !== true) {
        throw new ApiError(422, 'bad_request', '释放审查租约必须显式确认 confirmStopped: true');
    }
    if (lease.commitOutcomeUnknown && body['confirmCommitChecked'] !== true) {
        throw new ApiError(
            409,
            'conflict',
            '原审查提交结果不明，释放租约必须同时显式确认 confirmCommitChecked: true',
        );
    }
    if (lease.sessionId && host.deps.stopAuditSession) {
        const stopped = await host.deps
            .stopAuditSession(lease.sessionId, AbortSignal.timeout(15_000), Promise.resolve(true))
            .catch(() => false);
        if (!stopped) {
            throw new ApiError(
                409,
                'conflict',
                `无法确认原审查会话 ${lease.sessionId} 已完全停止，拒绝释放租约`,
            );
        }
    }
    await runtime.vcs.revertBusinessWorkspace().catch(() => undefined);
    const clean = await runtime.vcs.ensureCleanWorkspace();
    if (!clean.clean) {
        throw new ApiError(
            409,
            'conflict',
            `业务工作区仍不干净，请先人工清理后再释放租约：${clean.message}`,
        );
    }

    await host.auditLifecycle.transition(auditId, 'released', false);
    await AuditStageSession.clearPersistedState(auditStateFilePath(host, auditId));
    host.auditCoordinator.closeManualChannel(auditId);
    if (lease.sessionId) host.auditCoordinator.unbindStageSession(lease.sessionId);
    host.auditCoordinator.clearStopping(auditId);
    for (const [jid, lid] of host.auditJobLeases) {
        if (lid === auditId) {
            host.auditJobFinishes.get(jid)?.({
                manual: false,
                status: 'ABORTED',
                auditId,
                created: [],
                issues: [],
                report: null,
                commitRevision: null,
                baseRevision: lease.baseRevision,
                targetPath: lease.targetPath,
                warnings: ['审查租约已由用户确认停止后释放'],
                message: '审查租约已释放',
            });
        }
    }
    sendJson(res, 200, { released: true, auditId });
}

/** POST /jobs/:id/cancel — 幂等请求停止，手动租约不随取消自动释放。 */
export async function handleJobCancel(
    host: ApiHost,
    _req: ApiRequest,
    res: ApiResponse,
    jobId: string,
): Promise<void> {
    const job = host.jobManager.get(jobId);
    if (!job) throw new ApiError(404, 'not_found', `Job 不存在：${jobId}`);
    host.jobManager.abort(jobId);
    const leaseId = host.auditJobLeases.get(jobId);
    if (leaseId) {
        await host.auditLifecycle.markReleasable(leaseId).catch(() => undefined);
    }
    sendJson(res, 202, { jobId: job.id, job });
}
