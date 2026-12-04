import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
    filterQueryParams,
    record,
    textValue,
    validateSnapshot,
    type JsonRecord,
    type ManagedQuery,
    type ProjectSnapshot,
    type ProjectView,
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

export { filterQueryParams };

const MAX_RETIRED_QUERIES_PER_PROJECT = 16;
const MAX_CACHED_QUERIES_PER_PROJECT = 256;
const ARTIFACT_RENAME_RETRY_DELAYS_MS = [15, 40, 100, 200] as const;
const KEEP_COMPLETED_COMMAND_EVENTS = 200;
const EVENT_GC_AGE_MS = 10 * 60 * 1000;
const ARTIFACT_GC_MIN_COUNT = 256;
const ARTIFACT_GC_GRACE_MS = 10 * 60 * 1000;
const GC_INTERVAL_MS = 60 * 1000;

export interface ArtifactFs {
    mkdir: typeof mkdir;
    readFile: typeof readFile;
    rename: typeof rename;
    stat: typeof stat;
    unlink: typeof unlink;
    writeFile: typeof writeFile;
}

export interface SnapshotProjectView extends ProjectView {
    collectedAt: string | null;
    snapshotSequence: number | null;
}

export class Snapshots {
    private readonly fs: ArtifactFs;
    private readonly syncErrors = new Map<string, string>();
    private readonly recentArtifactUploads = new Map<string, number>();
    private lastGcRealMs = 0;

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

    private readSnapshotRow(
        projectId: string,
    ): { snapshot: ProjectSnapshot; receivedAt: string } | null {
        const row = this.database.sql
            .prepare('SELECT payload, received_at FROM snapshots WHERE project_id=?')
            .get(projectId) as Row | undefined;
        if (!row) return null;
        return {
            snapshot: JSON.parse(rowStr(row, 'payload')) as ProjectSnapshot,
            receivedAt: rowStr(row, 'received_at'),
        };
    }

    get(projectId: string): ProjectSnapshot | null {
        this.database.getProject(projectId);
        return this.readSnapshotRow(projectId)?.snapshot ?? null;
    }

