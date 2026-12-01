/** 后台任务轮询与日志增量拉取 Hook：集中管理 Job 状态、偏移量与完成后的视图刷新。 */

import type { ApiClient } from './api.js';
import type { Detail, Job, ReactLike } from './types.js';

export interface JobPollingContext {
    selectedId: string;
    selectedIssue: { id: string; optionId: string; patchId: number } | null;
    diffMode: 'full' | 'incremental';
    diffFrom: number;
    setSelectedIssue(next: { id: string; optionId: string; patchId: number } | null): void;
    onRebindDetail(): void;
    loadDetail(
        id: string,
        overrideSelection?: { optionId: string; patchId: number } | null,
    ): Promise<void>;
    loadDiff(
        id: string,
        mode: 'full' | 'incremental',
        from: number,
        overrideSelection?: { optionId: string; patchId: number } | null,
    ): Promise<void>;
    loadQueue(): Promise<void>;
    refreshHealth(): Promise<unknown>;
}

export function useJobPolling(
    React: ReactLike,
    params: {
        api: ApiClient;
        detail: Detail | null;
        setBusy(busy: boolean): void;
        setError(message: string): void;
        context: JobPollingContext;
    },
) {
    const { useState, useEffect, useRef } = React;
    const { api, detail, setBusy, setError, context } = params;
    const [job, setJob] = useState<Job | null>(null);
    const jobLogOffsetRef = useRef<number | null>(null);
    const jobLogRef = useRef<string[]>([]);
    const handledTerminalJobIdRef = useRef<string | null>(null);

    // 将最新回调与视图上下文保存在 ref，防止每次日志更新重建 1.2s 定时器。
    const pollContextRef = useRef(context);
    pollContextRef.current = context;

    const handleTerminalJob = async (value: Job): Promise<void> => {
        setBusy(false);
        if (handledTerminalJobIdRef.current === value.id) return;
        handledTerminalJobIdRef.current = value.id;
        const ctx = pollContextRef.current;
        if (ctx.selectedId) {
            let nextSelection: { optionId: string; patchId: number } | null | undefined;
            if (
                value.type === 'ai_fix' ||
                (value.type === 'approve' &&
                    value.result?.status === 'FALLBACK_TO_PENDING' &&
                    value.result?.reason === 'MATERIAL_CHANGE')
            ) {
                if (typeof value.result?.newPatchId === 'number') {
                    const optionId = value.result.optionId ?? ctx.selectedIssue?.optionId ?? '';
                    nextSelection = optionId
                        ? { optionId, patchId: value.result.newPatchId }
                        : null;
                } else {
                    // 清除旧 patchId 固定选择，让详情自动回落到最新补丁。
                    nextSelection = null;
                }
                ctx.setSelectedIssue(
                    nextSelection ? { id: ctx.selectedId, ...nextSelection } : null,
                );
            }
            ctx.onRebindDetail();
            await ctx.loadDetail(ctx.selectedId, nextSelection);
            await ctx.loadDiff(ctx.selectedId, ctx.diffMode, ctx.diffFrom, nextSelection);
        }
        await ctx.loadQueue();
        await ctx.refreshHealth();
    };

    const jobId = job?.id ?? '';
    const jobStatus = job?.status ?? '';

    useEffect(() => {
        if (!jobId || jobStatus !== 'running') return;
        let active = true;
        let inFlight = false;
        const timer = setInterval(() => {
            if (inFlight) return;
            inFlight = true;
            void (async () => {
                try {
                    // 服务端截断日志后绝对偏移仍递增，必须按绝对 offset 增量拉取并处理 reset；在途互斥防止慢请求重复追加同 since 日志。
                    const since = jobLogOffsetRef.current;
                    const value = await api.get<
                        Job & { logOffset?: number; logResetRequired?: boolean }
                    >(
                        `/jobs/${encodeURIComponent(jobId)}${since === null ? '' : `?since=${String(since)}`}`,
                    );
                    if (!active) return;
                    if (since === null || value.logResetRequired) {
                        jobLogRef.current = [...(value.log ?? [])];
                    } else {
                        jobLogRef.current = [...jobLogRef.current, ...(value.log ?? [])];
                    }
                    jobLogOffsetRef.current = value.logOffset ?? jobLogRef.current.length;
                    setJob({ ...value, log: [...jobLogRef.current] });
                    if (value.status !== 'running') {
                        await handleTerminalJob(value);
                    }
                } catch {
                    /* 保留轮询，容忍短暂读取失败。 */
                } finally {
                    inFlight = false;
                }
            })();
        }, 1200);
        return () => {
            active = false;
            clearInterval(timer);
        };
    }, [api, jobId, jobStatus]);

    const attachJob = (next: Job): void => {
        jobLogRef.current = [];
        jobLogOffsetRef.current = null;
        handledTerminalJobIdRef.current = null;
        setJob(next);
    };

    const startJob = async (path: string, body: unknown): Promise<void> => {
        setBusy(true);
        setError('');
        try {
            jobLogRef.current = [];
            jobLogOffsetRef.current = null;
            handledTerminalJobIdRef.current = null;
            const payload =
                typeof body === 'object' &&
                body !== null &&
                ['/approve', '/ai-fix', '/rebase'].includes(path)
                    ? { ...(body as Record<string, unknown>), ...(detail?.selection ?? {}) }
                    : body;
            const response = await api.post<{ jobId: string; job: Job }>(path, payload);
            setJob(response.job);
            if (response.job.status !== 'running') {
                await handleTerminalJob(response.job);
            }
        } catch (e) {
            setBusy(false);
            setError(e instanceof Error ? e.message : String(e));
            void pollContextRef.current.refreshHealth();
        }
    };

    const cancelJob = (): void => {
        if (!job) return;
        void api
            .post<{ job: Job }>(`/jobs/${encodeURIComponent(job.id)}/cancel`, {})
            .then(async (value) => {
                setJob(value.job);
                if (value.job.status !== 'running') {
                    await handleTerminalJob(value.job);
                }
            })
            .catch((e) => setError(e instanceof Error ? e.message : String(e)));
    };

    return { job, setJob, attachJob, startJob, cancelJob };
}
