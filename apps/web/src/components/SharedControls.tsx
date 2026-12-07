import { useEffect, useState } from 'react';
import {
    approvalStageLabel,
    approvalStageStatusLabel,
    AUDIT_STAGE1_ORDER,
    AUDIT_STAGE2_ORDER,
    AUDIT_STAGE_ORDER,
    auditStageLabel,
    normalizeAuditMode,
    type ApprovalStage,
    type AuditLeaseSummary,
    type AuditMode,
    type AuditStage,
    type CommandStage,
    type CommandStageEntry,
} from '@dsh-review/protocol';
import badgeStyles from '../styles/Badge.module.css';
import s from '../styles/Common.module.css';
import { time } from './Common.js';

export function AuditModeSelect({
    value,
    onChange,
    disabled,
}: {
    value?: AuditMode;
    onChange: (mode: AuditMode) => void;
    disabled?: boolean;
}) {
    return (
        <label>
            审查模式
            <select
                value={normalizeAuditMode(value)}
                disabled={disabled}
                onChange={(event) => onChange(event.target.value as AuditMode)}
            >
                <option value="economy">经济模式（批量复核与批量补丁）</option>
                <option value="deep">重度模式（逐条独立复核与逐条补丁）</option>
            </select>
        </label>
    );
}

export function AuditLeaseBanner({
    projectName,
    lease,
    online,
    projectEnabled,
    pending,
    onFinalize,
    onRelease,
}: {
    projectName?: string;
    lease: AuditLeaseSummary;
    online: boolean;
    projectEnabled: boolean;
    pending: boolean;
    onFinalize: (auditId: string) => void;
    onRelease: (payload: {
        auditId: string;
        confirmStopped: true;
        confirmCommitChecked?: true;
    }) => void;
}) {
    const [armedFinalize, setArmedFinalize] = useState(false);
    const [armedRelease, setArmedRelease] = useState(false);

    const leaseResetKey = `${lease.auditId}:${lease.state}:${String(Boolean(lease.commitOutcomeUnknown))}`;
    useEffect(() => {
        if (!leaseResetKey) return;
        setArmedFinalize(false);
        setArmedRelease(false);
    }, [leaseResetKey]);

    const active = lease.state === 'active' && !lease.commitOutcomeUnknown;
    const inStage2 = Boolean(lease.phase && lease.phase !== 'auditing');
    const phaseLabel =
        lease.phase === 'auto_fixing'
            ? '阶段二：AI 自动修复执行中'
            : lease.phase === 'finalizing_report'
              ? '阶段二：审查报告回写中'
              : null;
    const disabled = !online || !projectEnabled || pending;

    return (
        <div className={s.notice} role="status">
            <strong>
                {projectName ? `${projectName} · ` : ''}
                {lease.commitOutcomeUnknown
                    ? inStage2
                        ? '阶段二自动修复提交待核验'
                        : '审查提交待核验'
                    : active
                      ? (phaseLabel ?? '审查执行中（共享写互斥）')
                      : inStage2
                        ? '阶段二自动修复待对账收口（共享写已阻塞）'
                        : '审查租约待确认（共享写已阻塞）'}
            </strong>
            <span>
                {lease.auditId} · 始于 {time(lease.createdAt)} · 基线{' '}
                {lease.baseRevision.slice(0, 12)}
                {lease.autoFix ? ' · 允许 AI 自动修复' : ''}
                {lease.sessionId ? ` · 会话 ${lease.sessionId.slice(0, 12)}` : ''}
            </span>
            <div className={s.actions}>
                {!lease.commitOutcomeUnknown && (
                    <button
                        type="button"
                        className={s.primary}
                        disabled={disabled}
                        onClick={() => {
                            if (active && !armedFinalize) {
                                setArmedFinalize(true);
                                return;
                            }
                            onFinalize(lease.auditId);
                        }}
                    >
                        {active && armedFinalize
                            ? '确认收尾（审查仍在执行）'
                            : inStage2
                              ? '对账收口并释放租约'
                              : '收尾并提交候选'}
                    </button>
                )}
                {!active && !inStage2 && (
                    <button
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                            if (!armedRelease) {
                                setArmedRelease(true);
                                return;
                            }
                            onRelease({
                                auditId: lease.auditId,
                                confirmStopped: true,
                                ...(lease.commitOutcomeUnknown
                                    ? { confirmCommitChecked: true as const }
                                    : {}),
                            });
                        }}
                    >
                        {armedRelease ? '再次确认释放租约' : '释放租约'}
                    </button>
                )}
            </div>
        </div>
    );
}

