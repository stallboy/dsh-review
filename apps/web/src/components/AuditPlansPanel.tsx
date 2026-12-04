import { useContext, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    DEFAULT_AUDIT_MODE,
    normalizeAuditMode,
    type AuditPlanSettings,
} from '@dsh-review/protocol';
import {
    deleteAuditPlan,
    encodePathSegment,
    listReviewUsers,
    saveAuditPlan,
    setAuditPlanEnabled,
    type AuditPlan,
    type ProjectDetail,
} from '../api.js';
import s from '../styles/Common.module.css';
import sched from '../styles/Schedule.module.css';
import { AuditPlanEditorForm, BROWSER_TIME_ZONE, describePlan } from './AuditPlanEditorForm.js';
import { Badge, Empty, ErrorBox, Panel, time, UserContext } from './Common.js';

function settingsForPlan({
    name,
    enabled,
    startTime,
    timeZone,
    recurrence,
    note,
    auditMode,
    autoFix,
    reviewIdentity,
}: AuditPlan): AuditPlanSettings {
    return {
        name,
        enabled,
        startTime,
        timeZone,
        recurrence,
        note,
        auditMode: normalizeAuditMode(auditMode),
        autoFix: Boolean(autoFix),
        ...(reviewIdentity ? { reviewIdentity } : {}),
    };
}

