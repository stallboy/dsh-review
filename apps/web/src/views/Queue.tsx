import { useContext, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
    filterFindingViews,
    filterQueueItems,
    ISSUE_RESOLUTIONS,
    REVIEW_STATUSES,
    type AuditLeaseSummary,
} from '@dsh-review/protocol';
import {
    command,
    encodePathSegment,
    type FindingView,
    type ProjectView,
    type QueueItem,
} from '../api.js';
import { CandidateList } from '../components/CandidateList.js';
import { ErrorBox, Heading, label, Panel, useProjects, UserContext } from '../components/Common.js';
import { FindingCard } from '../components/FindingCard.js';
import { AuditLeaseBanner } from '../components/SharedControls.js';
import s from '../styles/Common.module.css';

function safeIso(raw: string): string | undefined {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function Queue() {
    const user = useContext(UserContext);
    const navigate = useNavigate();
    const client = useQueryClient();
    const projects = useProjects();
    const [projectId, setProjectId] = useState('');
    const [owner, setOwner] = useState(user.reviewIdentity);
    const [status, setStatus] = useState('');
    const [resolution, setResolution] = useState('');
    const [search, setSearch] = useState('');
    const [tag, setTag] = useState('');
    const [dir, setDir] = useState('');
    const [createdAfter, setCreatedAfter] = useState('');
    const [createdBefore, setCreatedBefore] = useState('');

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
            void client.invalidateQueries({ queryKey: ['projects'] });
            navigate(`/tasks?projectId=${encodePathSegment(variables.targetProjectId)}`);
        },
    });

    const views = projects.data?.projects ?? [];
    const selectedViews = views.filter(
        (view) => !projectId || view.project.projectId === projectId,
    );
    const leaseEntries: Array<{ view: ProjectView; lease: AuditLeaseSummary }> = [];
    for (const view of selectedViews) {
        if (view.snapshot?.auditLease) {
            leaseEntries.push({ view, lease: view.snapshot.auditLease });
        }
    }

    const allItems: QueueItem[] = selectedViews.flatMap((view) =>
        (view.snapshot?.queue ?? []).map((item) => ({
            ...item,
            projectId: view.project.projectId,
            projectName: view.project.name,
        })),
    );
    const createdAfterIso = createdAfter ? safeIso(createdAfter) : undefined;
    const createdBeforeIso = createdBefore ? safeIso(`${createdBefore}T23:59:59.999Z`) : undefined;
    const { items, counts } = filterQueueItems(allItems, {
        owner,
        ...(status ? { statuses: status } : {}),
        ...(resolution ? { resolution } : {}),
        ...(tag ? { tag } : {}),
        ...(dir ? { dir } : {}),
        ...(search ? { text: search } : {}),
        ...(createdAfterIso ? { createdAfter: createdAfterIso } : {}),
        ...(createdBeforeIso ? { createdBefore: createdBeforeIso } : {}),
    });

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

    // 复用 protocol/filter.ts 的 filterFindingViews 筛选未出现在 queue 中的纯 finding 条目，避免手写重复过滤逻辑。
    const orphanFindings = hasQueueOnlyFilter
        ? []
        : findings.filter(
              ({ finding, projectId: itemProjectId }) =>
                  !allItemKeys.has(`${itemProjectId}\0${finding.id}`),
          );
    const matchedOrphanSet = new Set(
        filterFindingViews(
            orphanFindings.map((entry) => entry.finding),
            {
                ...(owner ? { owner } : {}),
                ...(status ? { statuses: status } : {}),
                ...(resolution ? { resolution } : {}),
                ...(dir.trim() ? { scope: dir.trim() } : {}),
                ...(search.trim() ? { text: search.trim() } : {}),
            },
        ),
    );
    const filteredFindings = findings.filter(({ finding, projectId: itemProjectId }) => {
        const key = `${itemProjectId}\0${finding.id}`;
        if (allItemKeys.has(key)) return matchedItemKeys.has(key);
        return matchedOrphanSet.has(finding);
    });

    return (
        <>
            <Heading eyebrow="REVIEW QUEUE" title="问题队列">
                从问题出发，逐项查看方案、代码与人工判断。
            </Heading>
            <ErrorBox error={projects.error ?? leaseAction.error} />
            {leaseEntries.map(({ view, lease }) => (
                <AuditLeaseBanner
                    key={`${view.project.projectId}:${lease.auditId}`}
                    projectName={view.project.name}
                    lease={lease}
                    online={view.online}
                    projectEnabled={view.project.enabled}
                    pending={leaseAction.isPending}
                    onFinalize={(auditId) =>
                        leaseAction.mutate({
                            targetProjectId: view.project.projectId,
                            operation: 'audit-finalize',
                            payload: { auditId },
                        })
                    }
                    onRelease={(payload) =>
                        leaseAction.mutate({
                            targetProjectId: view.project.projectId,
                            operation: 'audit-release',
                            payload,
                        })
                    }
                />
            ))}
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
                            className={s.filterOwnerInput}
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
                    结论
                    <select
                        value={resolution}
                        onChange={(event) => setResolution(event.target.value)}
                    >
                        <option value="">全部结论</option>
                        {ISSUE_RESOLUTIONS.map((value) => (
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
            <section className={s.statusBar} aria-label="状态统计">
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
            </section>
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
