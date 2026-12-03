import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
    record,
    textValue,
    validateSnapshot,
    type JsonRecord,
    type ManagedQuery,
    type ProjectSnapshot,
    type QueryKind,
} from '@dsh-review/protocol';
import { digest, stableJson } from './auth.js';
import {
    type CentralDatabase,
    CentralError,
    rowNum,
    rowOptStr,
    rowStr,
    type Row,
} from './database.js';
import type { AuditSchedules } from './audit-schedule.js';

const MAX_RETIRED_QUERIES_PER_PROJECT = 16;
const MAX_CACHED_QUERIES_PER_PROJECT = 256;
const ARTIFACT_RENAME_RETRY_DELAYS_MS = [15, 40, 100, 200] as const;

const QUERY_PARAM_WHITELIST: Record<QueryKind, readonly string[]> = {
    candidate: ['id', 'optionId', 'patchId'],
    patch: ['id', 'name'],
    diff: ['id', 'from', 'to', 'optionId', 'patchId'],
    audit: ['id'],
    reviewers: [],
    findings: [
        'scope',
        'statuses',
        'paused',
        'verification',
        'resolution',
        'owner',
        'text',
        'findingId',
    ],
};

/** AC-CENTRAL-05：按 QueryKind 白名单过滤查询参数，避免无关参数放大缓存键。 */
export function filterQueryParams(kind: QueryKind, raw: unknown): JsonRecord {
    const allowed = QUERY_PARAM_WHITELIST[kind];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const source = raw as Record<string, unknown>;
    const filtered: JsonRecord = {};
    for (const key of allowed) {
        const value = source[key];
        if (typeof value === 'string') {
            if (value !== '') filtered[key] = value;
        } else if (typeof value === 'number' || typeof value === 'boolean') {
            filtered[key] = String(value);
        } else if (Array.isArray(value)) {
            const first = value.find((item) => typeof item === 'string' && item !== '');
            if (typeof first === 'string') filtered[key] = first;
        }
    }
    return filtered;
}

export interface ArtifactFs {
    mkdir: typeof mkdir;
    readFile: typeof readFile;
    rename: typeof rename;
    stat: typeof stat;
    unlink: typeof unlink;
    writeFile: typeof writeFile;
}

export class Snapshots {
    private readonly fs: ArtifactFs;
    private readonly syncErrors = new Map<string, string>();

    constructor(
        private readonly database: CentralDatabase,
        private readonly schedules: AuditSchedules,
        fs: Partial<ArtifactFs> = {},
    ) {
        this.fs = { mkdir, readFile, rename, stat, unlink, writeFile, ...fs };
    }

    setNodeSyncErrors(
        nodeId: string,
        errors: ReadonlyArray<{ projectId: string; message: string }>,
    ): void {
        const owned = new Set(this.database.listProjects(nodeId).map((p) => p.projectId));
        const incoming = new Map<string, string>();
        for (const item of errors) {
            if (owned.has(item.projectId)) {
                incoming.set(item.projectId, item.message.slice(0, 400));
            }
        }
        for (const projectId of owned) {
            const msg = incoming.get(projectId);
            if (msg) this.syncErrors.set(projectId, msg);
            else this.syncErrors.delete(projectId);
        }
    }

    get(projectId: string): ProjectSnapshot | null {
        this.database.getProject(projectId);
        const row = this.database.sql
            .prepare('SELECT payload FROM snapshots WHERE project_id=?')
            .get(projectId) as Row | undefined;
        return row ? (JSON.parse(rowStr(row, 'payload')) as ProjectSnapshot) : null;
    }

