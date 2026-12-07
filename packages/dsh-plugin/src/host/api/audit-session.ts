/**
 * 审查启动与可见会话编排 API（AC-RECOVERY-01 / AC-SCHEDULE-01 / I18）：
 * - 通过 `auditLifecycle.patchLease()` 不可变更新租约元数据，彻底消除直接变异租约字段；
 * - 修复 `handleAuditSession` 中 `withAuditSessionIdle().catch()` 吞错导致任务死等 3 小时的缺陷。
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
    AUDIT_MODES,
    AUDIT_STAGE1_ORDER,
    AUDIT_STAGE2_ORDER,
    DEFAULT_AUDIT_MODE,
    type AuditMode,
    type AuditStage as AuditCommandStage,
    type CommandStageEntry,
} from '@dsh-review/protocol';
import {
    openProductionAuditStageChannel,
    resolveAuditTarget,
    runHeadlessPhasedAudit,
} from '../audit/auditor.js';
import { executeAutoFixStage } from '../audit/auto-fix.js';
import { AUDIT_TIMEOUT_MS, type AuditLeaseRecord } from '../audit/lifecycle.js';
import { readSvnAuditUrl } from '../store/stage-artifacts.js';
import type { AuditExecutor } from '../audit/stage-runner.js';
import { AuditStageSession } from '../audit/stage-session.js';
import type { AuditHistoryQueryParams } from '../domain/audit-history.js';
import { finalizeIssueAudit } from '../domain/issue-finalize.js';
import { loadReviewers } from '../domain/reviewers.js';
import { ApiError } from '../domain/types.js';
import { debugLog } from '../runtime/debug-log.js';
import { AuditArchive } from '../store/audit-archive.js';
import type { SharedCandidateSource } from '../store/shared-facts.js';
import { ensureSvnShadowBaseline } from '../vcs/index.js';
import {
    assertScheduledCheckout,
    matchesAuditTarget,
    scheduledReviewDataClean,
    syncScheduledAudit,
} from '../vcs/scheduled-vcs.js';
import {
    currentTrustedActor,
    readJson,
    sendJson,
    sharedSourceFor,
    stringField,
    withTrustedActor,
    type ApiHost,
    type ApiRequest,
    type ApiResponse,
    type Runtime,
} from './context.js';

function requireActiveStageSession(host: ApiHost, sessionId: string, actionLabel: string) {
    const bound = host.auditCoordinator.getStageSession(sessionId);
    if (!bound) throw new Error('审查会话未绑定活跃阶段租约');
    if (!bound.ephemeral) {
        const lease = host.leaseLookup(bound.auditId);
        if (lease?.state !== 'active' || lease.sessionId !== sessionId) {
            throw new Error(`审查租约已失效，禁止${actionLabel}`);
        }
    }
    return bound.session;
}

export function runAuditHistoryReviewForSession(
    host: ApiHost,
    sessionId: string,
    task: unknown,
    signal: AbortSignal,
    explicitRunner?: AuditExecutor,
): Promise<unknown> {
    return requireActiveStageSession(host, sessionId, '执行历史清理阶段').runHistoryReview(
        task,
        signal,
        explicitRunner,
    );
}

export function runAuditScanForSession(
    host: ApiHost,
    sessionId: string,
    task: unknown,
    signal: AbortSignal,
    explicitRunner?: AuditExecutor,
): Promise<unknown> {
    return requireActiveStageSession(host, sessionId, '执行初审扫描阶段').runScan(
        task,
        signal,
        explicitRunner,
    );
}

export function runAuditVerifyForSession(
    host: ApiHost,
    sessionId: string,
    task: unknown,
    signal: AbortSignal,
    explicitRunner?: AuditExecutor,
): Promise<unknown> {
    return requireActiveStageSession(host, sessionId, '执行独立复核阶段').runVerify(
        task,
        signal,
        explicitRunner,
    );
}

export function runAuditPatchForSession(
    host: ApiHost,
    sessionId: string,
    task: unknown,
    signal: AbortSignal,
    explicitRunner?: AuditExecutor,
): Promise<unknown> {
    return requireActiveStageSession(host, sessionId, '执行补丁方案阶段').runPatch(
        task,
        signal,
        explicitRunner,
    );
}

export function publishAuditStagesForSession(
    host: ApiHost,
    sessionId: string,
    publication: unknown,
    signal: AbortSignal,
): Promise<unknown> {
    return requireActiveStageSession(host, sessionId, '发布审查产物').publish(publication, signal);
}

export function queryAuditHistoryForSession(
    host: ApiHost,
    sessionId: string,
    query?: AuditHistoryQueryParams,
): Promise<unknown> {
    const bound = host.auditCoordinator.getStageSession(sessionId);
    if (!bound) throw new Error('审查会话未绑定活跃阶段租约');
    if (!bound.ephemeral) {
        const lease = host.leaseLookup(bound.auditId);
        if (!lease || lease.state === 'released' || lease.sessionId !== sessionId) {
            throw new Error('审查租约已释放，无法查询历史');
        }
    }
    return bound.session.queryHistory(query);
}

export function auditStateFilePath(host: ApiHost, auditId: string): string {
    return path.join(host.auditStateDir(), `audit-state-${auditId}.json`);
}

function initAuditStages(
    setStage: (
        stage: AuditCommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ) => void,
    autoFix: boolean,
    prepareDetail: string,
): void {
    for (const stage of AUDIT_STAGE1_ORDER) {
        setStage(
            stage,
            stage === 'audit_prepare' ? 'running' : 'pending',
            stage === 'audit_prepare' ? prepareDetail : undefined,
        );
    }
    if (autoFix) {
        for (const stage of AUDIT_STAGE2_ORDER) {
            setStage(stage, 'pending');
        }
    }
}

/** 阶段一终态收束：成功时收敛所有前序阶段，失败/取消时精准标记当前运行阶段，避免前序阶段永久悬挂在 running。 */
function settleAuditStage1(
    host: ApiHost,
    jobId: string,
    setStage: (
        stage: AuditCommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ) => void,
    outcome: {
        status: string;
        commitRevision?: string | null;
        issues?: string[];
        message?: string;
    },
): void {
    const stages = host.jobManager.get(jobId)?.stages ?? [];
    const byStage = new Map(stages.map((entry) => [entry.stage, entry]));

    if (outcome.status === 'COMMITTED' && outcome.commitRevision) {
        for (const stage of AUDIT_STAGE1_ORDER) {
            if (stage === 'audit_publish') continue;
            const current = byStage.get(stage)?.status;
            if (current === 'running') {
                setStage(stage, 'completed');
            } else if (!current || current === 'pending') {
                setStage(stage, stage === 'audit_prepare' ? 'completed' : 'skipped');
            }
        }
        setStage(
            'audit_publish',
            'completed',
            `已提交审查报告（${outcome.commitRevision.slice(0, 12)}，${String(outcome.issues?.length ?? 0)} 条问题）`,
        );
        return;
    }

    const runningStage = AUDIT_STAGE1_ORDER.find(
        (stage) => byStage.get(stage)?.status === 'running',
    );
    setStage(runningStage ?? 'audit_publish', 'failed', outcome.message);
}

