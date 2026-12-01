/** 仓库审查启动、手动租约收尾/释放与 Mode B 会话占用释放 Hook。 */

import type { ApiClient } from './api.js';
import type { Health, Job, Queue, ReactLike } from './types.js';

/** 将「补充关注点」与「额外要求」合并为契约字段 note，避免发送后端忽略的非契约字段。 */
export function composeAuditNote(note: string, extra: string): string {
    const trimmedNote = note.trim();
    const extraLines = extra
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (extraLines.length === 0) return trimmedNote;
    const formattedExtra = `额外要求：\n${extraLines.map((line) => `- ${line}`).join('\n')}`;
    if (!trimmedNote) return formattedExtra;
    return `${trimmedNote}\n\n${formattedExtra}`;
}

export function useAuditFlow(
    React: ReactLike,
    params: {
        api: ApiClient;
        health: Health | null;
        queue: Queue | null;
        auditJobsByRepo: Map<string, string>;
        attachJob(job: Job): void;
        clearJob(): void;
        startJob(path: string, body: unknown): Promise<void>;
        setBusy(busy: boolean): void;
        setError(message: string): void;
        loadQueue(): Promise<void>;
        refreshHealth(): Promise<unknown>;
    },
) {
    const { useState, useEffect } = React;
    const {
        api,
        health,
        queue,
        auditJobsByRepo,
        attachJob,
        clearJob,
        startJob,
        setBusy,
        setError,
        loadQueue,
        refreshHealth,
    } = params;

    const [auditOpen, setAuditOpen] = useState(false);
    const [auditTarget, setAuditTarget] = useState('');
    const [auditNote, setAuditNote] = useState('');
    const [auditExtra, setAuditExtra] = useState('');
    const [auditPrompt, setAuditPrompt] = useState('');
    const [auditPromptLoading, setAuditPromptLoading] = useState(false);
    const [auditLaunching, setAuditLaunching] = useState(false);
    const [auditCopied, setAuditCopied] = useState(false);
    const [auditSessionId, setAuditSessionId] = useState('');
    const [auditLeaseId, setAuditLeaseId] = useState('');
    const [releaseArmed, setReleaseArmed] = useState(false);
    const [finalizeArmed, setFinalizeArmed] = useState(false);
    const [leaseBusy, setLeaseBusy] = useState(false);

    useEffect(() => {
        setReleaseArmed(false);
        setFinalizeArmed(false);
    }, [queue?.auditLease?.auditId, queue?.auditLease?.state]);

    const toggleAudit = (): void => {
        setAuditOpen((prev) => !prev);
        setAuditPrompt('');
        setAuditCopied(false);
        setError('');
    };

    const openAudit = (): void => {
        setAuditOpen(true);
        setAuditPrompt('');
        setAuditCopied(false);
        setError('');
    };

    const buildAuditPayload = (): { targetPath: string; note: string } => ({
        targetPath: auditTarget,
        note: composeAuditNote(auditNote, auditExtra),
    });

    const exportAuditPrompt = async (): Promise<void> => {
        setAuditPromptLoading(true);
        setError('');
        try {
            const payload = buildAuditPayload();
            const query = new URLSearchParams({
                targetPath: payload.targetPath,
                note: payload.note,
                mode: 'session',
            });
            const value = await api.get<{ prompt: string }>(`/audit/prompt?${query.toString()}`);
            setAuditPrompt(value.prompt);
            setAuditCopied(false);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setAuditPromptLoading(false);
        }
    };

    const copyAuditPrompt = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(auditPrompt);
            setAuditCopied(true);
        } catch {
            setAuditCopied(false);
            setError('复制失败，请手动选择提示词文本');
        }
    };

    const launchAuditSession = async (): Promise<void> => {
        setAuditLaunching(true);
        setError('');
        try {
            const value = await api.post<{ sessionId: string; auditId: string; job: Job }>(
                '/audit/session',
                buildAuditPayload(),
            );
            setAuditSessionId(value.sessionId);
            setAuditLeaseId(value.auditId);
            if (health?.repoRoot) auditJobsByRepo.set(health.repoRoot, value.job.id);
            attachJob(value.job);
            setBusy(value.job.status === 'running');
            setAuditOpen(false);
            setAuditPrompt('');
            setAuditCopied(false);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
            void refreshHealth();
        } finally {
            setAuditLaunching(false);
        }
    };

    const startManualAudit = async (): Promise<void> => {
        setAuditLaunching(true);
        setError('');
        try {
            const value = await api.post<{ auditId: string; prompt: string; job: Job }>(
                '/audit/manual',
                buildAuditPayload(),
            );
            setAuditLeaseId(value.auditId);
            setAuditPrompt(value.prompt);
            setAuditCopied(false);
            attachJob(value.job);
            setBusy(value.job.status === 'running');
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
            void refreshHealth();
        } finally {
            setAuditLaunching(false);
        }
    };

    /** 释放将解除共享写入占用，需再次确认外部执行已停止；不依赖通用 busy，避免运行中审查任务死锁释放入口。 */
    const releaseAuditLease = async (): Promise<void> => {
        const leaseId = queue?.auditLease?.auditId ?? auditLeaseId;
        if (!leaseId) return;
        if (!releaseArmed) {
            setReleaseArmed(true);
            return;
        }
        setLeaseBusy(true);
        setError('');
        try {
            await api.post('/audit/release', {
                auditId: leaseId,
                confirmStopped: true,
                ...(queue?.auditLease?.commitOutcomeUnknown ? { confirmCommitChecked: true } : {}),
            });
            setAuditLeaseId('');
            setReleaseArmed(false);
            clearJob();
            setBusy(false);
            await loadQueue();
            await refreshHealth();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setLeaseBusy(false);
        }
    };

    /** 活跃租约要求二次确认，降低审查仍在写候选时误触收尾的风险；不受审查运行中 busy 锁死。 */
    const finalizeAuditLease = (): void => {
        const info = queue?.auditLease;
        if (!info) return;
        if (info.state === 'active' && !finalizeArmed) {
            setFinalizeArmed(true);
            return;
        }
        setReleaseArmed(false);
        setFinalizeArmed(false);
        setLeaseBusy(true);
        void startJob('/audit/finalize', { auditId: info.auditId }).finally(() =>
            setLeaseBusy(false),
        );
    };

    const releaseFixSessionOccupancy = async (): Promise<void> => {
        setBusy(true);
        setError('');
        try {
            await api.post('/fix-session/release', { confirmStopped: true });
            await loadQueue();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };

    return {
        auditOpen,
        setAuditOpen,
        auditTarget,
        setAuditTarget,
        auditNote,
        setAuditNote,
        auditExtra,
        setAuditExtra,
        auditPrompt,
        auditPromptLoading,
        auditLaunching,
        auditCopied,
        auditSessionId,
        auditLeaseId,
        releaseArmed,
        finalizeArmed,
        leaseBusy,
        toggleAudit,
        openAudit,
        exportAuditPrompt,
        copyAuditPrompt,
        launchAuditSession,
        startManualAudit,
        releaseAuditLease,
        finalizeAuditLease,
        releaseFixSessionOccupancy,
    };
}
