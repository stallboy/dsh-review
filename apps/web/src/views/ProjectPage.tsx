import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_AUDIT_MODE, REVIEW_STATUSES, type AuditMode } from '@dsh-review/protocol';
import {
    command,
    encodePathSegment,
    request,
    triggerSelfTest,
    type ProjectDetail,
    type QueueItem,
} from '../api.js';
import { AuditPlansPanel } from '../components/AuditPlansPanel.js';
import { CandidateList } from '../components/CandidateList.js';
import { Badge, ErrorBox, Heading, label, Panel, time } from '../components/Common.js';
import { AuditLeaseBanner, AuditModeSelect } from '../components/SharedControls.js';
import s from '../styles/Common.module.css';

export function ProjectPage() {
    const { projectId = '' } = useParams();
    const client = useQueryClient();
    const navigate = useNavigate();
    const project = useQuery({
        queryKey: ['project', projectId],
        queryFn: ({ signal }) =>
            request<ProjectDetail>(
                `/projects/${encodePathSegment(projectId)}`,
                'GET',
                undefined,
                signal,
            ),
        refetchInterval: 4000,
    });
    const [name, setName] = useState('');
    const [note, setNote] = useState('');
    const [auditMode, setAuditMode] = useState<AuditMode>(DEFAULT_AUDIT_MODE);
    const [autoFix, setAutoFix] = useState(false);

    useEffect(() => {
        if (!projectId) return;
        setName('');
        setNote('');
        setAuditMode(DEFAULT_AUDIT_MODE);
        setAutoFix(false);
    }, [projectId]);

    const update = useMutation({
        mutationFn: (value: unknown) =>
            request(`/projects/${encodePathSegment(projectId)}`, 'PUT', value),
        onSuccess: (_data, variables) => {
            if (variables && typeof variables === 'object' && 'name' in variables) {
                setName('');
            }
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
                          (operation === 'audit'
                              ? {
                                    targetPath: '.',
                                    note,
                                    auditMode,
                                    ...(autoFix && project.data?.supportsAuditAutoFix !== false
                                        ? { autoFix: true }
                                        : {}),
                                }
                              : {}),
                  ),
        onSuccess: () => {
            navigate(`/tasks?projectId=${encodePathSegment(projectId)}`);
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
                    <Link
                        className={s.button}
                        to={`/tasks?projectId=${encodePathSegment(projectId)}`}
                    >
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
                                    to={`/tasks?projectId=${encodePathSegment(projectId)}&commandId=${encodeURIComponent(view.recoveryCommand.commandId)}`}
                                >
                                    前往任务页恢复 →
                                </Link>
                            </div>
                        </div>
                    )}
                    {auditLease && (
                        <AuditLeaseBanner
                            lease={auditLease}
                            online={view.online}
                            projectEnabled={view.project.enabled}
                            pending={run.isPending}
                            onFinalize={(auditId) =>
                                run.mutate({ operation: 'audit-finalize', payload: { auditId } })
                            }
                            onRelease={(payload) =>
                                run.mutate({ operation: 'audit-release', payload })
                            }
                        />
                    )}
                    {counts && (
                        <div className={`${s.actions} ${s.mbMd}`}>
                            {REVIEW_STATUSES.map((statusKey) => (
                                <Badge key={statusKey} value={statusKey} domain="status">
                                    {label(statusKey)} {counts[statusKey] ?? 0}
                                </Badge>
                            ))}
                        </div>
                    )}
                    <div className={s.twoColumns}>
                        <Panel title="执行与同步">
                            <div className={s.form}>
                                <AuditModeSelect value={auditMode} onChange={setAuditMode} />
                                <label
                                    className={s.check}
                                    title={
                                        view.supportsAuditAutoFix === false
                                            ? '当前执行节点尚未声明支持审查后置自动修复（supportsAuditAutoFix），请升级节点'
                                            : undefined
                                    }
                                >
                                    <input
                                        type="checkbox"
                                        checked={autoFix && view.supportsAuditAutoFix !== false}
                                        disabled={view.supportsAuditAutoFix === false}
                                        onChange={(event) => setAutoFix(event.target.checked)}
                                    />
                                    <span>
                                        允许 AI 在审查完成后自动修复低级问题
                                        <small>
                                            {view.supportsAuditAutoFix === false
                                                ? '（执行节点暂不支持，请先升级节点）'
                                                : '（审查落盘后再依硬护栏与只读复判逐条合入、实跑门禁并独立提交；完整保留报告供事后查阅）'}
                                        </small>
                                    </span>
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
                                        type="button"
                                        className={s.primary}
                                        disabled={!view.writable || run.isPending}
                                        onClick={() => run.mutate({ operation: 'audit' })}
                                    >
                                        开始全量审查
                                    </button>
                                    <button
                                        type="button"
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
                                        type="button"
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
                                    <button type="submit" disabled={update.isPending}>
                                        保存名称
                                    </button>
                                    <button
                                        type="button"
                                        disabled={update.isPending}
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
                        supportsAuditAutoFix={view.supportsAuditAutoFix}
                    />
                    <Panel title="问题列表">
                        <CandidateList items={items} />
                    </Panel>
                </>
            )}
        </>
    );
}
