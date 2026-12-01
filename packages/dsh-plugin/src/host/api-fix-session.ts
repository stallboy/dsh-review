/**
 * 交互式 Mode B 提案会话（POST /fix-session、POST /fix-session/release）与持久化工作副本占用（AC-API-01 / SPEC §5.4）：
 * - 受理前强制校验完整 ConcurrencyGuard、显式 optionId/patchId、Owner、合法状态、总体/本方案未解决评论与干净工作区；
 * - 占用记录持久化到 DSH_HOME 状态目录（重启后仍阻塞并发写，绝不靠 1 小时盲超时自动释放）；
 * - 仅在核验会话停止且业务工作区干净还原后才释放占用（支持回合结束自动核验与显式释放）。
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
    guardFrom,
    readJson,
    requireSelectionFrom,
    sendJson,
    sharedSourceFor,
    stringField,
    type ApiHost,
    type ApiRequest,
    type ApiResponse,
    type FixSessionOccupancy,
    type Runtime,
} from './api-context.js';
import { COMMENTABLE_STATUSES, requireExplicitSelection } from './issue-review.js';
import { canonicalRepoKey, type RepoRecoveryStore } from './recovery-store.js';
import {
    buildModeBPrompt,
    loadProposalSystemPrompt,
    unresolvedCommentsForOption,
    wrapAgentPrompt,
} from './runner.js';
import { atomicWriteJson, dshHome } from './settings.js';
import { ApiError } from './types.js';

export class FixSessionRegistry {
    private readonly filePath: string;
    private readonly recoveryStore?: RepoRecoveryStore;
    private entries = new Map<string, FixSessionOccupancy>();
    private inFlightCreations = new Map<string, string>();
    private unsubscribes = new Map<string, () => void>();
    private loaded = false;

    constructor(statePath?: string, recoveryStore?: RepoRecoveryStore) {
        const dir = statePath ? path.dirname(statePath) : path.join(dshHome(), 'dsh-code-review');
        this.filePath = path.join(dir, 'fix-sessions.json');
        if (recoveryStore) this.recoveryStore = recoveryStore;
    }

    async load(): Promise<void> {
        if (this.loaded) return;
        let text: string;
        try {
            text = await readFile(this.filePath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                this.loaded = true;
                return;
            }
            throw error;
        }
        const raw = JSON.parse(text) as unknown;
        if (!Array.isArray(raw)) {
            throw new Error(`持久化提案会话占用状态格式无效：${this.filePath}`);
        }
        for (const item of raw) {
            if (
                item &&
                typeof item === 'object' &&
                typeof (item as FixSessionOccupancy).root === 'string'
            ) {
                const entry = item as FixSessionOccupancy;
                this.entries.set(canonicalRepoKey(entry.root), entry);
            }
        }
        this.loaded = true;
    }

    private async persist(): Promise<void> {
        await atomicWriteJson(this.filePath, [...this.entries.values()]);
    }

    activeFor(root: string): FixSessionOccupancy | undefined {
        return this.entries.get(canonicalRepoKey(root));
    }

    anyActive(): FixSessionOccupancy | undefined {
        return this.entries.values().next().value;
    }

    async acquire(entry: FixSessionOccupancy): Promise<string> {
        await this.load();
        const key = canonicalRepoKey(entry.root);
        if (this.entries.has(key)) {
            const current = this.entries.get(key)!;
            throw new ApiError(
                409,
                'conflict',
                `工作副本正被交互式提案会话占用（${current.candidateId} / session ${current.sessionId || '启动中'}），须先确认停止并收尾或清理后再操作`,
            );
        }
        const token = entry.occupancyToken || randomUUID();
        const stored: FixSessionOccupancy = { ...entry, occupancyToken: token };
        this.entries.set(key, stored);
        if (stored.state === 'creating') {
            this.inFlightCreations.set(key, token);
        }
        try {
            await this.persist();
        } catch (error) {
            this.entries.delete(key);
            this.finishCreation(stored.root, token);
            throw error;
        }
        return token;
    }

    finishCreation(root: string, token: string): void {
        const key = canonicalRepoKey(root);
        if (this.inFlightCreations.get(key) === token) {
            this.inFlightCreations.delete(key);
        }
    }

    async updateSessionId(root: string, token: string, sessionId: string): Promise<boolean> {
        const entry = this.entries.get(canonicalRepoKey(root));
        if (!entry) return false;
        if (entry.occupancyToken && entry.occupancyToken !== token) return false;
        entry.sessionId = sessionId;
        entry.state = 'active';
        await this.persist();
        return true;
    }

    attachTurnListener(root: string, unsubscribe: () => void): void {
        const key = canonicalRepoKey(root);
        this.unsubscribes.get(key)?.();
        this.unsubscribes.set(key, unsubscribe);
    }

    /**
     * 仅当无本进程创建中会话、根会话已确认停止（宿主提供 stopSession 并返回 true，或由宿主维护窗口
     * withAuditSessionIdle 确认空闲）且业务工作区经核验确认干净时，才释放持久化占用。
     * 创建中或缺失停止核验能力时 fail-closed 保留占用；处于 RECOVERY_REQUIRED 态时严禁调用
     * revertBusinessWorkspace() 破坏待排查现场，仅做只读洁净校验（AC-RECOVERY-01）。
     */
    async releaseVerified(
        root: string,
        runtime: Runtime,
        stopSession?: (
            sessionId: string,
            signal: AbortSignal,
            processStopped: Promise<boolean>,
        ) => Promise<boolean>,
        options?: { sessionIdleConfirmed?: boolean; recoveryBlocked?: boolean },
    ): Promise<boolean> {
        await this.load();
        const key = canonicalRepoKey(root);
        const entry = this.entries.get(key);
        if (!entry) return true;
        // 本进程仍在执行 createFixSession（含尚未拿到 sessionId 与正在投递提示词）时严禁释放，防止新会话失去互斥保护。
        if (this.inFlightCreations.has(key)) return false;

        if (!options?.sessionIdleConfirmed) {
            // 未经宿主维护窗口确认空闲时，缺失 stopSession 能力必须 fail-closed，空 sessionId 同样不得绕过核验。
            if (!stopSession) return false;
            entry.state = 'verifying';
            await this.persist().catch(() => undefined);
            if (entry.sessionId) {
                const stopped = await stopSession(
                    entry.sessionId,
                    AbortSignal.timeout(15_000),
                    Promise.resolve(true),
                ).catch(() => false);
                if (!stopped) return false;
            }
        } else {
            entry.state = 'verifying';
            await this.persist().catch(() => undefined);
        }

        const recoveryBlocked = Boolean(
            options?.recoveryBlocked || this.recoveryStore?.blockerFor(root),
        );
        if (!recoveryBlocked) {
            await runtime.vcs.revertBusinessWorkspace().catch(() => undefined);
        }
        const clean = await runtime.vcs.ensureCleanWorkspace().catch(() => null);
        if (!clean?.clean) return false;

        if (this.entries.get(key) !== entry || this.inFlightCreations.has(key)) return false;
        this.unsubscribes.get(key)?.();
        this.unsubscribes.delete(key);
        this.entries.delete(key);
        await this.persist();
        return true;
    }

    /** 仅在 createFixSession 尚未创建出任何会话且工作区未动时，按 occupancyToken 精确回滚对应占位。 */
    async abortUncreated(root: string, token: string): Promise<void> {
        const key = canonicalRepoKey(root);
        const entry = this.entries.get(key);
        if (!entry) {
            this.finishCreation(root, token);
            return;
        }
        if (entry.occupancyToken && entry.occupancyToken !== token) return;
        if (entry.sessionId) return;
        this.finishCreation(root, token);
        this.unsubscribes.get(key)?.();
        this.unsubscribes.delete(key);
        this.entries.delete(key);
        await this.persist().catch(() => undefined);
    }
}