export function AuditPlansPanel({
    projectId,
    plans,
    supportsAuditAutoFix,
}: {
    projectId: string;
    plans: AuditPlan[];
    supportsAuditAutoFix?: boolean;
}) {
    const user = useContext(UserContext);
    const client = useQueryClient();
    const usersQuery = useQuery({
        queryKey: ['review-users'],
        queryFn: ({ signal }) => listReviewUsers(signal),
        staleTime: 30_000,
    });
    const reviewUsers = [
        ...new Set([
            ...(usersQuery.data?.users.map((item) => item.reviewIdentity) ?? []),
            ...(user.reviewIdentity ? [user.reviewIdentity] : []),
        ]),
    ];
    const [editing, setEditing] = useState<{
        plan?: Pick<AuditPlan, 'planId' | 'version'>;
        settings: AuditPlanSettings;
    } | null>(null);
    const [status, setStatus] = useState('');
    const mutate = useMutation({
        mutationFn: async (
            action:
                | { settings: AuditPlanSettings; plan?: Pick<AuditPlan, 'planId' | 'version'> }
                | { planId: string; enabled: boolean }
                | { deleteId: string },
        ) => {
            if ('deleteId' in action) {
                await deleteAuditPlan(projectId, action.deleteId);
                return { deleteId: action.deleteId };
            }
            if ('enabled' in action) {
                return setAuditPlanEnabled(projectId, action.planId, action.enabled);
            }
            return saveAuditPlan(projectId, action.settings, action.plan);
        },
        onSuccess: async (result) => {
            const queryKey = ['project', projectId];
            await client.cancelQueries({ queryKey, exact: true });
            client.setQueryData<ProjectDetail>(queryKey, (current) => {
                if (!current) return current;
                const currentPlans = current.auditPlans;
                if ('deleteId' in result) {
                    return {
                        ...current,
                        auditPlans: currentPlans.filter((plan) => plan.planId !== result.deleteId),
                    };
                }
                const updated = result.auditPlan;
                return {
                    ...current,
                    auditPlans: currentPlans.some((plan) => plan.planId === updated.planId)
                        ? currentPlans.map((plan) =>
                              plan.planId === updated.planId ? updated : plan,
                          )
                        : [...currentPlans, updated],
                };
            });
            setEditing(null);
            setStatus('deleteId' in result ? '计划已删除' : '计划已保存');
            void client.invalidateQueries({ queryKey, exact: true });
        },
    });

    const busy = mutate.isPending;
    const actionsDisabled = busy || Boolean(editing);

    return (
        <Panel
            title="定时审查"
            extra={
                <button
                    type="button"
                    className={s.primary}
                    disabled={actionsDisabled}
                    onClick={() => {
                        mutate.reset();
                        setStatus('');
                        setEditing({
                            settings: {
                                name: '',
                                enabled: true,
                                startTime: '02:00',
                                timeZone: BROWSER_TIME_ZONE,
                                recurrence: { kind: 'daily' },
                                note: '',
                                auditMode: DEFAULT_AUDIT_MODE,
                                autoFix: false,
                                ...(user.reviewIdentity
                                    ? { reviewIdentity: user.reviewIdentity }
                                    : {}),
                            },
                        });
                    }}
                >
                    新增计划
                </button>
            }
        >
            {!editing && <ErrorBox error={mutate.error} />}
            {status && (
                <p className={sched.scheduleStatus} role="status">
                    {status}
                </p>
            )}
            {editing && (
                <AuditPlanEditorForm
                    isEdit={Boolean(editing.plan)}
                    draft={editing.settings}
                    reviewUsers={reviewUsers}
                    defaultReviewIdentity={user.reviewIdentity}
                    supportsAuditAutoFix={supportsAuditAutoFix}
                    busy={busy}
                    error={mutate.error}
                    onChange={(values) =>
                        setEditing(
                            (current) =>
                                current && {
                                    ...current,
                                    settings: { ...current.settings, ...values },
                                },
                        )
                    }
                    onSubmit={() => {
                        setStatus('');
                        mutate.mutate({
                            plan: editing.plan,
                            settings: {
                                ...editing.settings,
                                timeZone: editing.settings.timeZone.trim(),
                            },
                        });
                    }}
                    onCancel={() => {
                        mutate.reset();
                        setEditing(null);
                    }}
                />
            )}
            {plans.length > 0 ? (
                <ul className={sched.scheduleList}>
                    {plans.map((plan) => {
                        const run = plan.lastRun;
                        return (
                            <li key={plan.planId}>
                                <article className={sched.schedulePlan}>
                                    <div className={sched.schedulePlanHead}>
                                        <div>
                                            <h3>{plan.name}</h3>
                                            <p>{describePlan(plan)}</p>
                                            {plan.autoFixUnsupported && (
                                                <small className={s.dangerText}>
                                                    当前执行节点不支持审查后置自动修复，到期轮次将自动跳过，升级节点后生效。
                                                </small>
                                            )}
                                        </div>
                                        <small>{plan.enabled ? '已启用' : '已暂停'}</small>
                                    </div>
                                    {plan.note && (
                                        <details className={sched.scheduleRequirements}>
                                            <summary>审查要求</summary>
                                            <p>{plan.note}</p>
                                        </details>
                                    )}
                                    <div className={sched.scheduleSummary}>
                                        <p>
                                            下次审查{' '}
                                            {plan.nextRunAt
                                                ? time(plan.nextRunAt, plan.timeZone)
                                                : '暂无安排'}
                                        </p>
                                        <div className={s.actions}>
                                            <p>
                                                最近一次计划 {time(run?.scheduledAt, plan.timeZone)}
                                            </p>
                                            {run && <Badge value={run.state} />}
                                            {run?.commandId && (
                                                <Link
                                                    to={`/tasks?projectId=${encodePathSegment(projectId)}`}
                                                >
                                                    查看项目任务
                                                </Link>
                                            )}
                                        </div>
                                        {run?.reason && <p>{run.reason}</p>}
                                    </div>
                                    <div className={s.actions}>
                                        <button
                                            type="button"
                                            disabled={actionsDisabled}
                                            onClick={() => {
                                                mutate.reset();
                                                setStatus('');
                                                setEditing({
                                                    plan: {
                                                        planId: plan.planId,
                                                        version: plan.version,
                                                    },
                                                    settings: settingsForPlan(plan),
                                                });
                                            }}
                                        >
                                            编辑
                                        </button>
                                        <button
                                            type="button"
                                            disabled={actionsDisabled}
                                            onClick={() => {
                                                setStatus('');
                                                mutate.mutate({
                                                    planId: plan.planId,
                                                    enabled: !plan.enabled,
                                                });
                                            }}
                                        >
                                            {plan.enabled ? '暂停' : '恢复'}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={actionsDisabled}
                                            onClick={() => {
                                                if (
                                                    window.confirm(
                                                        `删除「${plan.name}」？已受理的审查会继续执行。`,
                                                    )
                                                ) {
                                                    setStatus('');
                                                    mutate.mutate({ deleteId: plan.planId });
                                                }
                                            }}
                                        >
                                            删除
                                        </button>
                                    </div>
                                </article>
                            </li>
                        );
                    })}
                </ul>
            ) : (
                !editing && <Empty>暂无定时计划</Empty>
            )}
            {plans.length > 0 && (
                <p className={sched.scheduleStatus}>
                    到达设定时间后最多等待 30 分钟。到期未受理时跳过本轮。
                </p>
            )}
        </Panel>
    );
}
