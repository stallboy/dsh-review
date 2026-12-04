import { createContext, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
    APPROVAL_STAGE_LABELS,
    APPROVAL_STAGE_STATUS_LABELS,
    AUDIT_AUTO_FIX_OUTCOME_LABELS,
    AUDIT_STAGE_LABELS,
    CANDIDATE_HEALTH_LABELS,
    COMMENT_STATUS_LABELS,
    extractFailedGateResults,
    healthLabel,
    ISSUE_RESOLUTION_LABELS,
    ISSUE_VERIFICATION_LABELS,
    issueKindLabel,
    OUTCOME_LABELS,
    outcomeLabel,
    resolutionLabel,
    REVIEW_STATUS_LABELS,
    reviewStatusLabel,
    summarizeGateFailureOutput,
    verificationLabel,
} from '@dsh-review/protocol';
import { encodePathSegment, request, type ProjectView, type Session } from '../api.js';
import badgeStyles from '../styles/Badge.module.css';
import s from '../styles/Common.module.css';

const DEFAULT_USER: Session['user'] = { userId: '', username: '', reviewIdentity: '' };
export const UserContext = createContext<Session['user']>(DEFAULT_USER);

export const labels: Record<string, string> = {
    ...COMMENT_STATUS_LABELS,
    ...APPROVAL_STAGE_LABELS,
    ...AUDIT_STAGE_LABELS,
    ...AUDIT_AUTO_FIX_OUTCOME_LABELS,
    ...APPROVAL_STAGE_STATUS_LABELS,
    ...OUTCOME_LABELS,
    ...REVIEW_STATUS_LABELS,
    ...ISSUE_VERIFICATION_LABELS,
    ...ISSUE_RESOLUTION_LABELS,
    ...CANDIDATE_HEALTH_LABELS,
    repair: '补丁修复',
    confirm: '文字方案',
    online: '在线',
    paused: '已暂停',
    failed_attempt: '验证失败',
    queued: '排队中',
    dispatched: '已分派',
    accepted: '已受理',
    executing: '执行中',
    completed: '已结束',
    recovery_required: '待核验',
    waiting: '等待执行条件',
    skipped: '已跳过',
    synced: '已同步',
    stale: '同步延迟',
    offline: '离线',
    not_synced: '未同步',
    delivered: '已交付远端',
    not_required: '无需交付',
    conflict: '交付冲突',
    unknown: '结果待核验',
};

export const label = (value: string): string => labels[value] ?? value;

export const time = (value?: string | null, timeZone?: string): string =>
    value ? new Date(value).toLocaleString('zh-CN', { hour12: false, timeZone }) : '尚无记录';

export const message = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

export const candidateUrl = (projectId: string, id: string): string =>
    `/projects/${encodePathSegment(projectId)}/candidates/${id.split('/').map(encodeURIComponent).join('/')}`;

export type BadgeDomain =
    | 'status'
    | 'verification'
    | 'resolution'
    | 'health'
    | 'outcome'
    | 'kind'
    | 'delivery';

export type BadgeTone =
    | 'neutral'
    | 'warning'
    | 'caution'
    | 'danger'
    | 'purple'
    | 'info'
    | 'success'
    | 'verified'
    | 'muted'
    | 'paused'
    | 'active';

const VALUE_TONE_MAP: Readonly<Record<string, BadgeTone>> = {
    open: 'warning',
    pending: 'warning',
    queued: 'warning',
    accepted: 'warning',
    waiting: 'warning',
    recovery_required: 'caution',
    conflict: 'caution',
    RECOVERY_REQUIRED: 'caution',
    FALLBACK_TO_OPEN: 'caution',
    stale: 'caution',
    failed_attempt: 'danger',
    REPAIR_FAILED: 'danger',
    broken: 'danger',
    ABORTED: 'danger',
    VALIDATION_FAILED: 'danger',
    human_takeover: 'purple',
    in_progress: 'purple',
    awaiting: 'info',
    closed: 'success',
    approved: 'success',
    auto_fixed: 'info',
    committed: 'success',
    fallback_triage: 'neutral',
    fallback_conflict: 'caution',
    fallback_gate_failed: 'danger',
    fallback_guardrail: 'muted',
    fallback_skipped: 'muted',
    delivered: 'success',
    COMMITTED: 'success',
    synced: 'success',
    SUCCEEDED: 'success',
    online: 'success',
    rejected: 'muted',
    external_verified: 'verified',
    resolved: 'verified',
    paused: 'paused',
    executing: 'active',
    dispatched: 'active',
};