export async function handleCreateFixSession(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
    registry: FixSessionRegistry,
): Promise<void> {
    if (!host.deps.createFixSession) {
        throw new ApiError(
            412,
            'not_configured',
            '当前宿主环境未提供交互式 DSH 会话能力（createFixSession）',
        );
    }
    const body = await readJson(req);
    const id = stringField(body, 'id');
    if (!id) throw new ApiError(400, 'bad_request', '缺少问题 id');
    const guard = guardFrom(body);
    const requestedSelection = requireSelectionFrom(body);

    const runtime = await host.runtimeFor(url);
    host.ensureNoAuditRunning(runtime.root);
    const actor = await host.ownerFor(runtime.root);

    // 在 repo 锁内完成前置核验与持久占用登记，不在等待会话投递期间长期占用 repo 锁。
    const prepared = await host.withWriteLock(runtime.root, async () => {
        host.recoveryStore.assertNotBlocked(runtime.root);
        host.ensureNoAuditRunning(runtime.root);
        const source = await sharedSourceFor(runtime);
        const base = await runtime.vcs.getCurrentBase();
        if (!base) throw new ApiError(412, 'not_configured', '当前仓库没有可用的基线提交');
        const detail = await runtime.store.get(id, base, source, undefined, requestedSelection);
        if (detail.local) {
            throw new ApiError(
                409,
                'conflict',
                '问题存在未提交的本地改动（local），请先清理或提交后再发起交互式提案修订',
            );
        }
        const candidate = detail.candidate;
        if (candidate.parseError)
            throw new ApiError(409, 'conflict', `问题记录损坏：${candidate.parseError}`);
        const meta = candidate.meta;

        runtime.store.checkGuard(meta, guard);
        if (meta.owner !== actor) {
            throw new ApiError(
                403,
                'forbidden',
                `仅当前共享负责人 ${meta.owner} 可发起交互式提案修订`,
            );
        }
        if (!COMMENTABLE_STATUSES.has(meta.status)) {
            throw new ApiError(
                409,
                'conflict',
                `当前状态 ${meta.status} 不允许发起 Mode B 提案修订会话`,
            );
        }

        const { option, patch } = requireExplicitSelection(meta, requestedSelection);
        const unresolved = unresolvedCommentsForOption(meta.comments, option.id);
        if (unresolved.length === 0) {
            throw new ApiError(
                409,
                'conflict',
                `方案 ${option.id} 及总体意见中没有未解决评论，无需启动修订会话`,
            );
        }

        const clean = await runtime.vcs.ensureCleanWorkspace();
        if (!clean.clean) {
            throw new ApiError(
                409,
                'conflict',
                `启动提案修订会话前业务工作区必须干净：${clean.message}`,
            );
        }

        const systemPrompt = await loadProposalSystemPrompt();
        const userPrompt = buildModeBPrompt({
            candidate,
            option,
            patchEntry: patch,
            patchText: detail.patchText,
            targetBase: base,
            vcsType: runtime.vcsType,
            intent: 'revise',
            mode: 'session',
        });
        const prompt = wrapAgentPrompt(systemPrompt, userPrompt);
        const title = `提案修订：${meta.title}（${option.id}）`;

        const occupancyToken = await registry.acquire({
            root: runtime.root,
            candidateId: candidate.id,
            optionId: option.id,
            patchId: patch.id,
            sessionId: '',
            owner: actor,
            createdAt: new Date().toISOString(),
            state: 'creating',
        });

        return { candidate, option, patch, prompt, title, occupancyToken };
    });

    const ownerSessionId = url.searchParams.get('sessionId') ?? undefined;
    const requestId = `fix-session-${randomUUID()}`;
    let sessionId = '';
    try {
        const created = await host.deps.createFixSession({
            cwd: runtime.root,
            title: prepared.title,
            prompt: prepared.prompt,
            requestId,
            ...(ownerSessionId ? { ownerSessionId } : {}),
            onCreated: async (sid) => {
                sessionId = sid;
                await registry.updateSessionId(runtime.root, prepared.occupancyToken, sid);
            },
        });
        sessionId = created.sessionId;
        await registry.updateSessionId(runtime.root, prepared.occupancyToken, sessionId);
    } catch (error) {
        if (sessionId) {
            // 异常前已创建出会话（如 prompt 投递失败）：确保持久化该 sessionId 并保留占用等待停止核验。
            await registry
                .updateSessionId(runtime.root, prepared.occupancyToken, sessionId)
                .catch(() => undefined);
        } else {
            // 仅在确认工作区仍干净且未留下会话时按 occupancyToken 精确回滚占位；否则保留占用等待核验。
            const clean = await runtime.vcs.ensureCleanWorkspace().catch(() => null);
            if (clean?.clean) {
                await registry.abortUncreated(runtime.root, prepared.occupancyToken);
            }
        }
        throw error;
    } finally {
        registry.finishCreation(runtime.root, prepared.occupancyToken);
    }

    // 宿主提供 withAuditSessionIdle 时仅以其维护窗口作为自动释放信号，避免 onAuditTurnEnd 抢先终止多轮活跃交互会话；
    // 无 withAuditSessionIdle 时才退回 onAuditTurnEnd，且仍须经 stopAuditSession 核验停止。
    const cleanups: Array<() => void> = [];
    let releasing = false;
    const triggerRelease = async (sessionIdleConfirmed: boolean): Promise<void> => {
        if (releasing || !registry.activeFor(runtime.root)) return;
        releasing = true;
        try {
            await host.withWriteLock(runtime.root, async () => {
                await registry.releaseVerified(runtime.root, runtime, host.deps.stopAuditSession, {
                    sessionIdleConfirmed,
                    recoveryBlocked: Boolean(host.recoveryStore.blockerFor(runtime.root)),
                });
            });
        } finally {
            releasing = false;
        }
    };
    if (host.deps.withAuditSessionIdle) {
        const idleController = new AbortController();
        cleanups.push(() => idleController.abort());
        void host.deps
            .withAuditSessionIdle(sessionId, requestId, idleController.signal, async () => {
                await triggerRelease(true);
            })
            .catch(() => undefined);
    } else if (host.deps.onAuditTurnEnd) {
        cleanups.push(
            host.deps.onAuditTurnEnd(sessionId, () => {
                void triggerRelease(false).catch(() => undefined);
            }),
        );
    }
    if (cleanups.length > 0) {
        registry.attachTurnListener(runtime.root, () => {
            for (const cleanup of cleanups) cleanup();
        });
    }

    sendJson(res, 202, {
        sessionId,
        title: prepared.title,
        candidateId: prepared.candidate.id,
        revision: prepared.candidate.meta.recordRevision,
        optionId: prepared.option.id,
        patchId: prepared.patch.id,
        prompt: prepared.prompt,
    });
}

