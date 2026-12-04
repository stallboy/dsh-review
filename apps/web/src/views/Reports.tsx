import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { autoFixOutcomeLabel, entityId } from '@dsh-review/protocol';
import {
    ApiError,
    detail,
    encodePathSegment,
    request,
    type AuditReportDetail,
    type CommandRecord,
} from '../api.js';
import {
    Badge,
    candidateUrl,
    Empty,
    ErrorBox,
    Heading,
    Panel,
    time,
    useProjects,
} from '../components/Common.js';
import s from '../styles/Common.module.css';

const SNAPSHOT_SYNC_POLL_MS = 1500;
const SNAPSHOT_SYNC_MAX_TICKS = 5;

export function Reports() {
    const queryClient = useQueryClient();
    const projects = useProjects();
    const auditTasks = useQuery({
        queryKey: ['tasks', 'audit-attempts'],
        queryFn: ({ signal }) =>
            request<{ tasks: CommandRecord[] }>('/tasks', 'GET', undefined, signal),
        refetchInterval: 5000,
    });
    const [params, setParams] = useSearchParams();
    const [copiedRev, setCopiedRev] = useState('');
    const projectId = params.get('projectId') ?? '';
    const auditId = params.get('auditId') ?? '';
    const hasSelection = Boolean(projectId && auditId);
    const projectNames = new Map(
        (projects.data?.projects ?? []).map((view) => [view.project.projectId, view.project.name]),
    );
    const unfinishedAudits = (auditTasks.data?.tasks ?? [])
        .filter(
            (task) =>
                task.operation === 'audit' &&
                (task.state !== 'completed' || task.result?.outcome.status !== 'COMMITTED'),
        )
        .slice(0, 12);
    const selectedProject = projects.data?.projects.find(
        (view) => view.project.projectId === projectId,
    );
    const vcsSnapshot = selectedProject?.vcsSnapshot ?? null;
    const queue = selectedProject?.snapshot?.queue;

    // AC-CENTRAL-05：审查报告查询键绑定当前项目 vcsSnapshot，同报告随快照推进刷新时保留已加载内容避免界面闪烁。
    const report = useQuery({
        queryKey: ['report', projectId, auditId, vcsSnapshot],
        queryFn: ({ signal }) =>
            detail<AuditReportDetail>(
                entityId(projectId, 'projectId'),
                'audit',
                { id: auditId },
                signal,
            ),
        placeholderData: (previousData, previousQuery) => {
            const prevKey = previousQuery?.queryKey;
            if (
                Array.isArray(prevKey) &&
                prevKey[0] === 'report' &&
                prevKey[1] === projectId &&
                prevKey[2] === auditId
            ) {
                return previousData;
            }
            return undefined;
        },
        enabled: hasSelection && Boolean(vcsSnapshot),
    });
    const isSnapshotMoved =
        report.error instanceof ApiError && report.error.code === 'snapshot_moved';

    const snapshotRefreshKey = `${projectId}:${auditId}:${vcsSnapshot ?? ''}`;
    useEffect(() => {
        if (!isSnapshotMoved || !snapshotRefreshKey) return;
        // AC-CENTRAL-05：遇到 snapshot_moved 时立即并短周期刷新项目快照，待新 vcsSnapshot 到达后由 queryKey 自动重拉。
        void queryClient.invalidateQueries({ queryKey: ['projects'] });
        let ticks = 0;
        const timer = setInterval(() => {
            ticks += 1;
            void queryClient.invalidateQueries({ queryKey: ['projects'] });
            if (ticks >= SNAPSHOT_SYNC_MAX_TICKS) clearInterval(timer);
        }, SNAPSHOT_SYNC_POLL_MS);
        return () => clearInterval(timer);
    }, [isSnapshotMoved, queryClient, snapshotRefreshKey]);

    return (
        <>
            <Heading eyebrow="AUDIT REPORTS" title="审查报告">
                保留每次全量审查的范围、发现索引与核验摘要。
            </Heading>
            <ErrorBox error={projects.error ?? (isSnapshotMoved ? null : report.error)} />
            <div className={s.twoColumns}>
                <Panel title="审查记录">
                    <div className={s.stack}>
                        {projects.data?.projects.flatMap((view) =>
                            (view.snapshot?.audits ?? []).map((audit) => {
                                const id = String(audit.auditId);
                                const selected =
                                    view.project.projectId === projectId && id === auditId;
                                return (
                                    <button
                                        type="button"
                                        key={`${view.project.projectId}/${id}`}
                                        className={
                                            selected ? `${s.reportRow} ${s.selected}` : s.reportRow
                                        }
                                        aria-pressed={selected}
                                        onClick={() =>
                                            setParams(
                                                { projectId: view.project.projectId, auditId: id },
                                                { replace: selected },
                                            )
                                        }
                                    >
                                        <span>
                                            <b>{id}</b>
                                            <small>
                                                {view.project.name} · 范围 {String(audit.scope)}
                                                {audit.trigger === 'scheduled' && ' · 定时触发'}
                                                {audit.autoFix && ' · 自动修复'}
                                            </small>
                                            <small>{time(String(audit.createdAt))}</small>
                                        </span>
                                        <span>
                                            {String(audit.issueCount)} 项
                                            {(audit.autoFixedCount ?? 0) > 0
                                                ? `（AI 自动修 ${String(audit.autoFixedCount)}）`
                                                : ''}{' '}
                                            →
                                        </span>
                                    </button>
                                );
                            }),
                        )}
                        {projects.data?.projects.every((view) => !view.snapshot?.audits.length) && (
                            <Empty>尚无已同步审查报告。</Empty>
                        )}
                    </div>
                </Panel>
                <Panel title={hasSelection ? auditId : '报告详情'}>
                    {!hasSelection ? (
                        <Empty>选择左侧记录，查看报告内容。</Empty>
                    ) : projects.isPending ? (
                        <Empty>正在向节点读取该版本报告…</Empty>
                    ) : !selectedProject ? (
                        <Empty>未找到对应项目。</Empty>
                    ) : !vcsSnapshot ? (
                        <Empty>项目快照尚未同步，暂无法读取报告。</Empty>
                    ) : report.isPending ? (
                        <Empty>正在向节点读取该版本报告…</Empty>
                    ) : report.data ? (
                        <div className={s.document}>
                            {(report.data.meta.autoFix ||
                                (report.data.meta.autoFixes?.length ?? 0) > 0) &&
                                (() => {
                                    const autoFixes = report.data.meta.autoFixes ?? [];
                                    const committedCount = autoFixes.filter(
                                        (entry) => entry.outcome === 'committed',
                                    ).length;
                                    const pendingHumanCount = Math.max(
                                        0,
                                        report.data.meta.issues.length - committedCount,
                                    );
                                    return (
                                        <>
                                            <div className={s.notice} role="status">
                                                <strong>
                                                    本轮发现 {report.data.meta.issues.length} 项 ·
                                                    AI 自动修复落地 {committedCount} 项 · 待人工审核{' '}
                                                    {pendingHumanCount} 项
                                                </strong>
                                                <small>
                                                    已自动修复的问题均已实跑门禁并独立原子提交，完整报告与补丁保留供事后只读查阅，无需再次审批。
                                                </small>
                                            </div>
                                            {autoFixes.length > 0 && (
                                                <article>
                                                    <h3>
                                                        AI 自动修复清单（{autoFixes.length}）
                                                    </h3>
                                                    <table>
                                                        <thead>
                                                            <tr>
                                                                <th>问题</th>
                                                                <th>方案</th>
                                                                <th>结果</th>
                                                                <th>理由 / 降级说明</th>
                                                                <th>独立提交</th>
                                                            </tr>
                                                        </thead>
                                                        <tbody>
                                                            {autoFixes.map((entry) => {
                                                                const candidate = queue?.find(
                                                                    (item) => item.id === entry.id,
                                                                );
                                                                const title =
                                                                    typeof candidate?.title ===
                                                                        'string' && candidate.title
                                                                        ? candidate.title
                                                                        : entry.id ||
                                                                          entry.findingId;
                                                                return (
                                                                    <tr key={entry.id}>
                                                                        <td>
                                                                            <Link
                                                                                to={candidateUrl(
                                                                                    projectId,
                                                                                    entry.id,
                                                                                )}
                                                                            >
                                                                                {title}
                                                                            </Link>
                                                                        </td>
                                                                        <td>
                                                                            {entry.optionId}#
                                                                            {entry.patchId}
                                                                        </td>
                                                                        <td>
                                                                            <Badge
                                                                                value={
                                                                                    entry.outcome
                                                                                }
                                                                            >
                                                                                {autoFixOutcomeLabel(
                                                                                    entry.outcome,
                                                                                )}
                                                                            </Badge>
                                                                        </td>
                                                                        <td>{entry.reason}</td>
                                                                        <td>
                                                                            {entry.commitRevision ? (
                                                                                <span
                                                                                    className={
                                                                                        s.actions
                                                                                    }
                                                                                >
                                                                                    <code>
                                                                                        {entry.commitRevision.slice(
                                                                                            0,
                                                                                            12,
                                                                                        )}
                                                                                    </code>
                                                                                    <button
                                                                                        type="button"
                                                                                        className={
                                                                                            s.textButton
                                                                                        }
                                                                                        onClick={() => {
                                                                                            void navigator.clipboard
                                                                                                ?.writeText(
                                                                                                    entry.commitRevision ??
                                                                                                        '',
                                                                                                )
                                                                                                .then(
                                                                                                    () =>
                                                                                                        setCopiedRev(
                                                                                                            entry.commitRevision ??
                                                                                                                '',
                                                                                                        ),
                                                                                                )
                                                                                                .catch(
                                                                                                    () =>
                                                                                                        undefined,
                                                                                                );
                                                                                        }}
                                                                                    >
                                                                                        {copiedRev ===
                                                                                        entry.commitRevision
                                                                                            ? '已复制'
                                                                                            : '复制'}
                                                                                    </button>
                                                                                </span>
                                                                            ) : (
                                                                                '—'
                                                                            )}
                                                                        </td>
                                                                    </tr>
                                                                );
                                                            })}
                                                        </tbody>
                                                    </table>
                                                </article>
                                            )}
                                        </>
                                    );
                                })()}
                            {report.data.meta.issues.length > 0 && (
                                <article>
                                    <h3>本轮索引问题（{report.data.meta.issues.length}）</h3>
                                    <ul>
                                        {report.data.meta.issues.map((id) => {
                                            const candidate = queue?.find((item) => item.id === id);
                                            const title =
                                                typeof candidate?.title === 'string' &&
                                                candidate.title
                                                    ? candidate.title
                                                    : id;
                                            return (
                                                <li key={id}>
                                                    {candidate?.localOnly ? (
                                                        title
                                                    ) : (
                                                        <Link to={candidateUrl(projectId, id)}>
                                                            {title}
                                                        </Link>
                                                    )}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </article>
                            )}
                            <pre>{report.data.body}</pre>
                        </div>
                    ) : isSnapshotMoved ? (
                        <div className={s.stack}>
                            <Empty>仓库版本已更新，正在同步最新快照并重新读取报告…</Empty>
                            <div>
                                <button
                                    type="button"
                                    onClick={() => {
                                        void queryClient.invalidateQueries({
                                            queryKey: ['projects'],
                                        });
                                        void report.refetch();
                                    }}
                                >
                                    立即重试
                                </button>
                            </div>
                        </div>
                    ) : (
                        <button
                            type="button"
                            onClick={() => {
                                void queryClient.invalidateQueries({ queryKey: ['projects'] });
                                void report.refetch();
                            }}
                        >
                            重新读取
                        </button>
                    )}
                </Panel>
            </div>
            {unfinishedAudits.length > 0 && (
                <Panel title={`未完成或失败的审查尝试（${unfinishedAudits.length}）`}>
                    <div className={s.stack}>
                        {unfinishedAudits.map((task) => {
                            const detailText = String(
                                task.result?.outcome.message ?? task.result?.outcome.detail ?? '',
                            );
                            return (
                                <Link
                                    key={task.commandId}
                                    className={s.reportRow}
                                    to={`/tasks?projectId=${encodePathSegment(task.projectId)}&commandId=${encodeURIComponent(task.commandId)}`}
                                >
                                    <span>
                                        <b>
                                            {projectNames.get(task.projectId) ??
                                                task.projectId.slice(0, 12)}{' '}
                                            · {task.commandId.slice(0, 8)}
                                        </b>
                                        <small>
                                            {task.actor.reviewIdentity} · {time(task.createdAt)}
                                            {task.scheduledAudit ? ' · 定时触发' : ''}
                                        </small>
                                        {detailText && <small>{detailText}</small>}
                                    </span>
                                    <Badge value={task.state} />
                                </Link>
                            );
                        })}
                    </div>
                </Panel>
            )}
        </>
    );
}