    publish(nodeId: string, value: unknown): ProjectSnapshot {
        const snapshot = validateSnapshot(value),
            db = this.database;
        return db.transaction(() => {
            const project = db.assertNodeProject(nodeId, snapshot.projectId);
            if (
                snapshot.bindingGeneration !== project.bindingGeneration ||
                snapshot.projectConfigRevision !== project.projectConfigRevision
            )
                throw new CentralError(409, 'binding_mismatch', '快照绑定或配置不一致');
            const old = this.get(snapshot.projectId);
            if (
                old &&
                old.bindingGeneration === snapshot.bindingGeneration &&
                old.snapshotSequence >= snapshot.snapshotSequence
            ) {
                if (stableJson(old) === stableJson(snapshot)) return old;
                throw new CentralError(409, 'stale_snapshot', '拒绝过期或冲突快照');
            }
            for (const artifact of snapshot.artifacts ?? []) {
                const saved = db.sql
                    .prepare('SELECT size FROM artifacts WHERE hash=?')
                    .get(artifact.hash) as Row | undefined;
                if (!saved || rowNum(saved, 'size') !== artifact.size)
                    throw new CentralError(409, 'missing_artifact', '快照附件尚未完整同步');
            }
            db.sql
                .prepare('INSERT OR REPLACE INTO snapshots VALUES (?,?,?,?,?,?)')
                .run(
                    snapshot.projectId,
                    snapshot.bindingGeneration,
                    snapshot.snapshotSequence,
                    snapshot.vcsSnapshot,
                    JSON.stringify(snapshot),
                    db.now(),
                );
            this.syncErrors.delete(snapshot.projectId);
            this.pruneProjectQueries(snapshot.projectId, snapshot, {
                configChanged: Boolean(
                    old && old.projectConfigRevision !== snapshot.projectConfigRevision,
                ),
                dropAllRetired: true,
            });
            return snapshot;
        });
    }

    /** AC-CENTRAL-05：淘汰过期快照版本查询及多余的 retired/缓存记录，防止 queries 表无限膨胀。 */
    private pruneProjectQueries(
        projectId: string,
        snapshot: Pick<ProjectSnapshot, 'bindingGeneration' | 'vcsSnapshot'>,
        options: {
            configChanged?: boolean;
            dropAllRetired?: boolean;
            preserveRetiredId?: string;
            preserveQueryId?: string;
        } = {},
    ): void {
        const sql = this.database.sql;
        if (options.configChanged) {
            sql.prepare('DELETE FROM queries WHERE project_id=?').run(projectId);
            return;
        }
        sql.prepare(`DELETE FROM queries
            WHERE project_id=?
            AND (
                json_extract(envelope,'$.bindingGeneration') IS NOT ?
                OR json_extract(envelope,'$.vcsSnapshot') IS NOT ?
            )`).run(projectId, snapshot.bindingGeneration, snapshot.vcsSnapshot);

        if (options.dropAllRetired) {
            sql.prepare("DELETE FROM queries WHERE project_id=? AND state='retired'").run(
                projectId,
            );
        } else if (options.preserveRetiredId) {
            const keepOthers = Math.max(0, MAX_RETIRED_QUERIES_PER_PROJECT - 1);
            sql.prepare(`DELETE FROM queries
                WHERE project_id=? AND state='retired' AND query_id!=?
                AND rowid NOT IN (
                    SELECT rowid FROM queries
                    WHERE project_id=? AND state='retired' AND query_id!=?
                    ORDER BY rowid DESC LIMIT ?
                )`).run(
                projectId,
                options.preserveRetiredId,
                projectId,
                options.preserveRetiredId,
                keepOthers,
            );
        } else {
            sql.prepare(`DELETE FROM queries
                WHERE project_id=? AND state='retired'
                AND rowid NOT IN (
                    SELECT rowid FROM queries
                    WHERE project_id=? AND state='retired'
                    ORDER BY rowid DESC LIMIT ?
                )`).run(projectId, projectId, MAX_RETIRED_QUERIES_PER_PROJECT);
        }

        const keepCache = options.preserveQueryId
            ? Math.max(0, MAX_CACHED_QUERIES_PER_PROJECT - 1)
            : MAX_CACHED_QUERIES_PER_PROJECT;
        if (options.preserveQueryId) {
            sql.prepare(`DELETE FROM queries
                WHERE project_id=? AND state IN ('ready','error','snapshot_moved') AND query_id!=?
                AND rowid NOT IN (
                    SELECT rowid FROM queries
                    WHERE project_id=? AND state IN ('ready','error','snapshot_moved') AND query_id!=?
                    ORDER BY rowid DESC LIMIT ?
                )`).run(
                projectId,
                options.preserveQueryId,
                projectId,
                options.preserveQueryId,
                keepCache,
            );
        } else {
            sql.prepare(`DELETE FROM queries
                WHERE project_id=? AND state IN ('ready','error','snapshot_moved')
                AND rowid NOT IN (
                    SELECT rowid FROM queries
                    WHERE project_id=? AND state IN ('ready','error','snapshot_moved')
                    ORDER BY rowid DESC LIMIT ?
                )`).run(projectId, projectId, keepCache);
        }
    }