/** POST /fix-session/release — 人工确认提案会话已停止后，经宿主核验停止并还原工作区干净才释放持久化占用。 */
export async function handleReleaseFixSession(
    host: ApiHost,
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
    registry: FixSessionRegistry,
): Promise<void> {
    const body = await readJson(req);
    if (body['confirmStopped'] !== true) {
        throw new ApiError(
            422,
            'bad_request',
            '释放提案会话占用前必须显式确认 confirmStopped=true',
        );
    }
    const runtime = await host.runtimeFor(url);
    const current = registry.activeFor(runtime.root);
    if (!current) {
        sendJson(res, 200, { released: true, message: '当前仓库无活跃的提案会话占用' });
        return;
    }
    const released = await registry.releaseVerified(
        runtime.root,
        runtime,
        host.deps.stopAuditSession,
        { recoveryBlocked: Boolean(host.recoveryStore.blockerFor(runtime.root)) },
    );
    if (!released) {
        throw new ApiError(
            409,
            'conflict',
            `无法核验提案会话 ${current.sessionId || '(未知)'} 已完全停止且工作区已还原干净，保留占用阻塞并发写`,
        );
    }
    sendJson(res, 200, {
        released: true,
        sessionId: current.sessionId,
        candidateId: current.candidateId,
        message: '已核验提案会话停止且工作区干净，工作副本占用已释放',
    });
}