/** 桌面审查会话启动前对 info/debug/stage 做严格分类缓冲，杜绝字符串前缀猜测放行子进程流（AC-TASK-LOG-01）。 */
function createDesktopSessionEventBuffer(): {
    onLog: (line: string) => void;
    onDebugLog: (line: string) => void;
    onStage: (
        stage: AuditCommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ) => void;
    attach: (sinks: {
        log: (line: string) => void;
        debug: (line: string) => void;
        setStage: (
            stage: AuditCommandStage,
            status: CommandStageEntry['status'],
            detail?: string,
        ) => void;
    }) => void;
} {
    let sinks: {
        log: (line: string) => void;
        debug: (line: string) => void;
        setStage: (
            stage: AuditCommandStage,
            status: CommandStageEntry['status'],
            detail?: string,
        ) => void;
    } | null = null;
    const infoBuffered: string[] = [];
    const debugBuffered: string[] = [];
    const stageBuffered: Array<{
        stage: AuditCommandStage;
        status: CommandStageEntry['status'];
        detail?: string;
    }> = [];
    return {
        onLog(line: string) {
            debugLog('audit-session', line);
            const trimmed = line.length > 500 ? `${line.slice(0, 500)}…` : line;
            if (sinks) sinks.log(trimmed);
            else if (infoBuffered.length < 200) infoBuffered.push(trimmed);
        },
        onDebugLog(line: string) {
            if (sinks) sinks.debug(line);
            else if (debugBuffered.length < 500) debugBuffered.push(line);
        },
        onStage(stage: AuditCommandStage, status: CommandStageEntry['status'], detail?: string) {
            if (sinks) sinks.setStage(stage, status, detail);
            else if (stageBuffered.length < 64) {
                stageBuffered.push({
                    stage,
                    status,
                    ...(detail !== undefined ? { detail } : {}),
                });
            }
        },
        attach(target) {
            sinks = target;
            while (stageBuffered.length > 0) {
                const entry = stageBuffered.shift();
                if (entry) target.setStage(entry.stage, entry.status, entry.detail);
            }
            while (infoBuffered.length > 0) {
                const line = infoBuffered.shift();
                if (line) target.log(line);
            }
            while (debugBuffered.length > 0) {
                const line = debugBuffered.shift();
                if (line) target.debug(line);
            }
        },
    };
}

/** 统一根据收尾结果迁移审查租约并清理通道：仅成功落盘共享提交才释放租约，0 合法问题或恢复态保留 releasable。 */
export async function applyAuditLeaseOutcome(
    host: ApiHost,
    _runtime: Runtime,
    lease: AuditLeaseRecord,
    outcome: { status: string; commitRevision: string | null; reason?: string },
    options: { keepActiveOnAbort?: boolean } = {},
): Promise<void> {
    const { auditId, sessionId } = lease;
    if (
        outcome.status === 'COMMITTED' ||
        (outcome.status === 'VALIDATION_FAILED' && outcome.commitRevision !== null)
    ) {
        await host.auditLifecycle.transition(auditId, 'released', false);
        await AuditStageSession.clearPersistedState(auditStateFilePath(host, auditId));
        host.auditCoordinator.closeManualChannel(auditId);
        if (sessionId) host.auditCoordinator.unbindStageSession(sessionId);
        host.auditCoordinator.clearStopping(auditId);
        return;
    }
    if (outcome.status === 'VALIDATION_FAILED') {
        await host.auditLifecycle.markReleasable(auditId);
        host.auditCoordinator.closeManualChannel(auditId);
        if (sessionId) host.auditCoordinator.unbindStageSession(sessionId);
        return;
    }
    if (outcome.status === 'RECOVERY_REQUIRED') {
        const commitOutcomeUnknown = outcome.reason === 'COMMIT_OUTCOME_UNKNOWN' ? true : undefined;
        await host.auditLifecycle.transition(auditId, 'releasable', commitOutcomeUnknown);
        host.auditCoordinator.closeManualChannel(auditId);
        if (sessionId) host.auditCoordinator.unbindStageSession(sessionId);
        return;
    }
    if (outcome.status === 'ABORTED') {
        if (options.keepActiveOnAbort) return;
        await host.auditLifecycle.markReleasable(auditId);
        host.auditCoordinator.closeManualChannel(auditId);
        if (sessionId) host.auditCoordinator.unbindStageSession(sessionId);
    }
}

function parseAuditModeField(body: Record<string, unknown>): AuditMode {
    const raw = body['auditMode'];
    if (raw === undefined || raw === null || raw === '') return DEFAULT_AUDIT_MODE;
    if (typeof raw === 'string' && AUDIT_MODES.includes(raw as AuditMode)) {
        return raw as AuditMode;
    }
    throw new ApiError(422, 'bad_request', 'auditMode 必须是 economy（经济）或 deep（重度）');
}

function parseAutoFixField(body: Record<string, unknown>): boolean {
    const raw = body['autoFix'];
    if (raw === undefined || raw === null) return false;
    if (typeof raw === 'boolean') return raw;
    throw new ApiError(422, 'bad_request', 'autoFix 必须是布尔值');
}