    view(projectId: string) {
        const project = this.database.getProject(projectId),
            node = this.database.getNode(project.nodeId),
            snapshot = this.get(projectId);
        const issues = this.database.workspaceIssues(project.nodeId);
        const workspaceIssue = Object.hasOwn(issues, project.workspaceId)
            ? issues[project.workspaceId]
            : undefined;
        const received = this.database.sql
            .prepare('SELECT received_at FROM snapshots WHERE project_id=?')
            .get(projectId) as Row | undefined;
        const receivedAt = received ? rowOptStr(received, 'received_at') : null;
        const fresh =
            snapshot?.bindingGeneration === project.bindingGeneration &&
            snapshot.projectConfigRevision === project.projectConfigRevision &&
            receivedAt !== null &&
            Date.parse(this.database.now()) - Date.parse(receivedAt) <= 30000;
        const recoveryRow = this.database.sql
            .prepare(
                "SELECT command_id, envelope FROM commands WHERE project_id=? AND state='recovery_required' ORDER BY updated_at DESC LIMIT 1",
            )
            .get(projectId) as Row | undefined;
        const recoveryCommand = recoveryRow
            ? {
                  commandId: rowStr(recoveryRow, 'command_id'),
                  operation: String(
                      (JSON.parse(rowStr(recoveryRow, 'envelope')) as { operation?: unknown })
                          .operation ?? '',
                  ),
              }
            : undefined;
        return {
            project,
            online: node.online,
            compatible: node.compatible,
            vcsSnapshot: snapshot?.vcsSnapshot ?? null,
            collectedAt: snapshot?.collectedAt ?? null,
            snapshotSequence: snapshot?.snapshotSequence ?? null,
            lastSyncedAt: receivedAt,
            freshness: !snapshot
                ? 'not_synced'
                : !node.online
                  ? 'offline'
                  : fresh && !workspaceIssue
                    ? 'synced'
                    : 'stale',
            ...(workspaceIssue ? { workspaceIssue } : {}),
            ...(this.syncErrors.get(projectId)
                ? { syncError: this.syncErrors.get(projectId) }
                : {}),
            ...(recoveryCommand ? { recoveryCommand } : {}),
            writable: Boolean(
                project.enabled &&
                    node.online &&
                    node.compatible &&
                    fresh &&
                    !workspaceIssue &&
                    !this.schedules.blocksManual(projectId),
            ),
        };
    }

