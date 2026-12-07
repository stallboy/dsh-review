/**
 * 供各 API 子模块共用的宿主接口、请求上下文、强化 `RepoLock` 与共享只读预检辅助（I14 / I16）。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ManagedCommand } from '@dsh-review/protocol';
import type { DesktopAuditSessionCoordinator } from '../audit/coordinator.js';
import type { AuditLeaseRecord, AuditLifecycle } from '../audit/lifecycle.js';
import type { ExecuteAuditStage, StageRunOutcome, StageRunRequest } from '../audit/stage-runner.js';
import {
    ApiError,
    ISSUE_RESOLUTIONS,
    REVIEW_STATUSES,
    type AppSettings,
    type ConcurrencyGuard,
    type IssueResolution,
    type IssueSelection,
    type JobRecord,
    type OptionPatchCheck,
    type ReviewFilter,
    type ReviewStatus,
    type VcsType,
} from '../domain/types.js';
import type { runGateChecks } from '../domain/validator.js';
import type { CreateAuditSessionInput } from '../dsh/types.js';
import {
    internalRequest,
    readJson,
    sendError,
    sendJson,
    type ApiRequest,
    type ApiResponse,
} from '../runtime/http-json.js';
import type { JobManager } from '../runtime/jobs.js';
import type { RunAgentResult } from '../runtime/runner.js';
import type { TaskDebugLogStore } from '../runtime/task-debug-log.js';
import { parseIsoTimestamp } from '../store/frontmatter.js';
import type { ReviewStore } from '../store/index.js';
import { canonicalRepoKey, sameRepoRoot, type RepoRecoveryStore } from '../store/recovery-store.js';
import {
    GitEmptySharedCandidateSource,
    GitHeadCandidateSource,
    SvnBaseCandidateSource,
    type SharedCandidateSource,
} from '../store/shared-facts.js';
import type { VcsAdapter } from '../vcs/index.js';

export { internalRequest, readJson, sendError, sendJson, type ApiRequest, type ApiResponse };

export const API_PREFIX = '/dsh-code-review/api';
export const APP_VERSION = '1.0.0';

export interface TrustedActor {
    userId: string;
    reviewIdentity: string;
    commandId?: string;
    managedAuditSession?: {
        signal: AbortSignal;
        onCreated(auditId: string, sessionId: string): void;
        reportStopping?: (line: string) => Promise<void>;
        nodeShutdown?: AbortSignal;
    };
    scheduledAudit?: NonNullable<ManagedCommand['scheduledAudit']> & {
        target: string;
        signal: AbortSignal;
    };
    onStage1Committed?: (commitRevision: string) => Promise<void>;
}

export interface ApiInvocation {
    method: 'GET' | 'POST' | 'PUT';
    path: string;
    query?: Record<string, string | number | boolean>;
    body?: Record<string, unknown>;
    actor?: TrustedActor;
}

export interface ApiInvocationResult {
    status: number;
    body: unknown;
    headers: Record<string, string>;
}

const actorContext = new AsyncLocalStorage<TrustedActor>();
const sharedContext = new AsyncLocalStorage<{ root: string; view: SharedView }>();

export function withSharedView<T>(root: string, view: SharedView, task: () => T): T {
    return sharedContext.run({ root, view }, task);
}

export function currentTrustedActor(): TrustedActor | undefined {
    return actorContext.getStore();
}

export function withTrustedActor<T>(actor: TrustedActor, task: () => T): T {
    return actorContext.run(Object.freeze({ ...actor }), task);
}

export interface ApiDeps {
    auditSessionTools?: boolean;
    auditStageExecutor?: ExecuteAuditStage;
    auditHostSubagent?: (request: StageRunRequest) => Promise<StageRunOutcome>;
    hasAuditHostSubagent?: () => boolean;
    auditStageGates?: typeof runGateChecks;
    runModeC?: (input: {
        prompt: string;
        cwd: string;
        signal?: AbortSignal;
    }) => Promise<RunAgentResult>;
    settings: AppSettings;
    saveSettings?: (settings: AppSettings) => Promise<AppSettings>;
    resolveCredential?: (reference: string) => Promise<string | undefined>;
    decorateVcs?: (vcs: VcsAdapter) => VcsAdapter;
    resolveSessionCwd?: (sessionId: string) => string | undefined;
    createAuditSession?: (input: CreateAuditSessionInput) => Promise<{ sessionId: string }>;
    withAuditSessionIdle?: (
        sessionId: string,
        requestId: string,
        signal: AbortSignal,
        finalize: (signal: AbortSignal) => Promise<void | false>,
    ) => Promise<boolean>;
    stopAuditSession?: (
        sessionId: string,
        signal: AbortSignal,
        processStopped: Promise<boolean>,
    ) => Promise<boolean>;
    onAuditTurnEnd?: (sessionId: string, callback: () => void) => () => void;
    statePath?: string;
    debugLogStore?: TaskDebugLogStore;
}

export interface Runtime {
    root: string;
    store: ReviewStore;
    vcs: VcsAdapter;
    vcsType: VcsType;
}

export interface SharedView {
    source: SharedCandidateSource;
    snapshot: string | null;
}

export async function sharedViewFor(runtime: Runtime): Promise<SharedView | undefined> {
    const managed = sharedContext.getStore();
    if (managed && sameRepoRoot(managed.root, runtime.root)) return managed.view;
    if (runtime.vcsType === 'git') {
        const source = await GitHeadCandidateSource.create(runtime.root).catch(() => null);
        if (source) return { source, snapshot: await source.snapshotId() };
        return { source: new GitEmptySharedCandidateSource(runtime.root), snapshot: null };
    }
    if (runtime.vcsType === 'svn') {
        const source = new SvnBaseCandidateSource(runtime.root);
        return { source, snapshot: await source.snapshotId() };
    }
    return undefined;
}

export async function sharedSourceFor(
    runtime: Runtime,
): Promise<SharedCandidateSource | undefined> {
    return (await sharedViewFor(runtime))?.source;
}

/** 在隔离临时目录中物化共享快照原始补丁字节并执行只读预检，绝不回落磁盘工作区补丁（I14）。 */
export async function runIsolatedPatchCheck(params: {
    runtime: Runtime;
    candidateId: string;
    optionId: string;
    patchId: number;
    patchFile: string;
    base: string;
    source?: SharedCandidateSource;
    signal?: AbortSignal;
}): Promise<OptionPatchCheck | null> {
    const { runtime, candidateId, optionId, patchId, patchFile, base, source, signal } = params;
    const [month = '', slug = ''] = candidateId.split('/');
    if (!month || !slug) return null;

    const patchBytes = await runtime.store
        .readPatchBytes(month, slug, patchFile, source)
        .catch(() => null);
    if (!patchBytes || patchBytes.length === 0 || signal?.aborted) {
        return {
            optionId,
            patchId,
            state: 'unknown',
            checkedBase: base,
            checkedAt: new Date().toISOString(),
        };
    }

    let tmpDir: string | null = null;
    try {
        tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-patch-check-'));
        const tmpPatch = path.join(tmpDir, path.basename(patchFile));
        await writeFile(tmpPatch, patchBytes);
        if (signal?.aborted) return null;
        const check = await runtime.vcs.checkPatch(tmpPatch);
        if (signal?.aborted) return null;
        return {
            optionId,
            patchId,
            state: check.ok ? 'clean' : check.conflict ? 'conflicted' : 'unknown',
            checkedBase: base,
            checkedAt: new Date().toISOString(),
        };
    } catch {
        if (signal?.aborted) return null;
        return {
            optionId,
            patchId,
            state: 'unknown',
            checkedBase: base,
            checkedAt: new Date().toISOString(),
        };
    } finally {
        if (tmpDir) {
            await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }
}

export function stringField(body: Record<string, unknown>, key: string): string {
    const value = body[key];
    return typeof value === 'string' ? value : '';
}

export function numberField(body: Record<string, unknown>, key: string): number {
    const value = body[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function guardFrom(body: Record<string, unknown>): ConcurrencyGuard {
    const expectedRevision = numberField(body, 'expectedRevision');
    const expectedOwner = stringField(body, 'expectedOwner');
    const expectedUpdatedAt = stringField(body, 'expectedUpdatedAt');
    if (!Number.isInteger(expectedRevision) || expectedRevision <= 0 || !expectedOwner) {
        throw new ApiError(
            400,
            'bad_request',
            '缺少或非法的并发校验信息（expectedRevision / expectedOwner）',
        );
    }
    if (!expectedUpdatedAt || parseIsoTimestamp(expectedUpdatedAt) === null) {
        throw new ApiError(400, 'bad_request', '缺少或非法的并发校验信息（expectedUpdatedAt）');
    }
    return { expectedRevision, expectedOwner, expectedUpdatedAt };
}

export function selectionFrom(body: Record<string, unknown>): IssueSelection | undefined {
    const optionId = stringField(body, 'optionId').trim();
    const patchId = numberField(body, 'patchId');
    if (!optionId && patchId === 0) return undefined;
    if (!optionId || !Number.isInteger(patchId) || patchId <= 0) {
        throw new ApiError(400, 'bad_request', '必须同时提供合法的 optionId 与正整数 patchId');
    }
    return { optionId, patchId };
}

export function requireSelectionFrom(body: Record<string, unknown>): IssueSelection {
    const selection = selectionFrom(body);
    if (!selection) {
        throw new ApiError(400, 'bad_request', '必须显式指定 optionId 与 patchId');
    }
    return selection;
}

export function isAnchor(
    value: unknown,
): value is { snippet: string; before?: string; after?: string; extra?: Record<string, unknown> } {
    if (typeof value !== 'object' || value === null) return false;
    const record = value as Record<string, unknown>;
    return (
        typeof record['snippet'] === 'string' &&
        record['snippet'].trim().length > 0 &&
        (record['before'] === undefined || typeof record['before'] === 'string') &&
        (record['after'] === undefined || typeof record['after'] === 'string')
    );
}

export function idFrom(url: URL): string {
    const id = url.searchParams.get('id') ?? '';
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    return id;
}

export function filterFrom(url: URL, owner: string): ReviewFilter {
    const statusParam = url.searchParams.get('statuses') ?? '';
    const statuses = statusParam
        .split(',')
        .map((item) => item.trim())
        .filter((item): item is ReviewStatus => REVIEW_STATUSES.includes(item as ReviewStatus));
    const tag = url.searchParams.get('tag')?.trim();
    const dir = url.searchParams.get('dir')?.trim();
    const text = url.searchParams.get('text')?.trim();
    const createdAfter = url.searchParams.get('createdAfter')?.trim();
    const createdBefore = url.searchParams.get('createdBefore')?.trim();
    const rawResolution = url.searchParams.get('resolution')?.trim();
    const resolution =
        rawResolution && ISSUE_RESOLUTIONS.includes(rawResolution as IssueResolution)
            ? (rawResolution as IssueResolution)
            : undefined;
    const filter: ReviewFilter = { owner };
    if (statuses.length > 0) filter.statuses = statuses;
    if (resolution) filter.resolution = resolution;
    if (tag) filter.tag = tag;
    if (dir) filter.dir = dir;
    if (text) filter.text = text;
    if (createdAfter) filter.createdAfter = createdAfter;
    if (createdBefore) filter.createdBefore = createdBefore;
    return filter;
}

/**
 * 仓库级串行写锁：
 * - 将 `lockContext` 重入守卫下沉至 `withWriteLock`，堵死任何直接调用 `withWriteLock` 导致的同仓死锁；
 * - 仅在明确 `ApiError(412, 'not_configured')` 且未指定 `expectedRepoRoot` 时允许无锁执行；
 * - 尾节点释放后立即从 `writeLocks` Map 删除空闲 key，避免长期运行内存增长。
 */
export class RepoLock {
    private readonly writeLocks = new Map<string, Promise<unknown>>();
    private readonly lockContext = new AsyncLocalStorage<string>();

    /** 脱离当前写锁的 AsyncLocalStorage 作用域（用于派发异步后台任务，同时保留 actorContext 等其他上下文）。 */
    runOutsideLockContext<T>(fn: () => T): T {
        return this.lockContext.exit(fn);
    }

    withWriteLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
        const key = canonicalRepoKey(repoRoot);
        if (this.lockContext.getStore() === key) {
            return Promise.reject(
                new ApiError(
                    500,
                    'internal',
                    'repo 锁重入：当前调用链已在同仓写锁临界区内再次取锁',
                ),
            );
        }
        const previous = this.writeLocks.get(key) ?? Promise.resolve();
        const runLocked = () => this.lockContext.run(key, fn);
        const next = previous.then(runLocked, runLocked);
        const tail = next.then(
            () => undefined,
            () => undefined,
        );
        this.writeLocks.set(key, tail);
        void tail.finally(() => {
            if (this.writeLocks.get(key) === tail) {
                this.writeLocks.delete(key);
            }
        });
        return next;
    }

    async withRepoLock<T>(
        url: URL,
        runtimeFor: (url: URL) => Promise<Runtime>,
        fn: () => Promise<T>,
    ): Promise<T> {
        let runtime: Runtime;
        try {
            runtime = await runtimeFor(url);
        } catch (error) {
            if (
                !url.searchParams.has('expectedRepoRoot') &&
                error instanceof ApiError &&
                error.status === 412 &&
                error.code === 'not_configured'
            ) {
                return fn();
            }
            throw error;
        }
        return this.withWriteLock(runtime.root, fn);
    }
}

export type ApiJobManager = Pick<JobManager, 'start' | 'get' | 'getIncremental' | 'list' | 'abort'>;

export interface ApiHost {
    readonly deps: ApiDeps;
    currentSettings(): AppSettings;
    updateSettings(next: AppSettings): void;
    readonly jobManager: ApiJobManager;
    readonly lastConfigErrors: readonly string[];
    readonly detectedVcsType: VcsType | null;
    configErrorsFor(root?: string): readonly string[];
    detectedVcsTypeFor(root?: string): VcsType | null;

    runtimeFor(url: URL): Promise<Runtime>;
    ownerFor(root: string): Promise<string>;
    withWriteLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T>;

    readonly auditLifecycle: AuditLifecycle;
    readonly auditCoordinator: DesktopAuditSessionCoordinator;
    readonly recoveryStore: RepoRecoveryStore;
    auditStateDir(): string;
    ensureNoAuditRunning(root?: string): void;
    leaseLookup(auditId: string): AuditLeaseRecord | undefined;
    leaseTransition(auditId: string, state: 'released' | 'releasable'): Promise<void>;
    readonly auditJobFinishes: Map<string, (result?: unknown) => void>;
    readonly auditJobLeases: Map<string, string>;

    startAiFixJob(
        runtime: Runtime,
        id: string,
        guard: ConcurrencyGuard,
        selection: IssueSelection,
        intent?: 'revise' | 'rebase',
    ): Promise<JobRecord>;
}
