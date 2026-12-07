/**
 * 评审 HTTP API 网关：
 * - 按仓库路径隔离 `configErrorsByRoot` 与 `detectedVcsByRoot`，消除多仓诊断串台；
 * - 为 `initPromise` 挂载静默 catch 防止 Node 24 启动未捕获 rejection，同时保留 `ready()` 抛错语义；
 * - 捕获路径参数 `decodeURIComponent` 的 `URIError` 返回 `400 bad_request`；
 * - `closeAudit()` 同步标记 `auditLifecycle.markClosed()`，确保全部租约写入受停机守卫保护。
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DesktopAuditSessionCoordinator } from '../audit/coordinator.js';
import { AuditLifecycle, type AuditLeaseRecord, type LeaseStore } from '../audit/lifecycle.js';
import { runAuditSelfTest, type AuditSelfTestOutcome } from '../audit/self-test.js';
import type { AuditExecutor } from '../audit/stage-runner.js';
import type { AuditStageSession } from '../audit/stage-session.js';
import type { AuditHistoryQueryParams } from '../domain/audit-history.js';
import {
    ApiError,
    type AppSettings,
    type ConcurrencyGuard,
    type IssueSelection,
    type JobRecord,
    type VcsType,
} from '../domain/types.js';
import { JobManager } from '../runtime/jobs.js';
import {
    atomicWriteJson,
    dshHome,
    inspectVcsDirectory,
    validateSettings,
} from '../runtime/settings.js';
import { ReviewStore } from '../store/index.js';
import { canonicalRepoKey, RepoRecoveryStore, sameRepoRoot } from '../store/recovery-store.js';
import { createVcs } from '../vcs/index.js';
import { handleAuditFinalize, handleAuditRelease, handleJobCancel } from './audit-controls.js';
import {
    handleAuditSession,
    handleAuditStart,
    publishAuditStagesForSession,
    queryAuditHistoryForSession,
    runAuditHistoryReviewForSession,
    runAuditPatchForSession,
    runAuditScanForSession,
    runAuditVerifyForSession,
} from './audit-session.js';
import {
    API_PREFIX,
    currentTrustedActor,
    internalRequest,
    readJson,
    RepoLock,
    sendError,
    sendJson,
    withTrustedActor,
    type ApiDeps,
    type ApiHost,
    type ApiInvocation,
    type ApiInvocationResult,
    type ApiJobManager,
    type ApiRequest,
    type ApiResponse,
    type Runtime,
} from './context.js';
import {
    handleAudits,
    handleCandidate,
    handleDiff,
    handleFindings,
    handleHealth,
    handlePatch,
    handleQueue,
    handleReviewers,
    ReadModelCaches,
} from './readmodels.js';
import { matchRoute } from './routes.js';
import {
    handleAiFix,
    handleApprove,
    handleCandidateFinalize,
    handleComment,
    handleCommentsBatch,
    handleCommentStatus,
    handleFindingDecision,
    handleRebase,
    handleSync,
    handleTakeover,
    runModeBJob,
} from './writers.js';

export {
    API_PREFIX,
    APP_VERSION,
    currentTrustedActor,
    withSharedView,
    withTrustedActor,
} from './context.js';
export type {
    ApiDeps,
    ApiInvocation,
    ApiInvocationResult,
    ApiRequest,
    ApiResponse,
    SharedView,
    TrustedActor,
} from './context.js';

function decodeRouteParam(raw: string | undefined, label: string): string {
    try {
        return decodeURIComponent(raw ?? '');
    } catch {
        throw new ApiError(400, 'bad_request', `无效的 URL 编码参数（${label}）`);
    }
}

class FileLeaseStore implements LeaseStore {
    constructor(private readonly filePath: string) {}

    async load(): Promise<AuditLeaseRecord[]> {
        let text: string;
        try {
            text = await readFile(this.filePath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
            throw error;
        }
        const raw = JSON.parse(text) as unknown;
        if (Array.isArray(raw)) return raw as AuditLeaseRecord[];
        if (raw && typeof raw === 'object' && Array.isArray((raw as { leases?: unknown }).leases)) {
            return (raw as { leases: AuditLeaseRecord[] }).leases;
        }
        throw new Error(`持久化审查租约状态格式无效：${this.filePath}`);
    }

    async save(leases: AuditLeaseRecord[]): Promise<void> {
        await atomicWriteJson(this.filePath, { leases });
    }
}

export class ReviewApi implements ApiHost {
    private readonly jobs: JobManager;
    readonly jobManager: ApiJobManager;
    readonly auditLifecycle: AuditLifecycle;
    readonly auditCoordinator = new DesktopAuditSessionCoordinator();
    readonly recoveryStore: RepoRecoveryStore;
    readonly auditJobFinishes = new Map<string, (result?: unknown) => void>();
    readonly auditJobLeases = new Map<string, string>();
    private readonly stateDir: string;
    private readonly repoLock = new RepoLock();
    private readonly caches = new ReadModelCaches();
    private readonly runtimeCache = new Map<string, Runtime>();
    private readonly configErrorsByRoot = new Map<string, string[]>();
    private readonly detectedVcsByRoot = new Map<string, VcsType | null>();
    private settings: AppSettings;
    private lastRepoKey = '';
    private closed = false;
    private readonly initPromise: Promise<void>;

    constructor(readonly deps: ApiDeps) {
        this.settings = { ...deps.settings };
        this.jobs = new JobManager({
            ...(deps.debugLogStore ? { debugLogStore: deps.debugLogStore } : {}),
            resolveCommandId: () => currentTrustedActor()?.commandId,
        });
        this.jobManager = {
            start: (...args) => this.repoLock.runOutsideLockContext(() => this.jobs.start(...args)),
            get: (id) => this.jobs.get(id),
            getIncremental: (id, logOffset) => this.jobs.getIncremental(id, logOffset),
            list: () => this.jobs.list(),
            abort: (id) => this.jobs.abort(id),
        };
        const stateFile =
            deps.statePath ?? path.join(dshHome(), 'dsh-code-review', 'runtime-state.json');
        const resolvedState = path.resolve(stateFile);
        const resolvedRepo = deps.settings.repoRoot ? path.resolve(deps.settings.repoRoot) : '';
        const stateInsideRepo = Boolean(
            resolvedRepo &&
                canonicalRepoKey(resolvedState).startsWith(
                    `${canonicalRepoKey(resolvedRepo)}${path.sep}`,
                ),
        );
        const recoveryFile = stateInsideRepo
            ? path.join(
                  os.tmpdir(),
                  'dsh-code-review-recovery',
                  `${createHash('sha256').update(resolvedState).digest('hex').slice(0, 16)}.json`,
              )
            : path.join(
                  path.dirname(stateFile),
                  `${path.basename(stateFile, '.json')}-recovery.json`,
              );
        this.stateDir = path.dirname(recoveryFile);
        this.auditLifecycle = new AuditLifecycle(new FileLeaseStore(stateFile));
        this.recoveryStore = new RepoRecoveryStore(recoveryFile);
        this.initPromise = Promise.all([
            this.auditLifecycle.load(),
            this.recoveryStore.load(),
        ]).then(() => undefined);
        // 挂载兜底 catch 防止调用方未立即 await ready() 时在 Node 24 触发 unhandledRejection；ready() 仍原样抛出。
        this.initPromise.catch(() => undefined);
    }

    auditStateDir(): string {
        return this.stateDir;
    }

    configErrorsFor(root?: string): readonly string[] {
        const key = root ? canonicalRepoKey(root) : this.lastRepoKey;
        return this.configErrorsByRoot.get(key) ?? this.configErrorsByRoot.get('') ?? [];
    }

    detectedVcsTypeFor(root?: string): VcsType | null {
        const key = root ? canonicalRepoKey(root) : this.lastRepoKey;
        if (this.detectedVcsByRoot.has(key)) return this.detectedVcsByRoot.get(key) ?? null;
        return this.detectedVcsByRoot.get('') ?? null;
    }

    get lastConfigErrors(): readonly string[] {
        return this.configErrorsFor(this.settings.repoRoot || undefined);
    }

    get detectedVcsType(): VcsType | null {
        return this.detectedVcsTypeFor(this.settings.repoRoot || undefined);
    }

    private recordRepoDiagnostics(
        rootKey: string,
        vcsType: VcsType | null,
        errors: string[],
    ): void {
        this.lastRepoKey = rootKey;
        if (this.configErrorsByRoot.size > 64 && !this.configErrorsByRoot.has(rootKey)) {
            this.configErrorsByRoot.clear();
            this.detectedVcsByRoot.clear();
        }
        this.configErrorsByRoot.set(rootKey, errors);
        this.detectedVcsByRoot.set(rootKey, vcsType);
    }

    currentSettings(): AppSettings {
        return this.settings;
    }

    updateSettings(next: AppSettings): void {
        this.settings = { ...next };
        this.runtimeCache.clear();
        this.configErrorsByRoot.clear();
        this.detectedVcsByRoot.clear();
    }

    async ready(): Promise<void> {
        await this.initPromise;
    }

    async init(): Promise<void> {
        await this.ready();
    }

    hasAuditStageSession(sessionId: string): boolean {
        if (this.auditCoordinator.getStageSession(sessionId)) return true;
        return this.auditLifecycle
            .all()
            .some((lease) => lease.state !== 'released' && lease.sessionId === sessionId);
    }

    isAuditStopping(auditId: string): boolean {
        return this.auditCoordinator.isAuditStopping(auditId);
    }

    hasActiveAuditWork(auditId: string): boolean {
        const lease = this.auditLifecycle.find(auditId);
        return Boolean(lease?.stageProcessActive);
    }

    async closeAudit(): Promise<void> {
        this.closed = true;
        this.auditLifecycle.markClosed();
        this.auditCoordinator.closeAll();
        this.caches.close();
        for (const job of this.jobManager.list()) {
            if (job.status === 'running') this.jobManager.abort(job.id);
        }
    }

    async runAuditSelfTest(
        signal: AbortSignal,
        onProgress?: (step: string, message: string) => void,
        onDebugLog?: (line: string) => void,
    ): Promise<AuditSelfTestOutcome> {
        const settings = this.currentSettings();
        const auditSession =
            this.deps.createAuditSession && this.deps.auditSessionTools !== false
                ? {
                      auditSessionTools: true,
                      createAuditSession: this.deps.createAuditSession,
                      ...(this.deps.stopAuditSession
                          ? { stopAuditSession: this.deps.stopAuditSession }
                          : {}),
                      ...(this.deps.withAuditSessionIdle
                          ? { withAuditSessionIdle: this.deps.withAuditSessionIdle }
                          : {}),
                      bindStageSession: (
                          sessionId: string,
                          auditId: string,
                          session: AuditStageSession,
                      ) =>
                          this.auditCoordinator.bindStageSession(sessionId, auditId, session, {
                              ephemeral: true,
                          }),
                      unbindStageSession: (sessionId: string) =>
                          this.auditCoordinator.unbindStageSession(sessionId),
                  }
                : undefined;
        return runAuditSelfTest({
            stageExecutors: settings.stageExecutors,
            ...(settings.dshCommand ? { dshCommand: settings.dshCommand } : {}),
            settings,
            ...(this.deps.auditStageExecutor ? { executor: this.deps.auditStageExecutor } : {}),
            ...(this.deps.auditHostSubagent ? { hostSubagent: this.deps.auditHostSubagent } : {}),
            ...(this.deps.hasAuditHostSubagent
                ? { hasHostSubagent: this.deps.hasAuditHostSubagent }
                : {}),
            ...(auditSession ? { auditSession } : {}),
            signal,
            log: (line) => onProgress?.('self-test', line),
            ...(onDebugLog ? { debugLog: onDebugLog } : {}),
        });
    }

    withWriteLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
        return this.repoLock.withWriteLock(repoRoot, fn);
    }

    ensureNoAuditRunning(root?: string): void {
        const lease = root
            ? this.auditLifecycle.blockingLeaseFor(root)
            : this.auditLifecycle.anyBlocking();
        if (lease) {
            throw new ApiError(
                409,
                'conflict',
                `仓库存在未释放的审查租约（${lease.auditId}，状态 ${lease.state}），请先完成收尾或确认停止后释放`,
                { auditId: lease.auditId, leaseState: lease.state },
            );
        }
    }

    leaseLookup(auditId: string): AuditLeaseRecord | undefined {
        return this.auditLifecycle.find(auditId);
    }

    async leaseTransition(auditId: string, state: 'released' | 'releasable'): Promise<void> {
        if (this.closed) throw new Error('Host 已停止，禁止继续修改审查租约');
        await this.auditLifecycle.transition(auditId, state);
    }

    async ownerFor(_root: string): Promise<string> {
        const trusted = currentTrustedActor();
        if (trusted?.reviewIdentity) return trusted.reviewIdentity;
        return this.settings.owner.trim() || '';
    }

    async runtimeFor(url: URL): Promise<Runtime> {
        const sessionId = url.searchParams.get('sessionId')?.trim() || '';
        const sessionCwd = sessionId ? this.deps.resolveSessionCwd?.(sessionId) : undefined;
        const targetRoot = sessionCwd
            ? path.resolve(sessionCwd)
            : this.settings.repoRoot
              ? path.resolve(this.settings.repoRoot)
              : '';
        if (!targetRoot) {
            this.recordRepoDiagnostics('', null, ['未配置目标仓库路径（repoRoot）']);
            throw new ApiError(412, 'not_configured', '尚未配置目标仓库路径（repoRoot）');
        }

        const expectedRoot = url.searchParams.get('expectedRepoRoot')?.trim();
        if (expectedRoot && !sameRepoRoot(expectedRoot, targetRoot)) {
            throw new ApiError(
                409,
                'conflict',
                `仓库上下文已切换（期望 ${expectedRoot}，当前 ${targetRoot}），请刷新页面`,
            );
        }

        const cacheKey = canonicalRepoKey(targetRoot);
        const inspected = inspectVcsDirectory(targetRoot);
        let detected: VcsType | null = inspected.vcsType;
        if (inspected.ambiguous) {
            if (this.settings.vcsType === 'auto') {
                const msg = `工作副本目录同时存在 .svn 与 .git（${targetRoot}），请在设置中显式指定 vcsType 为 "svn" 或 "git"`;
                this.recordRepoDiagnostics(cacheKey, null, [msg]);
                throw new ApiError(412, 'not_configured', msg);
            }
            detected = this.settings.vcsType;
        }
        if (!detected) {
            this.recordRepoDiagnostics(cacheKey, null, [
                `目录不在 Git 或 SVN 仓库内：${targetRoot}`,
            ]);
            throw new ApiError(
                412,
                'not_configured',
                `目录不受 Git 或 SVN 版本控制：${targetRoot}`,
            );
        }
        if (
            !inspected.ambiguous &&
            this.settings.vcsType !== 'auto' &&
            this.settings.vcsType !== detected
        ) {
            const msg = `配置的 VCS 类型（${this.settings.vcsType}）与实际仓库（${detected}）不一致`;
            this.recordRepoDiagnostics(cacheKey, detected, [msg]);
            throw new ApiError(412, 'not_configured', msg);
        }

        const validation = await validateSettings({ ...this.settings, repoRoot: targetRoot });
        this.recordRepoDiagnostics(cacheKey, detected, validation.errors);

        const existing = this.runtimeCache.get(cacheKey);
        if (existing && existing.vcsType === detected) return existing;

        const rawVcs = createVcs(detected, targetRoot, this.settings.baseBranch);
        const vcs = this.deps.decorateVcs ? this.deps.decorateVcs(rawVcs) : rawVcs;
        const runtime: Runtime = {
            root: targetRoot,
            store: new ReviewStore(targetRoot),
            vcs,
            vcsType: detected,
        };
        if (this.runtimeCache.size >= 8) {
            const oldest = this.runtimeCache.keys().next().value;
            if (oldest) this.runtimeCache.delete(oldest);
        }
        this.runtimeCache.set(cacheKey, runtime);
        return runtime;
    }

    async startAiFixJob(
        runtime: Runtime,
        id: string,
        guard: ConcurrencyGuard,
        selection: IssueSelection,
        intent: 'revise' | 'rebase' = 'revise',
    ): Promise<JobRecord> {
        const actor = await this.ownerFor(runtime.root);
        return runModeBJob({ host: this, runtime, id, guard, selection, intent, actor });
    }

    async runAuditHistoryReview(
        sessionId: string,
        task: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        await this.ready();
        return runAuditHistoryReviewForSession(this, sessionId, task, signal, explicitRunner);
    }

    async runAuditScan(
        sessionId: string,
        task: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        await this.ready();
        return runAuditScanForSession(this, sessionId, task, signal, explicitRunner);
    }

    async runAuditVerify(
        sessionId: string,
        task: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        await this.ready();
        return runAuditVerifyForSession(this, sessionId, task, signal, explicitRunner);
    }

    async runAuditPatch(
        sessionId: string,
        task: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        await this.ready();
        return runAuditPatchForSession(this, sessionId, task, signal, explicitRunner);
    }

    async publishAuditStages(
        sessionId: string,
        publication: unknown,
        signal: AbortSignal,
    ): Promise<unknown> {
        await this.ready();
        return publishAuditStagesForSession(this, sessionId, publication, signal);
    }

    async queryAuditHistory(sessionId: string, query?: AuditHistoryQueryParams): Promise<unknown> {
        await this.ready();
        return queryAuditHistoryForSession(this, sessionId, query);
    }

    async invoke(input: ApiInvocation): Promise<ApiInvocationResult> {
        await this.ready();
        const query = input.query
            ? `?${new URLSearchParams(Object.entries(input.query).map(([k, v]): [string, string] => [k, String(v)])).toString()}`
            : '';
        const urlPath = `${API_PREFIX}${input.path}${query}`;
        const req = internalRequest(input.method, urlPath, input.body ?? {});
        let statusCode = 200;
        const headers: Record<string, string> = {};
        let responseBody = '';
        const res: ApiResponse = {
            get statusCode() {
                return statusCode;
            },
            set statusCode(code: number) {
                statusCode = code;
            },
            setHeader(name: string, value: string) {
                headers[name.toLowerCase()] = value;
            },
            end(value?: string | Uint8Array) {
                if (value !== undefined) {
                    responseBody =
                        typeof value === 'string' ? value : Buffer.from(value).toString('utf8');
                }
            },
        };
        const execute = () => this.handle(req, res);
        if (input.actor) await withTrustedActor(input.actor, execute);
        else await execute();
        let parsed: unknown = null;
        try {
            parsed = responseBody ? JSON.parse(responseBody) : null;
        } catch {
            parsed = responseBody;
        }
        return { status: statusCode, body: parsed, headers };
    }

    async handle(req: ApiRequest, res: ApiResponse): Promise<boolean> {
        await this.ready();
        try {
            const method = (req.method ?? 'GET').toUpperCase();
            const rawUrl = req.url ?? '/';
            const url = new URL(rawUrl, 'http://localhost');
            const pathname = url.pathname.startsWith(API_PREFIX)
                ? url.pathname.slice(API_PREFIX.length) || '/'
                : url.pathname;

            const matched = matchRoute(method, pathname);
            if (!matched) {
                throw new ApiError(404, 'not_found', `未找到接口：${method} ${pathname}`);
            }
            const { route, params } = matched;

            const dispatch = async (): Promise<void> => {
                if (
                    route.blockedByActiveAudit ||
                    route.path === '/audit/release' ||
                    route.path === '/audit/finalize'
                ) {
                    await this.auditLifecycle.expireOverdue();
                }
                if (route.blockedByRecovery || route.blockedByActiveAudit) {
                    const runtime = await this.runtimeFor(url);
                    if (route.blockedByRecovery) {
                        this.recoveryStore.assertNotBlocked(runtime.root);
                    }
                    if (route.blockedByActiveAudit) {
                        this.ensureNoAuditRunning(runtime.root);
                    }
                }

                switch (`${route.method} ${route.path}`) {
                    case 'GET /health':
                        return handleHealth(this, req, res, url);
                    case 'GET /queue':
                        return handleQueue(this, req, res, url, this.caches);
                    case 'GET /candidate':
                        return handleCandidate(this, req, res, url, this.caches);
                    case 'GET /patch':
                        return handlePatch(this, req, res, url);
                    case 'GET /diff':
                        return handleDiff(this, req, res, url);
                    case 'GET /jobs':
                        return sendJson(res, 200, { jobs: this.jobManager.list() });
                    case 'GET /jobs/:id': {
                        const jobId = decodeRouteParam(params[0], 'jobId');
                        const sinceRaw = url.searchParams.get('since')?.trim() ?? '';
                        const since = sinceRaw !== '' ? Number(sinceRaw) : undefined;
                        const payload = this.jobManager.getIncremental(
                            jobId,
                            Number.isFinite(since) ? since : undefined,
                        );
                        if (!payload) throw new ApiError(404, 'not_found', `Job 不存在：${jobId}`);
                        return sendJson(res, 200, {
                            ...payload.job,
                            log: payload.log,
                            logOffset: payload.logOffset,
                            totalLogLines: payload.totalLogLines,
                            earliestLogOffset: payload.earliestLogOffset,
                            logResetRequired: payload.logResetRequired,
                        });
                    }
                    case 'GET /reviewers':
                        return handleReviewers(this, req, res, url);
                    case 'GET /audits':
                        return handleAudits(this, req, res, url);
                    case 'GET /findings':
                        return handleFindings(this, req, res, url);

                    case 'POST /comments':
                        return handleComment(this, req, res, url);
                    case 'POST /comments/batch':
                        return handleCommentsBatch(this, req, res, url);
                    case 'POST /comment-status':
                        return handleCommentStatus(this, req, res, url);
                    case 'POST /takeover':
                        return handleTakeover(this, req, res, url);
                    case 'POST /finding/decision':
                        return handleFindingDecision(this, req, res, url);
                    case 'POST /approve':
                        return handleApprove(this, req, res, url);
                    case 'POST /ai-fix':
                        return handleAiFix(this, req, res, url);
                    case 'POST /rebase':
                        return handleRebase(this, req, res, url);
                    case 'POST /candidate/finalize':
                        return handleCandidateFinalize(this, req, res, url);
                    case 'POST /sync':
                        return handleSync(this, req, res, url);

                    case 'POST /audit/session':
                        return handleAuditSession(this, req, res, url);
                    case 'POST /audit':
                        return handleAuditStart(this, req, res, url);
                    case 'POST /audit/finalize':
                        return handleAuditFinalize(this, req, res, url);
                    case 'POST /audit/release':
                        return handleAuditRelease(this, req, res, url);
                    case 'POST /recovery/clear': {
                        const body = await readJson(req);
                        if (
                            body['confirmWorkspaceChecked'] !== undefined &&
                            typeof body['confirmWorkspaceChecked'] !== 'boolean'
                        ) {
                            throw new ApiError(
                                422,
                                'bad_request',
                                'confirmWorkspaceChecked 必须是布尔值',
                            );
                        }
                        if (body['confirmWorkspaceChecked'] === false) {
                            throw new ApiError(
                                422,
                                'bad_request',
                                '解除恢复阻塞必须确认已检查工作区（confirmWorkspaceChecked 不能为 false）',
                            );
                        }
                        const runtime = await this.runtimeFor(url);
                        const blockingLease = this.auditLifecycle.blockingLeaseFor(runtime.root);
                        const allowStage2Lease =
                            blockingLease?.state === 'releasable' &&
                            Boolean(blockingLease.phase && blockingLease.phase !== 'auditing');
                        const result = await this.recoveryStore.clearIfVerified(
                            runtime.root,
                            runtime.vcs,
                            {
                                shadowGitRoot: this.currentSettings().shadowGitRoot,
                            },
                        );
                        if (allowStage2Lease && blockingLease?.commitOutcomeUnknown) {
                            await this.auditLifecycle
                                .transition(blockingLease.auditId, 'releasable', false)
                                .catch(() => undefined);
                        }
                        return sendJson(res, 200, result);
                    }
                    case 'POST /jobs/:id/cancel':
                        return handleJobCancel(
                            this,
                            req,
                            res,
                            decodeRouteParam(params[0], 'jobId'),
                        );
                    default:
                        throw new ApiError(
                            404,
                            'not_found',
                            `未实现的路由：${route.method} ${route.path}`,
                        );
                }
            };

            if (route.requiresRepoLock) {
                await this.repoLock.withRepoLock(url, (u) => this.runtimeFor(u), dispatch);
            } else {
                await dispatch();
            }
            return true;
        } catch (error) {
            sendError(res, error);
            return true;
        }
    }
}