export function resolveBadgeTone(value: string, tone?: BadgeTone): BadgeTone {
    return tone ?? VALUE_TONE_MAP[value] ?? 'neutral';
}

export function Badge({
    value,
    delivery = false,
    kind = false,
    domain,
    tone,
    children,
}: {
    value: string;
    delivery?: boolean;
    kind?: boolean;
    domain?: BadgeDomain;
    tone?: BadgeTone;
    children?: ReactNode;
}) {
    const resolvedDomain: BadgeDomain | undefined =
        domain ?? (kind ? 'kind' : delivery ? 'delivery' : undefined);
    let text: ReactNode = children;
    if (text === undefined) {
        switch (resolvedDomain) {
            case 'status':
                text = reviewStatusLabel(value);
                break;
            case 'verification':
                text = verificationLabel(value);
                break;
            case 'resolution':
                text = resolutionLabel(value);
                break;
            case 'health':
                text = healthLabel(value);
                break;
            case 'outcome':
                text = outcomeLabel(value);
                break;
            case 'kind':
                text = issueKindLabel(value);
                break;
            case 'delivery':
                text = value === 'pending' ? '待交付远端' : label(value);
                break;
            default:
                text = label(value);
                break;
        }
    }
    const toneClass = badgeStyles[resolveBadgeTone(value, tone)] ?? '';
    return <span className={`${badgeStyles.badge} ${toneClass}`}>{text}</span>;
}

export function ErrorBox({ error }: { error: unknown }) {
    return error ? (
        <div className={s.error} role="alert">
            {message(error)}
        </div>
    ) : null;
}

export function Empty({ children }: { children: ReactNode }) {
    return (
        <div className={s.empty}>
            <span className={s.emptyMark}>◇</span>
            {children}
        </div>
    );
}

export function Heading({
    eyebrow,
    title,
    children,
    actions,
}: {
    eyebrow: string;
    title: string;
    children?: ReactNode;
    actions?: ReactNode;
}) {
    return (
        <div className={s.heading}>
            <div>
                <div className={s.eyebrow}>{eyebrow}</div>
                <h1>{title}</h1>
                {children && <p>{children}</p>}
            </div>
            <div className={s.actions}>{actions}</div>
        </div>
    );
}

export function Panel({
    title,
    children,
    extra,
}: {
    title: string;
    children: ReactNode;
    extra?: ReactNode;
}) {
    return (
        <section className={s.panel}>
            <div className={s.panelHead}>
                <h2>{title}</h2>
                {extra}
            </div>
            {children}
        </section>
    );
}

export function FailedGatesSummary({ outcome }: { outcome: unknown }) {
    const failed = extractFailedGateResults(outcome);
    if (failed.length === 0) return null;
    const withOutput = failed.filter((item) => item.outputTail);
    return (
        <div className={s.fullWidth}>
            {failed.map((item, idx) => {
                const brief = summarizeGateFailureOutput(item.outputTail);
                const statusText = item.timedOut
                    ? '超时'
                    : item.exitCode !== null
                      ? `exit ${String(item.exitCode)}`
                      : '失败';
                return (
                    <div key={`${item.command}-${String(idx)}`} className={s.mtXs}>
                        <code>{item.command}</code>（{statusText}）{brief ? `：${brief}` : ''}
                    </div>
                );
            })}
            {withOutput.length > 0 && (
                <details className={s.mtSm}>
                    <summary>查看门禁输出</summary>
                    <pre className={s.logs}>
                        {withOutput
                            .map((item) => `$ ${item.command}\n${item.outputTail ?? ''}`)
                            .join('\n\n')}
                    </pre>
                </details>
            )}
        </div>
    );
}

export function useProjects() {
    return useQuery({
        queryKey: ['projects'],
        queryFn: ({ signal }) =>
            request<{ projects: ProjectView[] }>('/projects', 'GET', undefined, signal),
        refetchInterval: 5000,
    });
}
