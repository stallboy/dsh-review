/**
 * 托管节点只读快照采集与详情回源查询（AC-CENTRAL-05）：
 * 透传 `AbortSignal` 贯通 `managedSource()`，并在采集前后双校验快照一致性。
 */

import type {
    AuditLeaseSummary,
    AuditSummary,
    CandidateSummary,
    IssueFindingView,
    ManagedQuery,
    ManagedQueryResult,
    ProjectRecord,
    ProjectSnapshot,
} from '@dsh-review/protocol';
import { withSharedView } from '../host/api/context.js';
import { AuditArchive } from '../host/store/audit-archive.js';
import { managedSource } from './managed-source.js';
import { objectRecord } from './types.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

export type ManagedSnapshotData = Pick<
    ProjectSnapshot,
    | 'vcsSnapshot'
    | 'currentBase'
    | 'counts'
    | 'queue'
    | 'findings'
    | 'audits'
    | 'errors'
    | 'auditLease'
>;

export async function collectManagedSnapshot(
    registry: WorkspaceRegistry,
    project: ProjectRecord,
    signal?: AbortSignal,
): Promise<ManagedSnapshotData> {
    const runtime = await registry.runtime(project);
    await registry.checkTarget(runtime);
    const pinned = await managedSource(runtime.root, runtime.registration.vcsType, signal);
    const view = {
        source: pinned.source,
        snapshot: runtime.registration.vcsType === 'git' ? await pinned.source.snapshotId() : null,
    };
    return withSharedView(runtime.root, view, async () => {
        const read = async (route: string) => {
            const response = await runtime.api.invoke({
                method: 'GET',
                path: route,
                query: { owner: '' },
            });
            if (response.status !== 200) throw new Error(`读取 ${route} 失败`);
            return objectRecord(response.body);
        };
        const queue = await read('/queue');
        const findings = await read('/findings');
        const audits = await read('/audits');
        const after = await managedSource(runtime.root, runtime.registration.vcsType, signal);
        if (after.identity !== pinned.identity) {
            throw new Error('采集期间快照发生变化，将在下次重试');
        }
        const rawCounts = objectRecord(queue.counts);
        const counts: Record<string, number> = {};
        for (const [k, v] of Object.entries(rawCounts)) {
            if (typeof v === 'number' && Number.isFinite(v)) counts[k] = v;
        }
        const rawLease = queue.auditLease;
        const auditLease =
            rawLease && typeof rawLease === 'object' && !Array.isArray(rawLease)
                ? (rawLease as AuditLeaseSummary)
                : undefined;
        return {
            vcsSnapshot: pinned.identity,
            currentBase: typeof queue.currentBase === 'string' ? queue.currentBase : null,
            counts,
            queue: (queue.items ?? []) as CandidateSummary[],
            findings: (findings.findings ?? []) as IssueFindingView[],
            audits: (audits.audits ?? []) as AuditSummary[],
            errors: [
                ...((queue.errors as string[]) ?? []),
                ...((findings.errors as string[]) ?? []),
                ...((audits.errors as string[]) ?? []),
            ],
            ...(auditLease ? { auditLease } : {}),
        };
    });
}

export async function readManagedQuery(
    registry: WorkspaceRegistry,
    query: ManagedQuery,
    project: ProjectRecord,
    signal?: AbortSignal,
): Promise<ManagedQueryResult> {
    const runtime = await registry.runtime(project);
    await registry.checkTarget(runtime);
    const pinned = await managedSource(runtime.root, runtime.registration.vcsType, signal);
    const moved = (): ManagedQueryResult => ({
        queryId: query.queryId,
        vcsSnapshot: pinned.identity,
        status: 'snapshot_moved',
    });
    if (
        query.bindingGeneration !== project.bindingGeneration ||
        pinned.identity !== query.vcsSnapshot
    ) {
        return moved();
    }
    const data = await withSharedView(
        runtime.root,
        {
            source: pinned.source,
            snapshot:
                runtime.registration.vcsType === 'git' ? await pinned.source.snapshotId() : null,
        },
        async () => {
            if (query.kind === 'audit') {
                const id = String(query.params.id ?? '');
                if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
                    throw new Error('审查档案标识无效');
                }
                return new AuditArchive(runtime.root).read(id, pinned.source);
            }
            const params: Record<string, string> = {};
            for (const name of ['id', 'name', 'from', 'to', 'mode', 'optionId', 'patchId']) {
                if (query.params[name] !== undefined) params[name] = String(query.params[name]);
            }
            const response = await runtime.api.invoke({
                method: 'GET',
                path: `/${query.kind}`,
                query: params,
            });
            if (response.status !== 200) {
                throw new Error(
                    String(
                        objectRecord(objectRecord(response.body).error).message ?? '详情读取失败',
                    ),
                );
            }
            const value = objectRecord(response.body);
            delete value.me;
            delete value.canAct;
            delete value.jobs;
            return value;
        },
    );
    if (
        (await managedSource(runtime.root, runtime.registration.vcsType, signal)).identity !==
        pinned.identity
    ) {
        return moved();
    }
    return { queryId: query.queryId, vcsSnapshot: pinned.identity, status: 'ready', data };
}
