/**
 * 托管节点中断指令恢复核验（AC-RECOVERY-01）：
 * 统一合并 `phasedRunner` 与 `session` 两套重复的未交付审查残留检测与受控清理逻辑。
 */

import { lstat, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ManagedCommand, ManagedResult, ProjectRecord } from '@dsh-review/protocol';
import type { Runtime } from '../host/api/context.js';
import { readSvnAuditUrl } from '../host/store/stage-artifacts.js';
import { sameRepoRoot } from '../host/store/recovery-store.js';
import { scheduledReviewDataStatus } from '../host/vcs/scheduled-vcs.js';
import type { ManagedJournal } from './managed-journal.js';
import { managedSource } from './managed-source.js';
import {
    objectRecord,
    unknownResult,
    type RecoveryExecutionOptions,
    type WorkspaceRuntime,
} from './types.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

function isOwnedAuditTempPath(rawPath: string, auditId: string): boolean {
    const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized) return false;
    const auditDir = `.ai-review/audits/${auditId}`;
    return (
        normalized === auditDir ||
        normalized.startsWith(`${auditDir}/`) ||
        normalized === '.ai-review/.tmp' ||
        normalized.startsWith('.ai-review/.tmp/')
    );
}

function isBusinessCleanIgnoringReviewTmp(workspace: {
    clean: boolean;
    dirtyPaths: string[];
}): boolean {
    return (
        workspace.clean ||
        (workspace.dirtyPaths.length > 0 &&
            workspace.dirtyPaths.every((p) => p === '.ai-review/.tmp'))
    );
}

