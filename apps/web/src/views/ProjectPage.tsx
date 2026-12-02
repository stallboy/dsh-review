import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_AUDIT_MODE, REVIEW_STATUSES, type AuditMode } from '@dsh-review/protocol';
import { command, request, triggerSelfTest, type ProjectDetail, type QueueItem } from '../api.js';
import s from '../App.module.css';
import { AuditPlansPanel } from '../components/AuditPlansPanel.js';
import { CandidateList } from '../components/CandidateList.js';
import { Badge, ErrorBox, Heading, label, Panel, time } from '../components/Common.js';

export function ProjectPage() {
    const { projectId = '' } = useParams();
    const client = useQueryClient();
    const navigate = useNavigate();
    const project = useQuery({
        queryKey: ['project', projectId],
        queryFn: ({ signal }) =>
            request<ProjectDetail>(`/projects/${projectId}`, 'GET', undefined, signal),
        refetchInterval: 4000,
    });
    const [name, setName] = useState('');
    const [note, setNote] = useState('');
    const [auditMode, setAuditMode] = useState<AuditMode>(DEFAULT_AUDIT_MODE);
    const [armedFinalize, setArmedFinalize] = useState(false);
    const [armedRelease, setArmedRelease] = useState(false);
    const update = useMutation({
        mutationFn: (value: unknown) => request(`/projects/${projectId}`, 'PUT', value),
        onSuccess: () => {
            void client.invalidateQueries({ queryKey: ['project', projectId] });
            void client.invalidateQueries({ queryKey: ['projects'] });
        },
    });
    const run = useMutation({
        mutationFn: ({
            operation,
            payload,
        }: {
            operation: string;
            payload?: Record<string, unknown>;
        }) =>
            operation === 'audit-self-test'
                ? triggerSelfTest(projectId)
                : command(
                      projectId,
                      operation,
                      payload ??
                          (operation === 'audit' ? { targetPath: '.', note, auditMode } : {}),
                  ),
        onSuccess: () => {
            setArmedFinalize(false);
            setArmedRelease(false);
            navigate(`/tasks?projectId=${projectId}`);
        },
    });

    const view = project.data;
    const counts = view?.snapshot?.counts;
    const auditLease = view?.snapshot?.auditLease;
    const items: QueueItem[] = (view?.snapshot?.queue ?? []).map((item) => ({
        ...item,
        projectId,
        projectName: view?.project.name ?? '',
    }));

    return (
        <>
            <Heading
                eyebrow="PROJECT"
                title={view?.project.name ?? '项目详情'}
                actions={
                    <Link className={s.button} to={`/tasks?projectId=${projectId}`}>
                        任务记录 ↗
                    </Link>
                }
            >
                {view
                    ? `${view.project.vcsType.toUpperCase()} · ${view.project.target}`
                    : '正在读取项目…'}
            </Heading>
            <ErrorBox error={project.error ?? update.error ?? run.error} />
            {view && (
                <>
                    <div className={s.notice}>
                        <Badge value={view.freshness} />
                        上次同步 {time(view.lastSyncedAt)}
                        {view.freshness === 'stale' &&
                            (view.syncError
                                ? `（快照同步异常：${view.syncError}）`
                                : '（超过 30 秒未收到新快照，可点击“同步仓库”或查看节点日志）')}
                        {!view.project.enabled && ' · 项目已停用'}
                    </div>
                    {view.workspaceIssue && <ErrorBox error={view.workspaceIssue} />}
                    {view.recoveryCommand && (
                        <div className={s.notice} role="status">
                            <strong>当前项目存在待核验恢复任务（写操作与新审查已阻塞）</strong>
                            <span>
                                指令 {view.recoveryCommand.operation}（
                                {view.recoveryCommand.commandId.slice(0, 8)}
                                ）需要确认旧执行停止并核验恢复。
                            </span>
                            <div className={s.actions}>
                                {view.recoveryCommand.operation === 'audit' &&
                                    auditLease &&
                                    auditLease.state === 'releasable' &&
                                    !auditLease.commitOutcomeUnknown && (
                                        <button
                                            type="button"
                                            className={s.primary}
                                            disabled={
                                                !view.online ||
                                                !view.project.enabled ||
                                                run.isPending
                                            }
                                            onClick={() =>
                                                run.mutate({
                                                    operation: 'audit-finalize',
                                                    payload: { auditId: auditLease.auditId },
                                                })
                                            }
                                        >
                                            按已核验成果收尾发布
                                        </button>
                                    )}
                                <Link
                                    className={s.button}
                                    to={`/tasks?projectId=${encodeURIComponent(projectId)}&commandId=${encodeURIComponent(view.recoveryCommand.commandId)}`}
                                >
                                    前往任务页恢复 →
                                </Link>
                            </div>
                        </div>
                    )}
                    {auditLease && (
                        <div className={s.notice} role="status">
                            <strong>
                                {auditLease.commitOutcomeUnknown
                                    ? '审查提交待核验'
                                    : auditLease.state === 'active'
                                      ? '审查执行中（共享写互斥）'
                                      : '审查租约待确认（共享写已阻塞）'}
                            </strong>
                            <span>
                                {auditLease.auditId} · 始于 {time(auditLease.createdAt)} · 基线{' '}
                                {auditLease.baseRevision.slice(0, 12)}
                                {auditLease.sessionId
                                    ? ` · 会话 ${auditLease.sessionId.slice(0, 12)}`
                                    : ''}
                            </span>
                            <div className={s.actions}>
                                {!auditLease.commitOutcomeUnknown && (
                                    <button
                                        type="button"
                                        className={s.primary}
                                        disabled={
                                            !view.online || !view.project.enabled || run.isPending
                                        }
                                        onClick={() => {
                                            if (auditLease.state === 'active' && !armedFinalize) {
                                                setArmedFinalize(true);
                                                return;
                                            }
                                            run.mutate({
                                                operation: 'audit-finalize',
                                                payload: { auditId: auditLease.auditId },
                                            });
                                        }}
                                    >
                                        {auditLease.state === 'active' && armedFinalize
                                            ? '确认收尾（审查仍在执行）'
                                            : '收尾并提交候选'}
                                    </button>
                                )}
                                {!(
                                    auditLease.state === 'active' &&
                                    !auditLease.commitOutcomeUnknown
                                ) && (
                                    <button
                                        type="button"
                                        disabled={
                                            !view.online || !view.project.enabled || run.isPending
                                        }
                                        onClick={() => {
                                            if (!armedRelease) {
                                                setArmedRelease(true);
                                                return;
                                            }
                                            run.mutate({
                                                operation: 'audit-release',
                                                payload: {
                                                    auditId: auditLease.auditId,
                                                    confirmStopped: true,
                                                    ...(auditLease.commitOutcomeUnknown
                                                        ? { confirmCommitChecked: true }
                                                        : {}),
                                                },
                                            });
                                        }}
                                    >
                                        {armedRelease ? '再次确认释放租约' : '释放租约'}
                                    </button>
                                )}
                            </div>
                        </div>
                    )}
                    {counts && (
                        <div className={s.actions} style={{ marginBottom: 18 }}>
                            {REVIEW_STATUSES.map((statusKey) => (
                                <span
                                    key={statusKey}
                                    className={`${s.badge} ${s[statusKey] ?? ''}`}
                                >
                                    {label(statusKey)} {counts[statusKey] ?? 0}
                                </span>
                            ))}
                        </div>
                    )}
                    <div className={s.twoColumns}>
                        <Panel title="执行与同步">
                            <div className={s.form}>
                                <label>
                                    审查模式
                                    <select
                                        value={auditMode}
                                        onChange={(event) =>
                                            setAuditMode(event.target.value as AuditMode)
                                        }
                                    >
                                        <option value="economy">
                                            经济模式（批量复核与批量补丁）
                                        </option>
                                        <option value="deep">
                                            重度模式（逐条独立复核与逐条补丁）
                                        </option>
                                    </select>
                                </label>
                                <label>
                                    本次审查补充说明
                                    <textarea
                                        value={note}
                                        onChange={(event) => setNote(event.target.value)}
                                        placeholder="可选：需要重点关注的模块与约束"
                                    />
                                </label>
                                <div className={s.actions}>
                                    <button
                                        className={s.primary}
                                        disabled={!view.writable || run.isPending}
                                        onClick={() => run.mutate({ operation: 'audit' })}
                                    >
                                        开始全量审查
                                    </button>
                                    <button
                                        disabled={
                                            !view.online ||
                                            !view.project.enabled ||
                                            Boolean(view.workspaceIssue) ||
                                            run.isPending
                                        }
                                        onClick={() => run.mutate({ operation: 'sync' })}
                                    >
                                        同步仓库
                                    </button>
                                    <button
                                        disabled={!view.writable || run.isPending}
                                        onClick={() => run.mutate({ operation: 'reviewers-init' })}
                                    >
                                        初始化 reviewers.yml
                                    </button>
                                    <button
                                        disabled={!view.writable || run.isPending}
                                        onClick={() => run.mutate({ operation: 'audit-self-test' })}
                                    >
                                        审查流程自检
                                    </button>
                                </div>
                                {!view.writable && (
                                    <small>
                                        节点离线、快照过期或存在未决任务时，暂不能开始新审查。
                                    </small>
                                )}
                            </div>
                        </Panel>
                        <Panel title="项目设置">
                            <form
                                className={s.form}
                                onSubmit={(event) => {
                                    event.preventDefault();
                                    update.mutate({ name });
                                }}
                            >
                                <label>
                                    项目名称
                                    <input
                                        placeholder={view.project.name}
                                        value={name}
                                        onChange={(event) => setName(event.target.value)}
                                        required
                                    />
                                </label>
                                <div className={s.actions}>
                                    <button disabled={update.isPending}>保存名称</button>
                                    <button
                                        type="button"
                                        onClick={() =>
                                            update.mutate({ enabled: !view.project.enabled })
                                        }
                                    >
                                        {view.project.enabled ? '停用项目' : '启用项目'}
                                    </button>
                                </div>
                                <small>
                                    节点 {view.project.nodeId}
                                    <br />
                                    工作副本 {view.project.workspaceId}
                                </small>
                            </form>
                        </Panel>
                    </div>
                    <AuditPlansPanel
                        key={projectId}
                        projectId={projectId}
                        plans={view.auditPlans}
                    />
                    <Panel title="问题列表">
                        <CandidateList items={items} />
                    </Panel>
                </>
            )}
        </>
    );
}
