import { useContext, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { filterQueueItems, REVIEW_STATUSES, scopeMatchesPaths } from '@dsh-review/protocol';
import { command, type FindingView, type QueueItem } from '../api.js';
import s from '../App.module.css';
import { CandidateList } from '../components/CandidateList.js';
import {
    ErrorBox,
    Heading,
    label,
    Panel,
    time,
    useProjects,
    UserContext,
} from '../components/Common.js';
import { FindingCard } from '../components/FindingCard.js';

export function Queue() {
    const user = useContext(UserContext);
    const navigate = useNavigate();
    const client = useQueryClient();
    const projects = useProjects();
    const [projectId, setProjectId] = useState('');
    const [owner, setOwner] = useState(user.reviewIdentity);
    const [status, setStatus] = useState('');
    const [search, setSearch] = useState('');
    const [tag, setTag] = useState('');
    const [dir, setDir] = useState('');
    const [createdAfter, setCreatedAfter] = useState('');
    const [createdBefore, setCreatedBefore] = useState('');
    const [armedFinalize, setArmedFinalize] = useState<string>('');
    const [armedRelease, setArmedRelease] = useState<string>('');

    const leaseAction = useMutation({
        mutationFn: ({
            targetProjectId,
            operation,
            payload,
        }: {
            targetProjectId: string;
            operation: 'audit-finalize' | 'audit-release';
            payload: Record<string, unknown>;
        }) => command(targetProjectId, operation, payload),
        onSuccess: (_data, variables) => {
            setArmedFinalize('');
            setArmedRelease('');
            void client.invalidateQueries({ queryKey: ['projects'] });
            navigate(`/tasks?projectId=${variables.targetProjectId}`);
        },
    });

    const views = projects.data?.projects ?? [];
    const selectedViews = views.filter(
        (view) => !projectId || view.project.projectId === projectId,
    );
    const leaseViews = selectedViews.filter((view) => Boolean(view.snapshot?.auditLease));

    const allItems: QueueItem[] = selectedViews.flatMap((view) =>
        (view.snapshot?.queue ?? []).map((item) => ({
            ...item,
            projectId: view.project.projectId,
            projectName: view.project.name,
        })),
    );
    const safeIso = (raw: string): string | undefined => {
        const ms = Date.parse(raw);
        return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
    };
    const createdAfterIso = createdAfter ? safeIso(createdAfter) : undefined;
    const createdBeforeIso = createdBefore ? safeIso(`${createdBefore}T23:59:59.999Z`) : undefined;
    const { items, counts } = filterQueueItems(allItems, {
        owner,
        ...(status ? { statuses: status } : {}),
        ...(tag ? { tag } : {}),
        ...(dir ? { dir } : {}),
        ...(search ? { text: search } : {}),
        ...(createdAfterIso ? { createdAfter: createdAfterIso } : {}),
        ...(createdBeforeIso ? { createdBefore: createdBeforeIso } : {}),
    });

    const q = search.trim().toLowerCase();
    const findings: Array<{ finding: FindingView; projectId: string; writable: boolean }> =
        selectedViews.flatMap((view) =>
            (view.snapshot?.findings ?? []).map((finding) => ({
                finding,
                projectId: view.project.projectId,
                writable: view.writable,
            })),
        );
    const allItemKeys = new Set(allItems.map((item) => `${item.projectId}\0${item.id}`));
    const matchedItemKeys = new Set(items.map((item) => `${item.projectId}\0${item.id}`));
    const hasQueueOnlyFilter = Boolean(tag.trim() || createdAfterIso || createdBeforeIso);
    const dirFilter = dir.trim();
    const dirLower = dirFilter.toLowerCase();
    const normalizedDirLower = dirLower
        .replaceAll('\\', '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/\/+$/, '');
    const filteredFindings = findings.filter(({ finding, projectId: itemProjectId }) => {
        const key = `${itemProjectId}\0${finding.id}`;
        if (allItemKeys.has(key)) {
            return matchedItemKeys.has(key);
        }
        if (hasQueueOnlyFilter) return false;
        if (owner && finding.owner !== owner) return false;
        if (status && finding.issueStatus !== status) return false;
        if (dirFilter) {
            const matchedDir =
                scopeMatchesPaths(dirFilter, finding.targetFiles) ||
                scopeMatchesPaths(
                    dirLower,
                    finding.targetFiles.map((file) => file.toLowerCase()),
                ) ||
                (normalizedDirLower !== '' &&
                    normalizedDirLower !== '.' &&
                    finding.module.trim().toLowerCase() === normalizedDirLower);
            if (!matchedDir) return false;
        }
        if (
            q &&
            !`${finding.title} ${finding.findingId} ${finding.id} ${finding.module} ${finding.owner}`
                .toLowerCase()
                .includes(q)
        ) {
            return false;
        }
        return true;
    });

    return (
        <>
            <Heading eyebrow="REVIEW QUEUE" title="问题队列">
                从问题出发，逐项查看方案、代码与人工判断。
            </Heading>
            <ErrorBox error={projects.error ?? leaseAction.error} />
            {leaseViews.map((view) => {
                const lease = view.snapshot!.auditLease!;
                const active = lease.state === 'active' && !lease.commitOutcomeUnknown;
                const leaseKey = `${view.project.projectId}:${lease.auditId}`;
                return (
                    <div key={leaseKey} className={s.notice} role="status">
                        <strong>
                            {view.project.name} ·{' '}
                            {lease.commitOutcomeUnknown
                                ? '审查提交待核验'
                                : active
                                  ? '审查执行中（写操作互斥）'
                                  : '审查租约待确认（写操作已阻塞）'}
                        </strong>
                        <span>
                            {lease.auditId} · 始于 {time(lease.createdAt)} · 基线{' '}
                            {lease.baseRevision.slice(0, 12)}
                            {lease.sessionId ? ` · 会话 ${lease.sessionId.slice(0, 12)}` : ''}
                        </span>
                        <div className={s.actions}>
                            {!lease.commitOutcomeUnknown && (
                                <button
                                    type="button"
                                    className={s.primary}
                                    disabled={
                                        !view.online ||
                                        !view.project.enabled ||
                                        leaseAction.isPending
                                    }
                                    onClick={() => {
                                        if (active && armedFinalize !== leaseKey) {
                                            setArmedFinalize(leaseKey);
                                            return;
                                        }
                                        leaseAction.mutate({
                                            targetProjectId: view.project.projectId,
                                            operation: 'audit-finalize',
                                            payload: { auditId: lease.auditId },
                                        });
                                    }}
                                >
                                    {active && armedFinalize === leaseKey
                                        ? '确认收尾（审查仍在执行）'
                                        : '收尾并提交候选'}
                                </button>
                            )}
                            {!active && (
                                <button
                                    type="button"
                                    disabled={
                                        !view.online ||
                                        !view.project.enabled ||
                                        leaseAction.isPending
                                    }
                                    onClick={() => {
                                        if (armedRelease !== leaseKey) {
                                            setArmedRelease(leaseKey);
                                            return;
                                        }
                                        leaseAction.mutate({
                                            targetProjectId: view.project.projectId,
                                            operation: 'audit-release',
                                            payload: {
                                                auditId: lease.auditId,
                                                confirmStopped: true,
                                                ...(lease.commitOutcomeUnknown
                                                    ? { confirmCommitChecked: true }
                                                    : {}),
                                            },
                                        });
                                    }}
                                >
                                    {armedRelease === leaseKey ? '再次确认释放租约' : '释放租约'}
                                </button>
                            )}
                        </div>
                    </div>
                );
            })}
            <div className={s.filters}>
                <label className={s.search}>
                    搜索
                    <input
                        placeholder="标题、编号、模块或负责人"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                    />
                </label>
                <label>
                    负责人
                    <div className={s.actions}>
                        <button
                            type="button"
                            className={owner === user.reviewIdentity ? s.primary : ''}
                            onClick={() => setOwner(user.reviewIdentity)}
                        >
                            我的
                        </button>
                        <button
                            type="button"
                            className={owner === '' ? s.primary : ''}
                            onClick={() => setOwner('')}
                        >
                            全部
                        </button>
                        <input
                            style={{ width: 120 }}
                            placeholder="留空=全部"
                            value={owner}
                            onChange={(event) => setOwner(event.target.value)}
                        />
                    </div>
                </label>
                <label>
                    项目
                    <select
                        value={projectId}
                        onChange={(event) => setProjectId(event.target.value)}
                    >
                        <option value="">全部项目</option>
                        {views.map((view) => (
                            <option key={view.project.projectId} value={view.project.projectId}>
                                {view.project.name}
                            </option>
                        ))}
                    </select>
                </label>
                <label>
                    状态
                    <select value={status} onChange={(event) => setStatus(event.target.value)}>
                        <option value="">全部状态</option>
                        {REVIEW_STATUSES.map((value) => (
                            <option key={value} value={value}>
                                {label(value)}
                            </option>
                        ))}
                    </select>
                </label>
                <label>
                    标签
                    <input
                        placeholder="如 security"
                        value={tag}
                        onChange={(event) => setTag(event.target.value)}
                    />
                </label>
                <label>
                    目录
                    <input
                        placeholder="如 src/host"
                        value={dir}
                        onChange={(event) => setDir(event.target.value)}
                    />
                </label>
                <label>
                    创建起
                    <input
                        type="date"
                        value={createdAfter}
                        onChange={(event) => setCreatedAfter(event.target.value)}
                    />
                </label>
                <label>
                    创建止
                    <input
                        type="date"
                        value={createdBefore}
                        onChange={(event) => setCreatedBefore(event.target.value)}
                    />
                </label>
            </div>
            <div className={s.statusBar} aria-label="状态统计">
                {REVIEW_STATUSES.map((statusKey) => (
                    <button
                        key={statusKey}
                        type="button"
                        className={`${s.statusChip} ${status === statusKey ? s.statusChipActive : ''}`}
                        onClick={() => setStatus(status === statusKey ? '' : statusKey)}
                    >
                        {label(statusKey)} {counts[statusKey] ?? 0}
                    </button>
                ))}
            </div>
            {filteredFindings.map((entry) => (
                <FindingCard
                    key={`${entry.projectId}/${entry.finding.id}/${entry.finding.recordRevision}`}
                    {...entry}
                />
            ))}
            <Panel title={`全部问题列表（${items.length}）`}>
                <CandidateList items={items} loading={projects.isPending} />
            </Panel>
        </>
    );
}