    query(
        projectId: string,
        kind: QueryKind,
        params: JsonRecord,
    ): { status: number; body: JsonRecord } {
        const project = this.database.getProject(projectId),
            view = this.view(projectId),
            snapshot = this.get(projectId);
        if (
            !snapshot ||
            snapshot.bindingGeneration !== project.bindingGeneration ||
            snapshot.projectConfigRevision !== project.projectConfigRevision
        )
            throw new CentralError(503, 'not_synced', '项目配置尚未同步');
        const normalizedParams = filterQueryParams(kind, params);
        const cacheKey = digest(
            stableJson({
                projectId,
                generation: project.bindingGeneration,
                configRevision: project.projectConfigRevision,
                snapshot: snapshot.vcsSnapshot,
                kind,
                params: normalizedParams,
            }),
        );
        const row = this.database.sql
            .prepare('SELECT query_id,state,result FROM queries WHERE cache_key=?')
            .get(cacheKey) as Row | undefined;
        if (row && rowStr(row, 'state') === 'ready')
            return { status: 200, body: { ...view, data: JSON.parse(rowStr(row, 'result')) } };
        if (!view.online)
            throw new CentralError(503, 'node_offline', '节点离线且该版本详情尚未缓存');
        if (view.workspaceIssue)
            throw new CentralError(503, 'workspace_unavailable', view.workspaceIssue);
        const queryId = this.database.transaction(() => {
            let current = this.database.sql
                .prepare('SELECT query_id,state FROM queries WHERE cache_key=?')
                .get(cacheKey) as Row | undefined;
            if (current && rowStr(current, 'state') === 'ready') return null;
            let retiredId: string | undefined;
            if (
                current &&
                (rowStr(current, 'state') === 'error' ||
                    rowStr(current, 'state') === 'snapshot_moved')
            ) {
                retiredId = rowStr(current, 'query_id');
                this.database.sql
                    .prepare("UPDATE queries SET state='retired',cache_key=? WHERE query_id=?")
                    .run(`retired:${retiredId}`, retiredId);
                current = undefined;
            }
            if (current) return rowStr(current, 'query_id');
            const nextId = randomUUID();
            const query: ManagedQuery = {
                queryId: nextId,
                projectId,
                bindingGeneration: project.bindingGeneration,
                vcsSnapshot: snapshot.vcsSnapshot,
                kind,
                params: normalizedParams,
            };
            this.database.sql
                .prepare("INSERT INTO queries VALUES (?,?,?,?,'pending',NULL)")
                .run(nextId, projectId, cacheKey, JSON.stringify(query));
            this.pruneProjectQueries(projectId, snapshot, {
                ...(retiredId ? { preserveRetiredId: retiredId } : {}),
                preserveQueryId: nextId,
            });
            return nextId;
        });
        if (queryId === null) {
            const ready = this.database.sql
                .prepare('SELECT result FROM queries WHERE cache_key=?')
                .get(cacheKey) as Row;
            return { status: 200, body: { ...view, data: JSON.parse(rowStr(ready, 'result')) } };
        }
        return { status: 202, body: { ...view, queryId, pollUrl: `/api/v1/queries/${queryId}` } };
    }

    pending(nodeId: string): ManagedQuery[] {
        return (
            this.database.sql
                .prepare(`SELECT queries.envelope FROM queries JOIN projects USING(project_id)
            WHERE queries.state='pending' AND projects.node_id=?
            AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE key=projects.workspace_id) LIMIT 20`)
                .all(nodeId, JSON.stringify(this.database.workspaceIssues(nodeId))) as Row[]
        ).map((row) => JSON.parse(rowStr(row, 'envelope')) as ManagedQuery);
    }

    complete(nodeId: string, value: unknown): void {
        const result = record(value, 'queryResult'),
            queryId = textValue(result.queryId, 'queryId');
        const row = this.database.sql
            .prepare('SELECT * FROM queries WHERE query_id=?')
            .get(queryId) as Row | undefined;
        if (!row) throw new CentralError(404, 'not_found', '查询不存在');
        const query = JSON.parse(rowStr(row, 'envelope')) as ManagedQuery;
        const project = this.database.assertNodeProject(nodeId, query.projectId);
        if (project.bindingGeneration !== query.bindingGeneration)
            throw new CentralError(409, 'binding_mismatch', '查询绑定已变化');
        const state = rowStr(row, 'state');
        if (state === 'retired' || state === 'ready') return;
        if (!['ready', 'snapshot_moved', 'error'].includes(String(result.status)))
            throw new CentralError(422, 'bad_request', '查询结果无效');
        if (result.status === 'ready' && result.vcsSnapshot !== query.vcsSnapshot)
            throw new CentralError(409, 'snapshot_mismatch', '不能把其他快照放入查询缓存');
        const content = result.data as JsonRecord | undefined;
        if (result.status === 'ready' && content?.type === 'central-artifact') {
            const artifact = this.database.sql
                .prepare('SELECT size FROM artifacts WHERE hash=?')
                .get(String(content.hash)) as Row | undefined;
            if (!artifact || rowNum(artifact, 'size') !== content.size)
                throw new CentralError(409, 'missing_artifact', '详情附件尚未完整同步');
        }
        this.database.sql
            .prepare('UPDATE queries SET state=?,result=? WHERE query_id=?')
            .run(
                String(result.status),
                JSON.stringify(
                    result.status === 'ready'
                        ? (result.data ?? null)
                        : { error: result.error ?? String(result.status) },
                ),
                queryId,
            );
    }