    publish(nodeId: string, value: unknown): ProjectSnapshot {
        const snapshot = validateSnapshot(value);
        const db = this.database;
        const published = db.transaction(() => {
            const project = db.assertNodeProject(nodeId, snapshot.projectId);
            if (
                snapshot.bindingGeneration !== project.bindingGeneration ||
                snapshot.projectConfigRevision !== project.projectConfigRevision
            ) {
                throw new CentralError(409, 'binding_mismatch', '快照绑定或配置不一致');
            }
            const old = this.readSnapshotRow(snapshot.projectId)?.snapshot ?? null;
            if (
                old &&
                old.bindingGeneration === snapshot.bindingGeneration &&
                old.snapshotSequence >= snapshot.snapshotSequence
            ) {
                if (stableJson(old) === stableJson(snapshot)) return old;
                throw new CentralError(409, 'stale_snapshot', '拒绝过期或冲突快照');
            }
            const selectArtifact = db.sql.prepare('SELECT size FROM artifacts WHERE hash=?');
            for (const artifact of snapshot.artifacts ?? []) {
                const saved = selectArtifact.get(artifact.hash) as Row | undefined;
                if (!saved || rowNum(saved, 'size') !== artifact.size) {
                    throw new CentralError(409, 'missing_artifact', '快照附件尚未完整同步');
                }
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
        this.maybeRunBackgroundGc();
        return published;
    }

    /** 节流清理已归档终态任务的历史事件与无引用过期附件，防止长期运行库膨胀。 */
    private maybeRunBackgroundGc(): void {
        const realNow = Date.now();
        if (realNow - this.lastGcRealMs < GC_INTERVAL_MS) return;
        this.lastGcRealMs = realNow;
        this.pruneCompletedCommandEvents();
        void this.pruneUnreferencedArtifacts().catch(() => undefined);
    }

    pruneCompletedCommandEvents(): number {
        const cutoff = new Date(this.database.clock().getTime() - EVENT_GC_AGE_MS).toISOString();
        const result = this.database.sql
            .prepare(`DELETE FROM events
                WHERE command_id IN (
                    SELECT command_id FROM commands
                    WHERE state='completed' AND updated_at<?
                    AND command_id NOT IN (
                        SELECT command_id FROM commands
                        WHERE state='completed'
                        ORDER BY updated_at DESC LIMIT ?
                    )
                )`)
            .run(cutoff, KEEP_COMPLETED_COMMAND_EVENTS);
        return Number(result.changes ?? 0);
    }

    async pruneUnreferencedArtifacts(): Promise<number> {
        const countRow = this.database.sql
            .prepare('SELECT COUNT(*) AS count FROM artifacts')
            .get() as Row | undefined;
        if (!countRow || rowNum(countRow, 'count') < ARTIFACT_GC_MIN_COUNT) return 0;

        const referenced = new Set<string>();
        const snapshotRows = this.database.sql
            .prepare('SELECT payload FROM snapshots')
            .all() as Row[];
        for (const row of snapshotRows) {
            try {
                const payload = JSON.parse(rowStr(row, 'payload')) as ProjectSnapshot;
                for (const artifact of payload.artifacts ?? []) referenced.add(artifact.hash);
            } catch {
                // 跳过损坏快照载荷。
            }
        }
        const queryRows = this.database.sql
            .prepare("SELECT result FROM queries WHERE state='ready' AND result IS NOT NULL")
            .all() as Row[];
        for (const row of queryRows) {
            try {
                const parsed = JSON.parse(rowStr(row, 'result')) as {
                    type?: unknown;
                    hash?: unknown;
                };
                if (parsed?.type === 'central-artifact' && typeof parsed.hash === 'string') {
                    referenced.add(parsed.hash);
                }
            } catch {
                // 跳过非附件查询结果。
            }
        }

        const realNow = Date.now();
        for (const [hash, uploadedAt] of this.recentArtifactUploads) {
            if (realNow - uploadedAt >= ARTIFACT_GC_GRACE_MS) {
                this.recentArtifactUploads.delete(hash);
            }
        }

        const allArtifacts = this.database.sql.prepare('SELECT hash FROM artifacts').all() as Row[];
        const directory = path.join(this.database.dataDir, 'artifacts');
        let removed = 0;
        for (const row of allArtifacts) {
            const hash = rowStr(row, 'hash');
            if (referenced.has(hash) || this.recentArtifactUploads.has(hash)) continue;
            const filePath = path.join(directory, hash);
            try {
                const info = await this.fs.stat(filePath);
                if (realNow - info.mtimeMs < ARTIFACT_GC_GRACE_MS) continue;
            } catch {
                // 磁盘文件已不存在时仍可清理数据库索引记录。
            }
            this.database.sql.prepare('DELETE FROM artifacts WHERE hash=?').run(hash);
            await this.fs.unlink(filePath).catch(() => undefined);
            removed++;
        }
        return removed;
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

    /** 单次读取与解析快照同时构建视图与原始快照，避免调用方二次查询与重复 JSON.parse。 */
    viewWithSnapshot(projectId: string): {
        view: SnapshotProjectView;
        snapshot: ProjectSnapshot | null;
    } {
        const project = this.database.getProject(projectId);
        const node = this.database.getNode(project.nodeId);
        const snapshotRow = this.readSnapshotRow(projectId);
        const snapshot = snapshotRow?.snapshot ?? null;
        const receivedAt = snapshotRow?.receivedAt ?? null;
        const issues = this.database.workspaceIssues(project.nodeId);
        const workspaceIssue = Object.hasOwn(issues, project.workspaceId)
            ? issues[project.workspaceId]
            : undefined;
        const fresh =
            snapshot?.bindingGeneration === project.bindingGeneration &&
            snapshot.projectConfigRevision === project.projectConfigRevision &&
            receivedAt !== null &&
            Date.parse(this.database.now()) - Date.parse(receivedAt) <= 30_000;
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
        const syncError = this.syncErrors.get(projectId);
        const workspaceReg = node.workspaces.find(
            (workspace) => workspace.workspaceId === project.workspaceId,
        );
        const view: SnapshotProjectView = {
            project,
            online: node.online,
            compatible: node.compatible,
            supportsAuditAutoFix: workspaceReg?.supportsAuditAutoFix === true,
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
            ...(syncError ? { syncError } : {}),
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
        return { view, snapshot };
    }

    view(projectId: string): SnapshotProjectView {
        return this.viewWithSnapshot(projectId).view;
    }

    query(
        projectId: string,
        kind: QueryKind,
        params: JsonRecord,
    ): { status: number; body: JsonRecord } {
        const { view, snapshot } = this.viewWithSnapshot(projectId);
        const { project } = view;
        if (
            !snapshot ||
            snapshot.bindingGeneration !== project.bindingGeneration ||
            snapshot.projectConfigRevision !== project.projectConfigRevision
        ) {
            throw new CentralError(503, 'not_synced', '项目配置尚未同步');
        }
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
        if (row && rowStr(row, 'state') === 'ready') {
            return { status: 200, body: { ...view, data: JSON.parse(rowStr(row, 'result')) } };
        }
        if (!view.online) {
            throw new CentralError(503, 'node_offline', '节点离线且该版本详情尚未缓存');
        }
        if (view.workspaceIssue) {
            throw new CentralError(503, 'workspace_unavailable', view.workspaceIssue);
        }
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
        const result = record(value, 'queryResult');
        const queryId = textValue(result.queryId, 'queryId');
        this.database.transaction(() => {
            const row = this.database.sql
                .prepare('SELECT * FROM queries WHERE query_id=?')
                .get(queryId) as Row | undefined;
            if (!row) throw new CentralError(404, 'not_found', '查询不存在');
            const query = JSON.parse(rowStr(row, 'envelope')) as ManagedQuery;
            const project = this.database.assertNodeProject(nodeId, query.projectId);
            if (project.bindingGeneration !== query.bindingGeneration) {
                throw new CentralError(409, 'binding_mismatch', '查询绑定已变化');
            }
            const state = rowStr(row, 'state');
            if (state === 'retired' || state === 'ready') return;
            if (!['ready', 'snapshot_moved', 'error'].includes(String(result.status))) {
                throw new CentralError(422, 'bad_request', '查询结果无效');
            }
            if (result.status === 'ready' && result.vcsSnapshot !== query.vcsSnapshot) {
                throw new CentralError(409, 'snapshot_mismatch', '不能把其他快照放入查询缓存');
            }
            const content = result.data as JsonRecord | undefined;
            if (result.status === 'ready' && content?.type === 'central-artifact') {
                const artifact = this.database.sql
                    .prepare('SELECT size FROM artifacts WHERE hash=?')
                    .get(String(content.hash)) as Row | undefined;
                if (!artifact || rowNum(artifact, 'size') !== content.size) {
                    throw new CentralError(409, 'missing_artifact', '详情附件尚未完整同步');
                }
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
        });
    }

    queryStatus(queryId: string): JsonRecord {
        const row = this.database.sql
            .prepare('SELECT state,result,envelope FROM queries WHERE query_id=?')
            .get(queryId) as Row | undefined;
        if (!row) throw new CentralError(404, 'not_found', '查询不存在');
        const query = JSON.parse(rowStr(row, 'envelope')) as ManagedQuery;
        const current = this.get(query.projectId);
        if (current?.vcsSnapshot !== query.vcsSnapshot) {
            return { state: 'snapshot_moved', projectId: query.projectId };
        }
        const resultRaw = rowOptStr(row, 'result');
        return {
            state: rowStr(row, 'state'),
            projectId: query.projectId,
            vcsSnapshot: query.vcsSnapshot,
            ...(resultRaw ? { data: JSON.parse(resultRaw) } : {}),
        };
    }

    async putArtifact(hash: string, bytes: Buffer): Promise<void> {
        if (!/^[a-f0-9]{64}$/.test(hash)) {
            throw new CentralError(422, 'bad_request', '附件摘要无效');
        }
        if (createHash('sha256').update(bytes).digest('hex') !== hash) {
            throw new CentralError(422, 'hash_mismatch', '附件摘要不匹配');
        }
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
        this.recentArtifactUploads.set(hash, Date.now());
        this.database.sql
            .prepare('INSERT OR REPLACE INTO artifacts VALUES (?,?)')
            .run(hash, bytes.length);
    }

    async artifact(hash: string): Promise<Buffer> {
        if (
            !/^[a-f0-9]{64}$/.test(hash) ||
            !this.database.sql.prepare('SELECT 1 FROM artifacts WHERE hash=?').get(hash)
        ) {
            throw new CentralError(404, 'not_found', '附件不存在');
        }
        return this.fs.readFile(path.join(this.database.dataDir, 'artifacts', hash));
    }
}