export function ApprovalStageBar({
    stage,
    stages,
}: {
    stage?: CommandStage;
    stages?: readonly CommandStageEntry[];
}) {
    if (stages && stages.length > 0) {
        // 中央模式含 deliver 阶段时与 commit 合并展示为第 6 步“原子提交与远端交付”，保持 6 步视图对齐契约。
        const deliverEntry = stages.find((entry) => entry.stage === 'deliver');
        const visibleStages = stages
            .filter((entry) => entry.stage !== 'deliver')
            .map((entry) => {
                if (entry.stage !== 'commit' || !deliverEntry) {
                    return {
                        key: entry.stage,
                        title: approvalStageLabel(entry.stage as ApprovalStage),
                        status: entry.status,
                        detail: entry.detail,
                    };
                }
                const combinedStatus =
                    entry.status === 'failed' || deliverEntry.status === 'failed'
                        ? 'failed'
                        : entry.status === 'running' || deliverEntry.status === 'running'
                          ? 'running'
                          : deliverEntry.status === 'completed'
                            ? 'completed'
                            : entry.status;
                return {
                    key: 'commit-deliver',
                    title: '原子提交与远端交付',
                    status: combinedStatus,
                    detail: deliverEntry.detail ?? entry.detail,
                };
            });
        return (
            <section className={s.stageBar} aria-label="审批执行阶段进度">
                {visibleStages.map((entry, idx) => (
                    <div
                        key={entry.key}
                        className={`${s.stageItem} ${
                            entry.status === 'running'
                                ? s.stageRunning
                                : entry.status === 'completed'
                                  ? s.stageCompleted
                                  : entry.status === 'failed'
                                    ? s.stageFailed
                                    : entry.status === 'skipped'
                                      ? s.stageSkipped
                                      : ''
                        }`}
                    >
                        <b>
                            {idx + 1}. {entry.title}
                        </b>
                        <small>
                            {approvalStageStatusLabel(entry.status)}
                            {entry.detail ? ` · ${entry.detail}` : ''}
                        </small>
                    </div>
                ))}
            </section>
        );
    }
    if (stage) {
        return (
            <div className={s.actions}>
                <span className={`${badgeStyles.badge} ${badgeStyles.active}`}>
                    当前阶段：{approvalStageLabel(stage as ApprovalStage)}
                </span>
            </div>
        );
    }
    return null;
}

export function AuditStageBar({
    stage,
    stages,
}: {
    stage?: CommandStage;
    stages?: readonly CommandStageEntry[];
}) {
    if (stages && stages.length > 0) {
        const byStage = new Map(stages.map((entry) => [entry.stage, entry]));
        const hasStage2 = AUDIT_STAGE2_ORDER.some((key) => byStage.has(key));
        const hasDeliver = byStage.has('deliver');
        const visibleKeys: readonly AuditStage[] = hasStage2
            ? AUDIT_STAGE_ORDER
            : hasDeliver
              ? [...AUDIT_STAGE1_ORDER, 'deliver']
              : AUDIT_STAGE1_ORDER;
        const ordered = visibleKeys.map((key) => {
            const entry = byStage.get(key);
            return {
                key,
                title: auditStageLabel(key),
                status: entry?.status ?? 'pending',
                detail: entry?.detail,
            };
        });
        return (
            <section
                className={s.stageBar}
                aria-label={hasStage2 ? '审查与自动修复阶段进度' : '审查阶段进度'}
            >
                {ordered.map((entry, idx) => (
                    <div
                        key={entry.key}
                        className={`${s.stageItem} ${
                            entry.status === 'running'
                                ? s.stageRunning
                                : entry.status === 'completed'
                                  ? s.stageCompleted
                                  : entry.status === 'failed'
                                    ? s.stageFailed
                                    : entry.status === 'skipped'
                                      ? s.stageSkipped
                                      : ''
                        }`}
                    >
                        <b>
                            {idx + 1}. {entry.title}
                        </b>
                        <small>
                            {approvalStageStatusLabel(entry.status)}
                            {entry.detail ? ` · ${entry.detail}` : ''}
                        </small>
                    </div>
                ))}
            </section>
        );
    }
    if (stage) {
        return (
            <div className={s.actions}>
                <span className={`${badgeStyles.badge} ${badgeStyles.active}`}>
                    当前阶段：{auditStageLabel(stage as AuditStage)}
                </span>
            </div>
        );
    }
    return null;
}