    queryStatus(queryId: string): JsonRecord {
        const row = this.database.sql
            .prepare('SELECT state,result,envelope FROM queries WHERE query_id=?')
            .get(queryId) as Row | undefined;
        if (!row) throw new CentralError(404, 'not_found', '查询不存在');
        const query = JSON.parse(rowStr(row, 'envelope')) as ManagedQuery;
        const current = this.get(query.projectId);
        if (current?.vcsSnapshot !== query.vcsSnapshot)
            return { state: 'snapshot_moved', projectId: query.projectId };
        const resultRaw = rowOptStr(row, 'result');
        return {
            state: rowStr(row, 'state'),
            projectId: query.projectId,
            vcsSnapshot: query.vcsSnapshot,
            ...(resultRaw ? { data: JSON.parse(resultRaw) } : {}),
        };
    }

    async putArtifact(hash: string, bytes: Buffer): Promise<void> {
        if (!/^[a-f0-9]{64}$/.test(hash))
            throw new CentralError(422, 'bad_request', '附件摘要无效');
        if (createHash('sha256').update(bytes).digest('hex') !== hash)
            throw new CentralError(422, 'hash_mismatch', '附件摘要不匹配');
        const directory = path.join(this.database.dataDir, 'artifacts');
        await this.fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const target = path.join(directory, hash);
        const hasValidTarget = async (): Promise<boolean> => {
            try {
                const info = await this.fs.stat(target);
                return info.isFile() && info.size === bytes.length;
            } catch {
                return false;
            }
        };
        // AC-CENTRAL-05：内容寻址附件已完整落盘时幂等跳过覆盖写，避免 Windows 并发读写触发 EPERM/EBUSY。
        if (!(await hasValidTarget())) {
            const temporary = path.join(directory, `${hash}.${randomUUID()}.tmp`);
            let moved = false;
            try {
                await this.fs.writeFile(temporary, bytes, { mode: 0o600 });
                for (let attempt = 0; ; attempt++) {
                    try {
                        await this.fs.rename(temporary, target);
                        moved = true;
                        break;
                    } catch (error) {
                        const code = (error as NodeJS.ErrnoException | undefined)?.code;
                        if (
                            code &&
                            ['EPERM', 'EBUSY', 'EEXIST'].includes(code) &&
                            (await hasValidTarget())
                        ) {
                            break;
                        }
                        if (
                            !code ||
                            !['EPERM', 'EBUSY'].includes(code) ||
                            attempt >= ARTIFACT_RENAME_RETRY_DELAYS_MS.length
                        ) {
                            throw error;
                        }
                        await new Promise((resolve) =>
                            setTimeout(resolve, ARTIFACT_RENAME_RETRY_DELAYS_MS[attempt]),
                        );
                    }
                }
            } finally {
                if (!moved) {
                    try {
                        await this.fs.unlink(temporary);
                    } catch {
                        // 临时文件可能未创建或已被移除，忽略清理异常。
                    }
                }
            }
        }
        this.database.sql
            .prepare('INSERT OR REPLACE INTO artifacts VALUES (?,?)')
            .run(hash, bytes.length);
    }

    async artifact(hash: string): Promise<Buffer> {
        if (
            !/^[a-f0-9]{64}$/.test(hash) ||
            !this.database.sql.prepare('SELECT 1 FROM artifacts WHERE hash=?').get(hash)
        )
            throw new CentralError(404, 'not_found', '附件不存在');
        return this.fs.readFile(path.join(this.database.dataDir, 'artifacts', hash));
    }
}