async function runPostAuditAutoFix(params: {
    host: ApiHost;
    runtime: Runtime;
    auditId: string;
    jobId: string;
    stage1Outcome: {
        manual: boolean;
        status: string;
        auditId: string;
        created: unknown[];
        issues: string[];
        report: { path: string; text: string; issues: string[] } | null;
        commitRevision: string;
        baseRevision: string;
        targetPath: string;
        warnings: string[];
        dataValidation?: unknown;
        outputTail?: string;
    };
    sessionId?: string;
    failedRunners?: Map<AuditExecutor, string>;
    log: (line: string) => void;
    debugLog?: (line: string) => void;
    onStage: (
        stage: AuditCommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ) => void;
    signal?: AbortSignal;
    onStage1Committed?: (commitRevision: string) => Promise<void>;
}): Promise<Record<string, unknown>> {
    const {
        host,
        runtime,
        auditId,
        jobId,
        stage1Outcome,
        sessionId,
        failedRunners,
        log,
        debugLog,
        onStage,
        signal,
        onStage1Committed,
    } = params;
    let latestLease = host.leaseLookup(auditId);
    if (!latestLease) {
        throw new Error(`阶段二启动失败：审查租约 ${auditId} 不存在`);
    }
    if (latestLease.phase !== 'auto_fixing') {
        latestLease = await host.auditLifecycle.patchLease(auditId, {
            phase: 'auto_fixing',
            stage1CommitRevision: stage1Outcome.commitRevision,
        });
    }
    settleAuditStage1(host, jobId, onStage, {
        status: 'COMMITTED',
        commitRevision: stage1Outcome.commitRevision,
        issues: stage1Outcome.issues,
    });

    if (onStage1Committed) {
        try {
            await onStage1Committed(stage1Outcome.commitRevision);
        } catch (error) {
            log(
                `[auto-fix] 阶段一远端交付告警（不阻断阶段二）：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    const stage2 = await executeAutoFixStage({
        store: runtime.store,
        vcs: runtime.vcs,
        settings: host.currentSettings(),
        jobId,
        lease: latestLease,
        stage1CommitRevision: stage1Outcome.commitRevision,
        stage1Issues: stage1Outcome.issues,
        stage1Warnings: stage1Outcome.warnings,
        ...(failedRunners ? { failedRunners } : {}),
        log,
        ...(debugLog ? { debugLog } : {}),
        onStage,
        withWriteLock: (fn) => host.withWriteLock(runtime.root, fn),
        sharedSource: () => sharedSourceFor(runtime),
        patchLease: (patch) => host.auditLifecycle.patchLease(auditId, patch),
        ...(signal ? { signal } : {}),
        ...(host.deps.resolveCredential ? { resolveCredential: host.deps.resolveCredential } : {}),
        ...(host.deps.auditStageExecutor ? { stageExecutor: host.deps.auditStageExecutor } : {}),
        ...(host.deps.auditHostSubagent ? { hostSubagent: host.deps.auditHostSubagent } : {}),
        ...(host.deps.hasAuditHostSubagent
            ? { hasHostSubagent: host.deps.hasAuditHostSubagent }
            : {}),
        ...(host.deps.auditStageGates ? { runGates: host.deps.auditStageGates } : {}),
        recoveryStore: host.recoveryStore,
    });

    const mergedOutcome: Record<string, unknown> = {
        manual: false,
        status: stage2.status,
        auditId,
        ...(sessionId ? { sessionId } : {}),
        created: stage1Outcome.created,
        issues: stage1Outcome.issues,
        report:
            stage2.reportBody !== undefined && stage1Outcome.report
                ? { ...stage1Outcome.report, text: stage2.reportBody }
                : stage1Outcome.report,
        commitRevision: stage2.commitRevision,
        baseRevision: stage1Outcome.baseRevision,
        targetPath: stage1Outcome.targetPath,
        warnings: stage2.warnings,
        ...(stage1Outcome.dataValidation !== undefined
            ? { dataValidation: stage1Outcome.dataValidation }
            : {}),
        ...(stage1Outcome.outputTail ? { outputTail: stage1Outcome.outputTail } : {}),
        autoFix: true,
        autoFixes: stage2.autoFixes,
        ...(stage2.reason ? { reason: stage2.reason } : {}),
        ...(stage2.detail ? { detail: stage2.detail } : {}),
        message: stage2.message,
    };

    const leaseAfter = host.leaseLookup(auditId) ?? latestLease;
    await applyAuditLeaseOutcome(host, runtime, leaseAfter, {
        status: stage2.status,
        commitRevision: stage2.commitRevision,
        ...(stage2.reason ? { reason: stage2.reason } : {}),
    });
    return mergedOutcome;
}

export function createStageSessionForLease(params: {
    host: ApiHost;
    runtime: Runtime;
    lease: AuditLeaseRecord;
    note: string;
    now: Date;
    source?: SharedCandidateSource;
    isHeadlessChannel?: boolean;
    onLog?: (line: string) => void;
    onDebugLog?: (line: string) => void;
    onCommandStage?: (
        stage: AuditCommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ) => void;
}): AuditStageSession {
    const {
        host,
        runtime,
        lease,
        note,
        now,
        source,
        isHeadlessChannel,
        onLog,
        onDebugLog,
        onCommandStage,
    } = params;
    const settings = host.currentSettings();
    const auditId = lease.auditId;
    return new AuditStageSession({
        auditId,
        root: runtime.root,
        scope: lease.targetPath || '.',
        baseRevision: lease.baseRevision,
        ...(lease.svnUrl ? { svnUrl: lease.svnUrl } : {}),
        trigger: lease.trigger,
        ...(lease.auditMode ? { auditMode: lease.auditMode } : {}),
        owner: lease.owner,
        note,
        deadlineAt: new Date(now.getTime() + AUDIT_TIMEOUT_MS).toISOString(),
        vcs: runtime.vcs,
        store: runtime.store,
        ...(source ? { source } : {}),
        stageExecutors: settings.stageExecutors,
        stageFallbackPolicy: settings.stageFallbackPolicy,
        ...(settings.dshCommand ? { dshCommand: settings.dshCommand } : {}),
        ...(host.deps.auditStageExecutor ? { executor: host.deps.auditStageExecutor } : {}),
        ...(host.deps.auditHostSubagent ? { hostSubagent: host.deps.auditHostSubagent } : {}),
        ...(host.deps.hasAuditHostSubagent
            ? { hasHostSubagent: host.deps.hasAuditHostSubagent }
            : {}),
        stateFilePath: auditStateFilePath(host, auditId),
        ...(isHeadlessChannel ? { isHeadlessChannel: true } : {}),
        ...(onLog ? { onLog } : {}),
        ...(onDebugLog ? { onDebugLog } : {}),
        ...(onCommandStage ? { onCommandStage } : {}),
        onSeal: async (manifest, issueIds) => {
            await host.auditLifecycle.patchLease(auditId, {
                stageSeal: manifest,
                publishedIssueIds: issueIds,
            });
        },
        onStageStateChange: async (active) => {
            await host.auditLifecycle.patchLease(auditId, {
                stageProcessActive: active ? true : undefined,
            });
        },
    });
}

async function prepareAuditRun(params: {
    host: ApiHost;
    runtime: Runtime;
    rawTarget: string;
    trigger: 'manual' | 'scheduled';
    auditMode: AuditMode;
    autoFix: boolean;
    scheduled?: { target: string; signal: AbortSignal };
    commandId?: string;
}): Promise<{
    lease: AuditLeaseRecord;
    target: { targetPath: string; absolutePath: string };
    owner: string;
    source: SharedCandidateSource | undefined;
    now: Date;
}> {
    const { host, runtime, rawTarget, trigger, auditMode, autoFix, scheduled, commandId } = params;
    host.recoveryStore.assertNotBlocked(runtime.root);
    host.ensureNoAuditRunning(runtime.root);
    if (host.jobManager.list().some((j) => j.status === 'running')) {
        throw new ApiError(409, 'conflict', '当前有正在执行的后台任务，不能启动新审查');
    }

    let source: SharedCandidateSource | undefined;
    let target: { targetPath: string; absolutePath: string };
    let base: string | null;

    if (scheduled) {
        const clean = await runtime.vcs.ensureCleanWorkspace();
        if (!clean.clean) {
            throw new ApiError(409, 'conflict', `仓库审查要求业务工作区干净：${clean.message}`, {
                reason: 'SCHEDULE_WORKSPACE_DIRTY',
            });
        }
        base = await runtime.vcs.getCurrentBase();
        if (!base) {
            throw new ApiError(412, 'not_configured', '当前仓库没有可用的基线提交', {
                reason: 'SCHEDULE_WORKSPACE_NO_BASE',
            });
        }
        await assertScheduledCheckout(runtime);
        if (!(await scheduledReviewDataClean(runtime, host.recoveryStore))) {
            throw new ApiError(409, 'conflict', '.ai-review/ 存在未提交改动，已跳过定时审查', {
                reason: 'SCHEDULE_WORKSPACE_DIRTY',
            });
        }
        base = await syncScheduledAudit(
            runtime,
            scheduled.target,
            base,
            scheduled.signal,
            host.recoveryStore,
        );
        source = await sharedSourceFor(runtime);
        const reviewers = await loadReviewers(runtime.root, source);
        // AC-ROUTING-01：定时审查允许缺少 reviewers.yml（归属计划审查者），但损坏的 reviewers.yml 必须返回 412。
        if (reviewers.exists && !reviewers.valid) {
            throw new ApiError(
                412,
                'not_configured',
                `.ai-review/reviewers.yml 配置无效，无法启动审查：${reviewers.errors.join('；')}`,
                { reviewersInvalid: true, errors: reviewers.errors },
            );
        }
        target = await resolveAuditTarget(runtime.root, rawTarget);
    } else {
        source = await sharedSourceFor(runtime);
        const reviewers = await loadReviewers(runtime.root, source);
        // AC-ROUTING-01：reviewers.yml 为纯可选配置，缺失时回落默认值，仅损坏的 reviewers.yml 返回 412。
        if (reviewers.exists && !reviewers.valid) {
            throw new ApiError(
                412,
                'not_configured',
                `.ai-review/reviewers.yml 配置无效，无法启动审查：${reviewers.errors.join('；')}`,
                { reviewersInvalid: true, errors: reviewers.errors },
            );
        }
        const clean = await runtime.vcs.ensureCleanWorkspace();
        if (!clean.clean) {
            throw new ApiError(409, 'conflict', `仓库审查要求业务工作区干净：${clean.message}`);
        }
        target = await resolveAuditTarget(runtime.root, rawTarget);
        base = await runtime.vcs.getCurrentBase();
        if (!base) throw new ApiError(412, 'not_configured', '当前仓库没有可用的基线提交');
    }

    const owner = (await host.ownerFor(runtime.root)).trim();
    if (!owner) {
        throw new ApiError(412, 'not_configured', '缺少有效的审查者身份，无法启动审查');
    }
    const now = new Date();
    const archive = new AuditArchive(runtime.root);
    const auditId = await archive.nextAuditId(target.targetPath, now);
    const svnUrl =
        runtime.vcsType === 'svn'
            ? await readSvnAuditUrl(runtime.root).catch(() => undefined)
            : undefined;
    if (runtime.vcsType === 'svn') {
        const shadowConfig = (await loadReviewers(runtime.root).catch(() => null))?.shadowGit;
        await ensureSvnShadowBaseline({
            svnRoot: runtime.root,
            currentSvnRev: base,
            ...(host.currentSettings().shadowGitRoot
                ? { shadowGitRoot: host.currentSettings().shadowGitRoot }
                : {}),
            ...(shadowConfig ? { config: shadowConfig } : {}),
        }).catch(() => undefined);
    }
    const candidateIdsBefore = await runtime.store.listCandidateIds();

    const lease = await host.auditLifecycle.create({
        auditId,
        root: runtime.root,
        targetPath: target.targetPath,
        trigger,
        auditMode,
        autoFix,
        phase: 'auditing',
        baseRevision: base,
        ...(svnUrl ? { svnUrl } : {}),
        owner,
        createdAt: now.toISOString(),
        candidateIdsBefore,
        state: 'active',
        ...(commandId ? { commandId } : {}),
    });

    return { lease, target, owner, source, now };
}

async function openManualStageChannel(params: {
    host: ApiHost;
    runtime: Runtime;
    lease: AuditLeaseRecord;
    note: string;
    source?: SharedCandidateSource;
    now: Date;
}): Promise<string> {
    const { host, runtime, lease, note, source, now } = params;
    const auditId = lease.auditId;
    let channelClose: (() => void) | undefined;
    try {
        const stageSession = createStageSessionForLease({
            host,
            runtime,
            lease,
            note,
            now,
            isHeadlessChannel: true,
            ...(source ? { source } : {}),
        });
        const orchestratorPrompt = await stageSession.buildOrchestratorPrompt('manual');
        const channel = await openProductionAuditStageChannel(stageSession, {
            beforeDispatch: () => {
                const current = host.leaseLookup(auditId);
                if (current?.state !== 'active') {
                    throw new Error('审查租约已失效，阶段入口已关闭');
                }
            },
        });
        channelClose = channel.close;
        host.auditCoordinator.registerManualChannel(auditId, channel.close);
        const timer = setTimeout(() => {
            host.auditCoordinator.closeManualChannel(auditId);
            void host.auditLifecycle.markReleasable(auditId).catch(() => undefined);
        }, AUDIT_TIMEOUT_MS);
        timer.unref?.();
        host.auditCoordinator.setTimer(auditId, timer);

        return [orchestratorPrompt, '', channel.instructions].join('\n');
    } catch (error) {
        channelClose?.();
        host.auditCoordinator.closeManualChannel(auditId);
        await host.leaseTransition(auditId, 'released').catch(() => undefined);
        throw error;
    }
}

/** POST /audit — Headless 分阶段审查（手动触发与中央定时触发共用统一流水线）。 */
export async function handleAuditStart(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    const body = await readJson(req);
    const rawTarget = stringField(body, 'targetPath') || '.';
    const note = stringField(body, 'note');
    const auditMode = parseAuditModeField(body);
    const autoFix = parseAutoFixField(body);
    const runtime = await host.runtimeFor(url);
    const trusted = currentTrustedActor();
    const scheduled = trusted?.scheduledAudit;
    const trigger: 'manual' | 'scheduled' = scheduled ? 'scheduled' : 'manual';

    const setup = await host.withWriteLock(runtime.root, async () => {
        const { lease, target, owner, source, now } = await prepareAuditRun({
            host,
            runtime,
            rawTarget,
            trigger,
            auditMode,
            autoFix,
            ...(scheduled ? { scheduled } : {}),
            ...(trusted?.commandId ? { commandId: trusted.commandId } : {}),
        });

        if (host.currentSettings().runner === 'manual') {
            const fullPrompt = await openManualStageChannel({
                host,
                runtime,
                lease,
                note,
                ...(source ? { source } : {}),
                now,
            });
            return { lease, target, owner, source, manualPrompt: fullPrompt };
        }
        return { lease, target, owner, source, manualPrompt: undefined as string | undefined };
    });

    if (setup.manualPrompt !== undefined) {
        const prompt = setup.manualPrompt;
        const job = host.jobManager.start('audit', async () => ({
            manual: true,
            status: 'MANUAL_REQUIRED',
            auditId: setup.lease.auditId,
            prompt,
            created: [],
            issues: [],
            report: null,
            commitRevision: null,
            baseRevision: setup.lease.baseRevision,
            targetPath: setup.target.targetPath,
            warnings: [],
            message:
                '手动模式：已生成总调度审查提示词并建立租约，完成后请调用 /audit/finalize 收尾。',
        }));
        host.auditJobLeases.set(job.id, setup.lease.auditId);
        sendJson(res, 202, { jobId: job.id, job, auditId: setup.lease.auditId, prompt });
        return;
    }

    const auditId = setup.lease.auditId;
    const job = host.jobManager.start('audit', async (ctx) => {
        const combinedSignal = scheduled
            ? AbortSignal.any([ctx.signal, scheduled.signal])
            : ctx.signal;
        try {
            const scopeLabel = setup.target.targetPath || '全仓';
            initAuditStages(
                ctx.setStage,
                Boolean(setup.lease.autoFix),
                `已启动${trigger === 'scheduled' ? '定时' : ''}审查（范围=${scopeLabel}，模式=${auditMode}，基线=${setup.lease.baseRevision.slice(0, 12)}）`,
            );
            ctx.log(
                `[stage] 开始${trigger === 'scheduled' ? '定时' : ''}审查 ${auditId}（范围=${scopeLabel}，模式=${auditMode}，自动修复=${setup.lease.autoFix ? '开启' : '关闭'}，基线=${setup.lease.baseRevision.slice(0, 12)}）`,
            );
            let stage1FailedRunners: Map<AuditExecutor, string> | undefined;
            const outcome = await runHeadlessPhasedAudit({
                store: runtime.store,
                vcs: runtime.vcs,
                settings: host.currentSettings(),
                owner: setup.owner,
                targetPath: setup.target.targetPath,
                note,
                trigger,
                lease: setup.lease,
                log: ctx.log,
                debugLog: ctx.debug,
                onStage: ctx.setStage,
                ...(setup.source ? { candidateSource: setup.source } : {}),
                signal: combinedSignal,
                ...(host.deps.resolveCredential
                    ? { resolveCredential: host.deps.resolveCredential }
                    : {}),
                ...(host.deps.auditStageExecutor
                    ? { stageExecutor: host.deps.auditStageExecutor }
                    : {}),
                ...(host.deps.auditHostSubagent
                    ? { hostSubagent: host.deps.auditHostSubagent }
                    : {}),
                ...(host.deps.hasAuditHostSubagent
                    ? { hasHostSubagent: host.deps.hasAuditHostSubagent }
                    : {}),
                stateFilePath: auditStateFilePath(host, auditId),
                ...(scheduled
                    ? { scheduledBaseMatches: () => matchesAuditTarget(runtime, scheduled.target) }
                    : {}),
                recoveryStore: host.recoveryStore,
                finalizeWithLock: (fn) => host.withWriteLock(runtime.root, fn),
                refreshCandidateSource: () => sharedSourceFor(runtime),
                onSeal: async (manifest, issueIds) => {
                    await host.auditLifecycle.patchLease(auditId, {
                        stageSeal: manifest,
                        publishedIssueIds: issueIds,
                    });
                },
                onStageStateChange: async (active) => {
                    await host.auditLifecycle.patchLease(auditId, {
                        stageProcessActive: active ? true : undefined,
                    });
                },
                onFailedRunners: (failed) => {
                    stage1FailedRunners = failed;
                },
            });

            if (setup.lease.autoFix && outcome.status === 'COMMITTED' && outcome.commitRevision) {
                return await runPostAuditAutoFix({
                    host,
                    runtime,
                    auditId,
                    jobId: ctx.id,
                    stage1Outcome: {
                        ...outcome,
                        commitRevision: outcome.commitRevision,
                    },
                    ...(stage1FailedRunners ? { failedRunners: stage1FailedRunners } : {}),
                    log: ctx.log,
                    debugLog: ctx.debug,
                    onStage: ctx.setStage,
                    signal: combinedSignal,
                    ...(trusted?.onStage1Committed
                        ? { onStage1Committed: trusted.onStage1Committed }
                        : {}),
                });
            }

            settleAuditStage1(host, ctx.id, ctx.setStage, outcome);
            const latestLease = host.leaseLookup(auditId) ?? setup.lease;
            await applyAuditLeaseOutcome(host, runtime, latestLease, outcome);
            return outcome;
        } catch (error) {
            await host.auditLifecycle.markReleasable(auditId).catch(() => undefined);
            throw error;
        } finally {
            host.auditJobLeases.delete(ctx.id);
        }
    });
    host.auditJobLeases.set(job.id, auditId);
    sendJson(res, 202, { jobId: job.id, job, auditId });
}

/** POST /audit/session — 创建可见 DSH 审查会话并绑定阶段工具与持久租约。 */
export async function handleAuditSession(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
): Promise<void> {
    if (!host.deps.createAuditSession) {
        throw new ApiError(
            412,
            'not_configured',
            '当前宿主未提供 DSH 审查会话能力（createAuditSession）',
        );
    }
    if (host.deps.auditSessionTools === false) {
        throw new ApiError(
            412,
            'not_configured',
            '当前宿主未注册审查阶段工具能力（auditSessionTools），无法启动可见审查会话',
        );
    }
    const body = await readJson(req);
    const rawTarget = stringField(body, 'targetPath') || '.';
    const note = stringField(body, 'note');
    const auditMode = parseAuditModeField(body);
    const autoFix = parseAutoFixField(body);
    const runtime = await host.runtimeFor(url);
    const trusted = currentTrustedActor();

    const eventBuffer = createDesktopSessionEventBuffer();
    const prepared = await host.withWriteLock(runtime.root, async () => {
        const { lease, target, owner, source, now } = await prepareAuditRun({
            host,
            runtime,
            rawTarget,
            trigger: 'manual',
            auditMode,
            autoFix,
            ...(trusted?.commandId ? { commandId: trusted.commandId } : {}),
        });
        const stageSession = createStageSessionForLease({
            host,
            runtime,
            lease,
            note,
            now,
            ...(source ? { source } : {}),
            onLog: eventBuffer.onLog,
            onDebugLog: eventBuffer.onDebugLog,
            onCommandStage: eventBuffer.onStage,
        });
        const prompt = await stageSession.buildOrchestratorPrompt('session');
        return { lease, target, owner, source, stageSession, prompt };
    });

    const auditId = prepared.lease.auditId;
    const requestId = randomUUID();
    const ownerSessionId = url.searchParams.get('sessionId') ?? undefined;
    let sessionId = '';
    try {
        const created = await host.deps.createAuditSession({
            cwd: runtime.root,
            title: `仓库审查：${prepared.target.targetPath || '全仓'}（${auditId}）`,
            prompt: prepared.prompt,
            requestId,
            requireWorkspace: true,
            cwdOnly: true,
            ...(ownerSessionId ? { ownerSessionId } : {}),
            ...(trusted?.managedAuditSession?.signal
                ? { signal: trusted.managedAuditSession.signal }
                : {}),
            onCreated: async (sid) => {
                sessionId = sid;
                await host.auditLifecycle.patchLease(auditId, { sessionId: sid });
                host.auditCoordinator.bindStageSession(sid, auditId, prepared.stageSession);
                trusted?.managedAuditSession?.onCreated(auditId, sid);
            },
        });
        sessionId = created.sessionId;
        if (!host.auditCoordinator.getStageSession(sessionId)) {
            await host.auditLifecycle.patchLease(auditId, { sessionId });
            host.auditCoordinator.bindStageSession(sessionId, auditId, prepared.stageSession);
        }
    } catch (error) {
        if (!sessionId) {
            await host.auditLifecycle.transition(auditId, 'released').catch(() => undefined);
        } else {
            await host.auditLifecycle.markReleasable(auditId).catch(() => undefined);
        }
        throw error;
    }

    let settled = false;
    let resolveJob!: (result: unknown) => void;
    const finishJob = (result: unknown): void => {
        if (settled) return;
        settled = true;
        resolveJob(result);
    };
    const waitDone = new Promise<unknown>((resolve) => {
        resolveJob = resolve;
    });

    const job = host.jobManager.start('audit', async (ctx) => {
        host.auditJobFinishes.set(ctx.id, finishJob);
        const scopeLabel = prepared.target.targetPath || '全仓';
        initAuditStages(
            ctx.setStage,
            Boolean(prepared.lease.autoFix),
            `已启动可见审查会话 ${sessionId.slice(0, 12)}（范围=${scopeLabel}，模式=${auditMode}）`,
        );
        eventBuffer.attach({
            log: ctx.log,
            debug: ctx.debug,
            setStage: ctx.setStage,
        });
        ctx.log(
            `[stage] 已启动可见审查会话 ${sessionId}（auditId=${auditId}，范围=${scopeLabel}，模式=${auditMode}，自动修复=${prepared.lease.autoFix ? '开启' : '关闭'}）`,
        );
        const managedSignal = trusted?.managedAuditSession?.signal;
        const nodeShutdown = trusted?.managedAuditSession?.nodeShutdown;
        const watchSignal = managedSignal
            ? AbortSignal.any([ctx.signal, managedSignal])
            : ctx.signal;

        let stopTriggered = false;
        let stage2Started = false;
        let pendingStage2: {
            stage1Result: Awaited<ReturnType<typeof finalizeIssueAudit>>;
            latestLease: AuditLeaseRecord;
        } | null = null;
        const stopAndMarkRecovery = async (kind: 'cancel' | 'timeout'): Promise<void> => {
            if (stopTriggered || settled || stage2Started) return;
            stopTriggered = true;
            host.auditCoordinator.clearTimer(auditId);

            if (kind === 'cancel' && nodeShutdown?.aborted) {
                finishJob({
                    manual: false,
                    status: 'RECOVERY_REQUIRED',
                    reason: 'SYNC_STATE_UNKNOWN',
                    detail: '宿主节点正在关闭，审查租约已持久化保留待重启后核验',
                    auditId,
                    sessionId,
                    created: [],
                    issues: [],
                    report: null,
                    commitRevision: null,
                    baseRevision: prepared.lease.baseRevision,
                    targetPath: prepared.lease.targetPath,
                    warnings: ['宿主节点关闭中断跟踪'],
                    message: '宿主节点关闭，原审查租约已保留',
                });
                return;
            }

            const stoppingLine =
                kind === 'timeout'
                    ? `审查 ${auditId} 超过 3 小时上限，正在停止审查会话并保留现场`
                    : `收到取消信号，正在停止审查会话 ${sessionId}`;
            host.auditCoordinator.markStopping(auditId);
            ctx.log(stoppingLine);
            await trusted?.managedAuditSession
                ?.reportStopping?.(stoppingLine)
                .catch(() => undefined);
            let stoppedConfirmed = true;
            if (host.deps.stopAuditSession) {
                stoppedConfirmed = await host.deps
                    .stopAuditSession(sessionId, AbortSignal.timeout(15_000), Promise.resolve(true))
                    .catch(() => false);
            }
            await host.auditLifecycle.markReleasable(auditId).catch(() => undefined);
            host.auditCoordinator.unbindStageSession(sessionId);
            host.auditCoordinator.clearStopping(auditId);

            const detail =
                kind === 'timeout'
                    ? stoppedConfirmed
                        ? '审查超过 3 小时上限，已停止会话并保留现场待核验释放'
                        : '审查超过 3 小时上限，未能确认会话完全停止，已保留租约待核验'
                    : stoppedConfirmed
                      ? '审查跟踪已取消，已请求停止原会话并保留租约待核验释放'
                      : '审查跟踪已取消，未能确认原会话完全停止，已保留租约待核验';

            finishJob({
                manual: false,
                status: 'RECOVERY_REQUIRED',
                reason: 'SYNC_STATE_UNKNOWN',
                detail,
                auditId,
                sessionId,
                created: [],
                issues: [],
                report: null,
                commitRevision: null,
                baseRevision: prepared.lease.baseRevision,
                targetPath: prepared.lease.targetPath,
                warnings: [kind === 'timeout' ? '审查超过 3 小时上限' : '审查跟踪已取消'],
                message:
                    kind === 'timeout'
                        ? '审查超时，需人工核验后释放租约'
                        : '审查跟踪已取消，需核验现场',
            });
        };

        const onAbort = () => {
            void stopAndMarkRecovery('cancel');
        };
        if (watchSignal.aborted) onAbort();
        else watchSignal.addEventListener('abort', onAbort, { once: true });

        const timeoutTimer = setTimeout(() => {
            void stopAndMarkRecovery('timeout');
        }, AUDIT_TIMEOUT_MS);
        timeoutTimer.unref?.();
        host.auditCoordinator.setTimer(auditId, timeoutTimer);

        if (host.deps.withAuditSessionIdle) {
            void host.deps
                .withAuditSessionIdle(sessionId, requestId, watchSignal, async (finalizeSignal) => {
                    const currentLease = host.leaseLookup(auditId);
                    if (!currentLease || currentLease.state === 'released' || stopTriggered) {
                        return false;
                    }

                    const stopUnknownReason =
                        prepared.stageSession.getStopUnknownReason() ??
                        (currentLease.stageProcessActive
                            ? '子阶段进程树未能确认完全停止，已保留现场待人工核验'
                            : null);
                    if (stopUnknownReason) {
                        await host.recoveryStore
                            .markRecoveryRequired(runtime.root, {
                                kind: 'audit',
                                reason: 'RESTORE_INCOMPLETE',
                                detail: stopUnknownReason,
                            })
                            .catch(() => undefined);
                        await host.auditLifecycle.markReleasable(currentLease.auditId);
                        host.auditCoordinator.unbindStageSession(sessionId);
                        finishJob({
                            manual: false,
                            status: 'RECOVERY_REQUIRED',
                            reason: 'RESTORE_INCOMPLETE',
                            detail: stopUnknownReason,
                            auditId: currentLease.auditId,
                            sessionId,
                            created: [],
                            issues: [],
                            report: null,
                            commitRevision: null,
                            baseRevision: currentLease.baseRevision,
                            targetPath: currentLease.targetPath,
                            warnings: [stopUnknownReason],
                            message: stopUnknownReason,
                        });
                        return false;
                    }

                    const reportDiskPath = path.join(
                        runtime.root,
                        '.ai-review',
                        'audits',
                        currentLease.auditId,
                        'audit.md',
                    );
                    if (
                        !prepared.stageSession.isPublished &&
                        prepared.stageSession.getScanCount() === 0 &&
                        prepared.stageSession.hasStageFailure() &&
                        !existsSync(reportDiskPath)
                    ) {
                        await host.auditLifecycle.markReleasable(currentLease.auditId);
                        host.auditCoordinator.unbindStageSession(sessionId);
                        finishJob({
                            manual: false,
                            status: 'RECOVERY_REQUIRED',
                            reason: 'SYNC_STATE_UNKNOWN',
                            stageFailure: true,
                            detail: '全部初审子阶段执行失败且未发布任何审查报告，已保留现场待核验',
                            auditId: currentLease.auditId,
                            sessionId,
                            created: [],
                            issues: [],
                            report: null,
                            commitRevision: null,
                            baseRevision: currentLease.baseRevision,
                            targetPath: currentLease.targetPath,
                            warnings: ['全部初审子阶段失败，未生成空报告'],
                            message: '审查子阶段全部失败，需人工核验',
                        });
                        return false;
                    }

                    const result = await host.withWriteLock(runtime.root, async () => {
                        const freshSource = await sharedSourceFor(runtime);
                        const lockedLease = host.leaseLookup(auditId) ?? currentLease;
                        return finalizeIssueAudit(
                            {
                                store: runtime.store,
                                vcs: runtime.vcs,
                                log: ctx.log,
                                ...(freshSource ? { candidateSource: freshSource } : {}),
                                signal: finalizeSignal,
                                recoveryStore: host.recoveryStore,
                            },
                            {
                                auditId: lockedLease.auditId,
                                baseRevision: lockedLease.baseRevision,
                                targetPath: lockedLease.targetPath,
                                trigger: lockedLease.trigger,
                                owner: lockedLease.owner,
                                ...(lockedLease.svnUrl ? { svnUrl: lockedLease.svnUrl } : {}),
                                beforeIds: new Set(lockedLease.candidateIdsBefore),
                                ...(lockedLease.publishedIssueIds
                                    ? { publishedIssueIds: lockedLease.publishedIssueIds }
                                    : {}),
                                ...(lockedLease.stageSeal
                                    ? { stageSeal: lockedLease.stageSeal }
                                    : {}),
                                ...(lockedLease.autoFix ? { autoFix: true } : {}),
                                runError: null,
                            },
                        );
                    });
                    const latestLease = host.leaseLookup(auditId) ?? currentLease;
                    if (
                        latestLease.autoFix &&
                        result.status === 'COMMITTED' &&
                        result.commitRevision
                    ) {
                        const patchedLease = await host.auditLifecycle.patchLease(auditId, {
                            phase: 'auto_fixing',
                            stage1CommitRevision: result.commitRevision,
                            sessionId: undefined,
                        });
                        host.auditCoordinator.unbindStageSession(sessionId);
                        stage2Started = true;
                        host.auditCoordinator.clearTimer(auditId);
                        pendingStage2 = { stage1Result: result, latestLease: patchedLease };
                        return;
                    }
                    settleAuditStage1(host, ctx.id, ctx.setStage, result);
                    await applyAuditLeaseOutcome(host, runtime, latestLease, result);
                    finishJob({
                        manual: false,
                        status: result.status,
                        auditId: latestLease.auditId,
                        sessionId,
                        created: result.created,
                        issues: result.issues,
                        report: {
                            path: result.reportPath,
                            text: result.body,
                            issues: result.issues,
                        },
                        commitRevision: result.commitRevision,
                        baseRevision: latestLease.baseRevision,
                        targetPath: latestLease.targetPath,
                        warnings: result.warnings,
                        dataValidation: result.dataValidation,
                        ...(result.reason ? { reason: result.reason } : {}),
                        ...(result.detail ? { detail: result.detail } : {}),
                        message: result.message,
                    });
                })
                .then(async () => {
                    if (!pendingStage2 || settled) return;
                    const { stage1Result, latestLease } = pendingStage2;
                    const stage1CommitRevision = stage1Result.commitRevision;
                    if (!stage1CommitRevision) return;
                    const runStage2 = () =>
                        runPostAuditAutoFix({
                            host,
                            runtime,
                            auditId,
                            jobId: ctx.id,
                            stage1Outcome: {
                                manual: false,
                                status: stage1Result.status,
                                auditId: latestLease.auditId,
                                created: stage1Result.created,
                                issues: stage1Result.issues,
                                report: {
                                    path: stage1Result.reportPath,
                                    text: stage1Result.body,
                                    issues: stage1Result.issues,
                                },
                                commitRevision: stage1CommitRevision,
                                baseRevision: latestLease.baseRevision,
                                targetPath: latestLease.targetPath,
                                warnings: stage1Result.warnings,
                                dataValidation: stage1Result.dataValidation,
                            },
                            sessionId,
                            failedRunners: prepared.stageSession.getFailedRunners(),
                            log: ctx.log,
                            debugLog: ctx.debug,
                            onStage: ctx.setStage,
                            signal: watchSignal,
                            ...(trusted?.onStage1Committed
                                ? { onStage1Committed: trusted.onStage1Committed }
                                : {}),
                        });
                    const finalOutcome = trusted
                        ? await withTrustedActor(trusted, runStage2)
                        : await runStage2();
                    finishJob(finalOutcome);
                })
                .catch(async (error: unknown) => {
                    // 修复：空闲收尾监听或阶段二编排异常时绝不静默吞错导致 waitDone 死等 3 小时，立即降级租约并结算为 RECOVERY_REQUIRED。
                    if (settled || stopTriggered) return;
                    const detail = `${stage2Started ? '阶段二后置自动修复异常' : '审查会话空闲收尾监听器异常'}：${error instanceof Error ? error.message : String(error)}`;
                    ctx.log(`[stage] ${detail}`);
                    await host.auditLifecycle.markReleasable(auditId).catch(() => undefined);
                    host.auditCoordinator.unbindStageSession(sessionId);
                    finishJob({
                        manual: false,
                        status: 'RECOVERY_REQUIRED',
                        reason: 'SYNC_STATE_UNKNOWN',
                        detail,
                        auditId,
                        sessionId,
                        created: [],
                        issues: [],
                        report: null,
                        commitRevision: null,
                        baseRevision: prepared.lease.baseRevision,
                        targetPath: prepared.lease.targetPath,
                        warnings: [detail],
                        message: stage2Started
                            ? '阶段二自动修复异常，已保留现场待核验'
                            : '审查会话收尾异常，已保留现场待核验',
                    });
                });
        }

        try {
            return await waitDone;
        } finally {
            watchSignal.removeEventListener('abort', onAbort);
            host.auditCoordinator.clearTimer(auditId);
            host.auditJobFinishes.delete(ctx.id);
            host.auditJobLeases.delete(ctx.id);
        }
    });
    host.auditJobLeases.set(job.id, auditId);

    sendJson(res, 202, {
        sessionId,
        jobId: job.id,
        job,
        auditId,
        targetPath: prepared.target.targetPath,
        reportPath: `.ai-review/audits/${auditId}/audit.md`,
        baseRevision: prepared.lease.baseRevision,
        owner: prepared.owner,
    });
}