async function safeRemoveOwnedAuditDir(root: string, relativePath: string): Promise<void> {
    const realRoot = await realpath(root);
    const targetAbs = path.resolve(realRoot, relativePath);
    const info = await lstat(targetAbs).catch(() => null);
    if (!info) return;
    if (info.isSymbolicLink()) {
        throw new Error(`拒绝清理符号链接路径：${relativePath}`);
    }
    const realTarget = await realpath(targetAbs);
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const rel = path.relative(norm(realRoot), norm(realTarget));
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`清理目标越界：${relativePath}`);
    }
    await rm(realTarget, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/** 统一核验并按需清理仅属于本轮未交付审查的目录（`.ai-review/audits/<auditId>` 与 `.ai-review/.tmp`）。 */
async function inspectAndCleanAuditResidue(params: {
    current: Runtime;
    auditId: string;
    discardUnpublishedAudit: boolean;
}): Promise<
    | { kind: 'clean' }
    | { kind: 'owned_residue_kept'; diagnostic: string }
    | {
          kind: 'dirty';
          workspace: { clean: boolean; dirtyPaths: string[]; message: string };
          reviewPaths?: string[];
      }
> {
    const { current, auditId, discardUnpublishedAudit } = params;
    let workspace = await current.vcs.ensureCleanWorkspace();
    const businessClean = isBusinessCleanIgnoringReviewTmp(workspace);
    let reviewData = businessClean ? await scheduledReviewDataStatus(current) : undefined;
    const onlyOwnedResidue =
        businessClean &&
        reviewData !== undefined &&
        (!workspace.clean || !reviewData.clean) &&
        reviewData.allPaths.every((p) => isOwnedAuditTempPath(p, auditId));

    if (onlyOwnedResidue) {
        if (!discardUnpublishedAudit) {
            return {
                kind: 'owned_residue_kept',
                diagnostic: `工作副本仅残留本轮未交付审查目录（.ai-review/audits/${auditId}/），未触及业务代码。如需保留请先人工备份，或勾选「同时清理本轮未交付审查目录」后重新核验恢复。`,
            };
        }
        await safeRemoveOwnedAuditDir(current.root, `.ai-review/audits/${auditId}`);
        await safeRemoveOwnedAuditDir(current.root, '.ai-review/.tmp');
        workspace = await current.vcs.ensureCleanWorkspace();
        reviewData = await scheduledReviewDataStatus(current);
    }

    if (workspace.clean && reviewData?.clean) {
        return { kind: 'clean' };
    }
    return {
        kind: 'dirty',
        workspace,
        ...(reviewData?.paths ? { reviewPaths: reviewData.paths } : {}),
    };
}

async function recoverUncommittedAudit(params: {
    runtime: WorkspaceRuntime;
    journal: ManagedJournal;
    command: ManagedCommand;
    checkpoint: Record<string, unknown> | null;
    session?: { auditId: string; sessionId: string };
    auditId?: string;
    options?: RecoveryExecutionOptions;
}): Promise<{ handled: true; result: ManagedResult } | { handled: false; diagnostic?: string }> {
    const { runtime, journal, command, checkpoint, session, auditId, options } = params;
    const discard = options?.discardUnpublishedAudit === true;
    const lease = typeof auditId === 'string' ? runtime.api.leaseLookup(auditId) : undefined;
    if (discard && lease?.phase && lease.phase !== 'auditing') {
        return {
            handled: true,
            result: {
                outcome: {
                    ...unknownResult(
                        '阶段一审查已提交并进入自动修复阶段，禁止清理审查目录；请通过 audit-finalize 收口或核验已提交记录',
                    ).outcome,
                    auditId: lease.auditId,
                },
                delivery: { state: 'unknown' },
            },
        };
    }

    const phasedRunner =
        command.operation === 'audit' &&
        lease &&
        !lease.sessionId &&
        lease.commandId === command.commandId &&
        sameRepoRoot(lease.root, runtime.root) &&
        lease.trigger === (command.scheduledAudit ? 'scheduled' : 'manual')
            ? lease
            : undefined;

    if (phasedRunner) {
        let diagnostic = '没有足够证据证明原执行结果；请保留现场并人工核验，不会重跑业务操作';
        const releaseStarted = checkpoint?.phase === 'runner_releasing';
        const current = await runtime.api.runtimeFor(new URL('http://managed/'));
        const baseOk =
            !phasedRunner.commitOutcomeUnknown &&
            (phasedRunner.state === 'releasable' ||
                (phasedRunner.state === 'released' && releaseStarted)) &&
            (await current.vcs.getCurrentBase()) === phasedRunner.baseRevision &&
            (current.vcsType !== 'svn' ||
                Boolean(
                    phasedRunner.svnUrl &&
                        (await readSvnAuditUrl(current.root)) === phasedRunner.svnUrl &&
                        (
                            await (
                                await managedSource(current.root, current.vcsType)
                            ).source.snapshotId()
                        )?.endsWith(`@${phasedRunner.baseRevision}`),
                ));
        if (baseOk) {
            const inspected = await inspectAndCleanAuditResidue({
                current,
                auditId: phasedRunner.auditId,
                discardUnpublishedAudit: discard,
            });
            if (inspected.kind === 'owned_residue_kept') {
                diagnostic = inspected.diagnostic;
            } else if (inspected.kind === 'clean') {
                journal.checkpoint(command.commandId, {
                    phase: 'runner_releasing',
                    auditId: phasedRunner.auditId,
                });
                if (phasedRunner.state !== 'released') {
                    await runtime.api.leaseTransition(phasedRunner.auditId, 'released');
                }
                const recovered: ManagedResult = {
                    outcome: {
                        status: 'ABORTED',
                        reason: 'CANCELLED',
                        auditId: phasedRunner.auditId,
                        baseRevision: phasedRunner.baseRevision,
                        message: discard
                            ? '已清理本轮未交付审查目录、核验工作副本安全并释放租约'
                            : '已核验原 Runner 的工作副本安全并释放租约',
                    },
                    delivery: { state: 'not_required' },
                };
                journal.checkpoint(command.commandId, { phase: 'finished', result: recovered });
                return { handled: true, result: recovered };
            }
        }
        return {
            handled: true,
            result: {
                outcome: { ...unknownResult(diagnostic).outcome, auditId: phasedRunner.auditId },
                delivery: { state: 'unknown' },
            },
        };
    }

    if (session && !command.scheduledAudit && command.operation === 'audit') {
        const sessionLease = runtime.api.leaseLookup(session.auditId);
        const releaseStarted = checkpoint?.phase === 'session_releasing';
        if (
            sessionLease &&
            sameRepoRoot(sessionLease.root, runtime.root) &&
            sessionLease.trigger === 'manual' &&
            sessionLease.sessionId === session.sessionId &&
            !sessionLease.commitOutcomeUnknown &&
            (sessionLease.state !== 'released' || releaseStarted)
        ) {
            const current = await runtime.api.runtimeFor(new URL('http://managed/'));
            const revision = await current.vcs.getCurrentBase();
            const shared =
                current.vcsType === 'svn'
                    ? await (await managedSource(current.root, current.vcsType)).source.snapshotId()
                    : null;
            if (
                revision !== sessionLease.baseRevision ||
                (current.vcsType === 'svn' && !shared?.endsWith(`@${revision}`))
            ) {
                return {
                    handled: false,
                    diagnostic: '工作副本的版本与原审查基线不一致，请核验变更后重试恢复。',
                };
            }
            const inspected = await inspectAndCleanAuditResidue({
                current,
                auditId: sessionLease.auditId,
                discardUnpublishedAudit: discard,
            });
            if (inspected.kind === 'owned_residue_kept') {
                return {
                    handled: true,
                    result: {
                        outcome: { ...unknownResult(inspected.diagnostic).outcome, ...session },
                        delivery: { state: 'unknown' },
                    },
                };
            }
            if (inspected.kind === 'dirty') {
                const paths = (inspected.reviewPaths ?? inspected.workspace.dirtyPaths).slice(0, 5);
                const diagnostic =
                    !inspected.workspace.clean && !paths.length
                        ? inspected.workspace.message
                        : `工作副本仍有待处理的改动${paths.length ? `（${paths.join('、')}）` : ''}。请在执行节点保留并处理这些改动，再重试核验。`;
                return {
                    handled: true,
                    result: {
                        outcome: { ...unknownResult(diagnostic).outcome, ...session },
                        delivery: { state: 'unknown' },
                    },
                };
            }
            if (runtime.api.hasActiveAuditWork(sessionLease.auditId)) {
                const active = unknownResult('审查阶段或收尾仍在执行，须等待停止后再核验。');
                return {
                    handled: true,
                    result: {
                        outcome: { ...active.outcome, ...session },
                        delivery: active.delivery,
                    },
                };
            }
            journal.checkpoint(command.commandId, {
                phase: 'session_releasing',
                ...session,
            });
            if (sessionLease.state !== 'released') {
                await runtime.api.leaseTransition(sessionLease.auditId, 'released');
            }
            const recovered: ManagedResult = {
                outcome: {
                    status: 'ABORTED',
                    reason: 'CANCELLED',
                    ...session,
                    message: discard
                        ? '已确认会话停止、清理本轮未交付审查目录并释放审查占用'
                        : '已确认会话停止且工作副本无本轮遗留改动，审查占用已释放',
                },
                delivery: { state: 'not_required' },
            };
            journal.checkpoint(command.commandId, { phase: 'finished', result: recovered });
            return { handled: true, result: recovered };
        }
    }

    return { handled: false };
}

export async function recoverManagedCommand(params: {
    registry: WorkspaceRegistry;
    journal: ManagedJournal;
    command: ManagedCommand;
    previous: ManagedResult | undefined;
    project: ProjectRecord;
    options?: RecoveryExecutionOptions;
}): Promise<ManagedResult> {
    const { registry, journal, command, previous, project, options } = params;
    if (command.operation === 'audit-self-test') {
        const checkpoint = journal.recoveryData(command.commandId);
        return (
            (checkpoint?.result as ManagedResult | undefined) ?? {
                outcome: {
                    status: 'ABORTED',
                    reason: 'NODE_RESTARTED',
                    step: checkpoint?.step ?? 'coordinator',
                    message: '自检执行中断，请重新发起自检',
                },
                delivery: { state: 'not_required' },
            }
        );
    }
    if (command.operation === 'recovery-clear') {
        const checkpoint = journal.recoveryData(command.commandId);
        return (
            (checkpoint?.result as ManagedResult | undefined) ?? {
                outcome: {
                    status: 'ABORTED',
                    reason: 'NODE_RESTARTED',
                    cleared: false,
                    message: '恢复核验指令执行中断，未产生业务提交；请重新发起核验',
                },
                delivery: { state: 'not_required' },
            }
        );
    }
    const runtime = await registry.runtime(project);
    return runtime.api.withWriteLock(runtime.root, async () => {
        let checkpoint = journal.recoveryData(command.commandId);
        if (!previous && !checkpoint && journal.get(command.commandId)?.phase === 'accepted') {
            checkpoint = { phase: 'not_started', workspaceId: project.workspaceId };
            journal.checkpoint(command.commandId, checkpoint);
        }
        await registry.checkTarget(runtime);
        const saved = objectRecord(checkpoint?.result) as unknown as ManagedResult;
        const result = saved?.outcome
            ? structuredClone(saved)
            : previous?.outcome.status !== 'RECOVERY_REQUIRED'
              ? structuredClone(previous)
              : undefined;
        const commit =
            result?.delivery.commitRevision ??
            (await runtime.delivery.findCommandCommit(command.commandId));
        const blocking = runtime.api.auditLifecycle.blockingLeaseFor(runtime.root);
        const originalLease = blocking?.commandId === command.commandId ? blocking : undefined;
        const sessionId =
            result?.outcome.sessionId ??
            checkpoint?.sessionId ??
            previous?.outcome.sessionId ??
            originalLease?.sessionId;
        const auditId =
            result?.outcome.auditId ??
            checkpoint?.auditId ??
            previous?.outcome.auditId ??
            originalLease?.auditId;
        const session =
            typeof sessionId === 'string' && typeof auditId === 'string'
                ? { auditId, sessionId }
                : undefined;

        if (!commit) {
            if (checkpoint?.phase === 'finished' && result?.delivery.state === 'not_required') {
                return result;
            }
            const auditRecovered = await recoverUncommittedAudit({
                runtime,
                journal,
                command,
                checkpoint,
                ...(session ? { session } : {}),
                ...(typeof auditId === 'string' ? { auditId } : {}),
                ...(options ? { options } : {}),
            });
            if (auditRecovered.handled) return auditRecovered.result;
            const diagnostic =
                auditRecovered.diagnostic ??
                '没有足够证据证明原执行结果；请保留现场并人工核验，不会重跑业务操作';
            if (result?.delivery.state === 'not_required') return result;
            if (
                checkpoint?.phase === 'not_started' &&
                (!previous || previous.outcome.status === 'RECOVERY_REQUIRED') &&
                !runtime.api.auditLifecycle.blockingLeaseFor(runtime.root)
            ) {
                const current = await runtime.api.runtimeFor(new URL('http://managed/'));
                const clean = await current.vcs.ensureCleanWorkspace();
                if (clean.clean) {
                    return {
                        outcome: {
                            status: 'ABORTED',
                            reason: command.operation === 'approve' ? 'COMMIT_FAILED' : 'CANCELLED',
                            message: '原指令未进入业务执行，已核验工作副本安全；不会重跑业务操作',
                        },
                        delivery: { state: 'not_required' },
                    };
                }
            }
            const unresolved = unknownResult(diagnostic);
            if (session) unresolved.outcome = { ...unresolved.outcome, ...session };
            return unresolved;
        }

        const restored = result ?? {
            outcome: {
                status: 'RECOVERY_REQUIRED',
                reason: 'EXECUTION_OUTCOME_UNKNOWN',
                commitRevision: commit,
                detail: '已找到原指令的提交，但缺少完整业务结果，不能仅据提交标记推断执行成功',
            },
            delivery: { state: 'pending' as const, commitRevision: commit },
        };
        if (session) restored.outcome = { ...restored.outcome, ...session };
        if (restored.outcome.status === 'RECOVERY_REQUIRED') {
            return { ...restored, delivery: { state: 'unknown', commitRevision: commit } };
        }
        restored.delivery = await runtime.delivery.deliver(commit);
        journal.checkpoint(command.commandId, { phase: 'finished', result: restored });
        return restored;
    });
}
