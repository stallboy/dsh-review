import { evaluateHumanDecisions, parseUnifiedDiff, safeExternalHref } from '@dsh-review/protocol';
import { API_ROOT, createApi, short } from './api.js';
import type { DetailViewComponent } from './detail-view.js';
import type { DiffDraft } from './diff-view.js';
import { createJobPanel } from './job-panel.js';
import { createLeaseBanner } from './lease-banner.js';
import type { QueueFilterState, QueueViewComponent } from './queue-view.js';
import { createRecoveryBanner } from './recovery-banner.js';
import type { SettingsViewComponent } from './settings-view.js';
import { useAuditFlow } from './use-audit-flow.js';
import { useJobPolling } from './use-job-polling.js';
import {
    detailReducer,
    EMPTY_DETAIL_STATE,
    type Detail,
    type DiffResult,
    type Health,
    type IssueFindingView,
    type Job,
    type Queue,
    type ReactLike,
    type ReviewComment,
    type Settings,
    type SettingsResponse,
} from './types.js';

export function createApp(
    React: ReactLike,
    SettingsView: SettingsViewComponent,
    QueueView: QueueViewComponent,
    DetailView: DetailViewComponent,
): (props: { onRepoChange: () => void }) => unknown {
    const h = React.createElement;
    const { useState, useEffect, useMemo, useRef, useCallback, useReducer } = React;
    const useLayoutEffect = React.useLayoutEffect ?? useEffect;
    const JobPanel = createJobPanel(React);
    const LeaseBanner = createLeaseBanner(React);
    const RecoveryBanner = createRecoveryBanner(React);
    const auditJobsByRepo = new Map<string, string>();

    return function App({ onRepoChange }: { onRepoChange: () => void }) {
        const boundRepoRoot = useRef<string | null>(null);
        const api = useMemo(() => createApi(API_ROOT, undefined, () => boundRepoRoot.current), []);
        useEffect(() => () => api.dispose(), [api]);

        const [health, setHealth] = useState<Health | null>(null);
        const [settingsResponse, setSettingsResponse] = useState<SettingsResponse | null>(null);
        const [settings, setSettings] = useState<Settings | null>(null);
        const [screen, setScreen] = useState<'loading' | 'setup' | 'queue' | 'detail' | 'settings'>(
            'loading',
        );
        const [queue, setQueue] = useState<Queue | null>(null);
        const [findings, setFindings] = useState<IssueFindingView[]>([]);
        const [findingErrors, setFindingErrors] = useState<string[]>([]);
        const [diff, setDiff] = useState<DiffResult | null>(null);
        const [diffMode, setDiffMode] = useState<'full' | 'incremental'>('full');
        const [diffFrom, setDiffFrom] = useState(1);
        const [diffLoading, setDiffLoading] = useState(false);
        const [diffLayout, setDiffLayout] = useState<'auto' | 'split' | 'unified'>('auto');
        const [diffWidth, setDiffWidth] = useState<number | null>(null);
        const diffCardRef = useRef<unknown>(null);
        const [loading, setLoading] = useState(false);
        const [error, setError] = useState('');
        const [busy, setBusy] = useState(false);
        const [recoveryChecked, setRecoveryChecked] = useState(false);
        const [recoveryReason, setRecoveryReason] = useState('');
        const [recoveryClearing, setRecoveryClearing] = useState(false);
        const [recoveryError, setRecoveryError] = useState('');
        const [detailState, dispatchDetail] = useReducer(detailReducer, EMPTY_DETAIL_STATE);
        const { detail, stale } = detailState;
        const selectedId = detailState.id;
        const [panel, setPanel] = useState<'' | 'approve'>('');
        const [selectedIssue, setSelectedIssue] = useState<{
            id: string;
            optionId: string;
            patchId: number;
        } | null>(null);
        const detailFetch = useRef(0);
        const detailBindingRef = useRef(0);
        const queueFetch = useRef(0);
        const diffFetch = useRef(0);
        const [ack, setAck] = useState<Record<string, boolean>>({});
        const [waiveReason, setWaiveReason] = useState<Record<string, string>>({});
        const [general, setGeneral] = useState('');
        const [fixTarget, setFixTarget] = useState<'session' | 'export'>('session');
        const [fixLaunching, setFixLaunching] = useState(false);
        const [fixSession, setFixSession] = useState<{
            sessionId: string;
            title: string;
            revision: number;
        } | null>(null);
        const [fixPrompt, setFixPrompt] = useState<{ text: string; revision: number } | null>(null);
        const [fixPromptLoading, setFixPromptLoading] = useState(false);
        const [fixCopied, setFixCopied] = useState(false);
        const [commitDetail, setCommitDetail] = useState<'simple' | 'detailed'>('detailed');
        const [batchDrafts, setBatchDrafts] = useState<string[]>([]);
        const [draft, setDraft] = useState<DiffDraft | null>(null);
        const ownerInitializedRef = useRef(false);
        const [filter, setFilterState] = useState<QueueFilterState>({
            owner: '',
            statuses: '',
            text: '',
            tag: '',
            dir: '',
            createdAfter: '',
            createdBefore: '',
        });

        const setFilter = useCallback((next: QueueFilterState): void => {
            ownerInitializedRef.current = true;
            setFilterState(next);
        }, []);

        const diffFiles = useMemo(() => parseUnifiedDiff(diff?.unifiedDiff ?? ''), [diff]);

        // 宿主布局会改变面板宽度；测量不带滚动条的差异卡片可避免布局反复切换。
        useLayoutEffect(() => {
            const element = diffCardRef.current as { clientWidth?: number } | null;
            if (!element) {
                setDiffWidth(null);
                return;
            }
            const update = (): void => {
                setDiffWidth(element.clientWidth ?? 0);
            };
            update();
            if (typeof ResizeObserver === 'undefined') return;
            const observer = new ResizeObserver(update);
            observer.observe(element as unknown as Element);
            return () => {
                observer.disconnect();
            };
        }, [screen, selectedId, detail?.candidate.id, diffFiles, diffMode, diffFrom]);

        const refreshHealth = useCallback(async (): Promise<Health | null> => {
            try {
                const value = await api.get<Health>('/health');
                if (boundRepoRoot.current !== null && value.repoRoot !== boundRepoRoot.current) {
                    onRepoChange();
                    return null;
                }
                boundRepoRoot.current = value.repoRoot;
                setHealth(value);
                return value;
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                return null;
            }
        }, [api, onRepoChange]);

        const loadSettings = useCallback(async (): Promise<SettingsResponse> => {
            const value = await api.get<SettingsResponse>('/settings');
            setSettingsResponse(value);
            setSettings(value.settings);
            return value;
        }, [api]);

        const reloadSettings = useCallback(async (): Promise<void> => {
            setLoading(true);
            setError('');
            try {
                await loadSettings();
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
            } finally {
                setLoading(false);
            }
        }, [loadSettings]);

        const rebindDetail = useCallback((): void => {
            detailFetch.current += 1;
            detailBindingRef.current += 1;
            dispatchDetail({ type: 'rebind' });
        }, []);

        const loadQueue = useCallback(async (): Promise<void> => {
            const requestId = ++queueFetch.current;
            setLoading(true);
            try {
                const query = new URLSearchParams();
                // 初始化后显式携带 owner 参数（含空字符串表示“全部”），避免清空负责人后被服务端默认回填为 me。
                if (ownerInitializedRef.current || filter.owner !== '') {
                    query.set('owner', filter.owner);
                }
                for (const key of ['statuses', 'tag', 'dir', 'text'] as const) {
                    if (filter[key]) query.set(key, filter[key]);
                }
                if (filter.createdAfter && Number.isFinite(Date.parse(filter.createdAfter))) {
                    query.set('createdAfter', new Date(filter.createdAfter).toISOString());
                }
                if (filter.createdBefore && Number.isFinite(Date.parse(filter.createdBefore))) {
                    query.set('createdBefore', new Date(filter.createdBefore).toISOString());
                }
                const value = await api.get<Queue>(
                    `/queue${query.size > 0 ? `?${query.toString()}` : ''}`,
                );
                if (requestId !== queueFetch.current) return;
                setQueue(value);
                if (value.configured) {
                    const { findings: latest, errors } = await api.get<{
                        findings: IssueFindingView[];
                        errors: string[];
                    }>('/findings');
                    if (requestId !== queueFetch.current) return;
                    setFindings(latest);
                    setFindingErrors(errors);
                } else {
                    setFindings([]);
                    setFindingErrors([]);
                }
                setError('');
            } catch (e) {
                if (requestId !== queueFetch.current) return;
                setError(e instanceof Error ? e.message : String(e));
            } finally {
                if (requestId === queueFetch.current) setLoading(false);
            }
        }, [api, filter]);

        const loadDetail = useCallback(
            async (
                id: string,
                overrideSelection?: { optionId: string; patchId: number } | null,
            ): Promise<void> => {
                const requestId = ++detailFetch.current;
                const requestBinding = detailBindingRef.current;
                setLoading(true);
                try {
                    const activeSelection =
                        overrideSelection !== undefined
                            ? overrideSelection
                            : selectedIssue?.id === id
                              ? selectedIssue
                              : null;
                    const selected = activeSelection
                        ? `&optionId=${encodeURIComponent(activeSelection.optionId)}&patchId=${String(activeSelection.patchId)}`
                        : '';
                    const value = await api.get<Detail>(
                        `/candidate?id=${encodeURIComponent(id)}${selected}`,
                    );
                    if (requestId !== detailFetch.current) return;
                    dispatchDetail({
                        type: 'loaded',
                        detail: value,
                        bindingVersion: requestBinding,
                    });
                    setError('');
                } catch (e) {
                    if (requestId !== detailFetch.current) return;
                    setError(e instanceof Error ? e.message : String(e));
                } finally {
                    if (requestId === detailFetch.current) setLoading(false);
                }
            },
            [api, selectedIssue],
        );

        const loadDiff = useCallback(
            async (
                id: string,
                mode: 'full' | 'incremental',
                from: number,
                overrideSelection?: { optionId: string; patchId: number } | null,
            ): Promise<void> => {
                const requestId = ++diffFetch.current;
                setDiffLoading(true);
                try {
                    const activeSelection =
                        overrideSelection !== undefined
                            ? overrideSelection
                            : selectedIssue?.id === id
                              ? selectedIssue
                              : null;
                    const params = new URLSearchParams({
                        id,
                        from: mode === 'full' ? '0' : String(from),
                    });
                    if (activeSelection) {
                        params.set('optionId', activeSelection.optionId);
                        params.set('patchId', String(activeSelection.patchId));
                    }
                    const result = await api.get<DiffResult>(`/diff?${params.toString()}`);
                    if (requestId !== diffFetch.current) return;
                    setDiff(result);
                } catch (e) {
                    if (requestId !== diffFetch.current) return;
                    setDiff({
                        mode,
                        unifiedDiff: '',
                        fromRevision: null,
                        toRevision: 0,
                        fromBase: null,
                        toBase: '',
                        resolutionMode: null,
                        notes: [e instanceof Error ? e.message : String(e)],
                    });
                } finally {
                    if (requestId === diffFetch.current) setDiffLoading(false);
                }
            },
            [api, selectedIssue],
        );

        const reloadCurrent = (): void => {
            if (!selectedId) return;
            rebindDetail();
            void loadDetail(selectedId);
            void loadDiff(selectedId, diffMode, diffFrom);
        };

        const { job, setJob, attachJob, startJob, cancelJob } = useJobPolling(React, {
            api,
            detail,
            setBusy,
            setError,
            context: {
                selectedId,
                selectedIssue,
                diffMode,
                diffFrom,
                setSelectedIssue,
                onRebindDetail: rebindDetail,
                loadDetail,
                loadDiff,
                loadQueue,
                refreshHealth,
            },
        });

        const audit = useAuditFlow(React, {
            api,
            health,
            queue,
            auditJobsByRepo,
            attachJob,
            clearJob: () => setJob(null),
            startJob,
            setBusy,
            setError,
            loadQueue,
            refreshHealth,
        });

        useEffect(() => {
            void (async () => {
                const current = await refreshHealth();
                try {
                    await loadSettings();
                } catch (e) {
                    /* 未配置仓库将进入 setup 页，保留错误信息以便展示重试入口。 */
                    if (!current?.configured) {
                        setError(e instanceof Error ? e.message : String(e));
                    }
                }
                const auditJobId = current?.configured
                    ? auditJobsByRepo.get(current.repoRoot)
                    : undefined;
                if (auditJobId) {
                    try {
                        const restored = await api.get<Job>(
                            `/jobs/${encodeURIComponent(auditJobId)}`,
                        );
                        setJob(restored);
                        setBusy(restored.status === 'running');
                    } catch {
                        /* 回到队列后仍可使用租约入口。 */
                    }
                }
                setScreen(current?.configured ? 'queue' : 'setup');
            })();
        }, [api, refreshHealth, loadSettings]);

        useEffect(() => {
            if (screen !== 'queue') return;
            void loadQueue();
            const timer = setInterval(() => {
                void loadQueue();
            }, 7000);
            return () => clearInterval(timer);
        }, [screen, loadQueue]);

        useEffect(() => {
            if (!settings?.owner || ownerInitializedRef.current) return;
            ownerInitializedRef.current = true;
            setFilterState((prev) =>
                prev.owner === '' ? { ...prev, owner: settings.owner } : prev,
            );
        }, [settings?.owner]);

        useEffect(() => {
            if (screen !== 'detail' || !selectedId) return;
            void loadDetail(selectedId);
            const timer = setInterval(() => {
                void loadDetail(selectedId);
            }, 7000);
            return () => clearInterval(timer);
        }, [screen, selectedId, loadDetail]);

        useEffect(() => {
            if (screen !== 'detail' || !selectedId) return;
            void loadDiff(selectedId, diffMode, diffFrom);
        }, [screen, selectedId, diffMode, diffFrom, loadDiff]);

        // AC-LOCK-01：仅在切换候选、显式 rebind 或写成功后重置草稿；7s 后台过期轮询期间必须保留未提交输入。
        useEffect(() => {
            setAck({});
            setWaiveReason({});
            setBatchDrafts([]);
            setGeneral('');
            setDraft(null);
            setPanel('');
            // 修复会话和提示词绑定候选版本，换版后继续使用可能修到旧补丁。
            setFixSession(null);
            setFixPrompt(null);
            setFixCopied(false);
        }, [detailState.id, detailState.bindingVersion]);

        useEffect(() => {
            setRecoveryChecked(false);
            setRecoveryReason('');
            setRecoveryError('');
        }, [health?.recoveryBlocker?.updatedAt, health?.recoveryBlocker?.reason]);

        useEffect(() => {
            if (!panel) return;
            const onKey = (event: KeyboardEvent): void => {
                if (event.key === 'Escape') setPanel('');
            };
            window.addEventListener('keydown', onKey);
            return () => window.removeEventListener('keydown', onKey);
        }, [panel]);

        const guard = (): {
            expectedRevision: number;
            expectedOwner: string;
            expectedUpdatedAt: string;
        } => {
            if (!detail) throw new Error('问题未加载');
            return {
                expectedRevision: detail.candidate.meta.recordRevision,
                expectedOwner: detail.candidate.meta.owner,
                expectedUpdatedAt: detail.candidate.meta.updatedAt,
            };
        };

        const rebaseCandidate = async (): Promise<void> => {
            if (!detail) return;
            await startJob('/rebase', {
                id: detail.candidate.id,
                ...guard(),
                ...(detail.selection ?? {}),
            });
        };

        const afterWrite = async (): Promise<void> => {
            if (selectedId) await loadDetail(selectedId);
            await loadQueue();
        };

        const addComment = async (
            file: string,
            line: number,
            text: string,
            side: 'LEFT' | 'RIGHT' = 'RIGHT',
            anchor?: { snippet: string; before?: string; after?: string },
        ): Promise<boolean> => {
            if (!detail || !text.trim()) return false;
            const isInline = file !== '' && line !== 0;
            setBusy(true);
            setError('');
            try {
                await api.post('/comments', {
                    id: detail.candidate.id,
                    ...guard(),
                    ...(isInline ? (detail.selection ?? {}) : {}),
                    file,
                    line,
                    content: text,
                    autoFix: false,
                    ...(isInline ? { side } : {}),
                    ...(isInline && anchor ? { anchor } : {}),
                });
                rebindDetail();
                await afterWrite();
                return true;
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                void refreshHealth();
                return false;
            } finally {
                setBusy(false);
            }
        };

        const submitBatch = async (drafts: string[]): Promise<boolean> => {
            if (!detail || drafts.length === 0) return false;
            setBusy(true);
            setError('');
            try {
                await api.post('/comments/batch', {
                    id: detail.candidate.id,
                    ...guard(),
                    comments: drafts.map((content) => ({ content })),
                    autoFix: false,
                });
                rebindDetail();
                await afterWrite();
                return true;
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                void refreshHealth();
                return false;
            } finally {
                setBusy(false);
            }
        };

        const setCommentStatus = async (
            commentId: string,
            status: ReviewComment['status'],
        ): Promise<void> => {
            if (!detail) return;
            setBusy(true);
            try {
                await api.post('/comment-status', {
                    id: detail.candidate.id,
                    ...guard(),
                    commentId,
                    status,
                });
                rebindDetail();
                await afterWrite();
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                void refreshHealth();
            } finally {
                setBusy(false);
            }
        };

        const saveSettings = async (override?: Partial<Settings>): Promise<void> => {
            if (!settings) return;
            const nextSettings: Settings = override ? { ...settings, ...override } : settings;
            setBusy(true);
            setError('');
            try {
                const repoRoot = nextSettings.repoRoot.trim();
                await api.put('/settings', { ...nextSettings, repoRoot });
                if (repoRoot !== settingsResponse?.settings.repoRoot) {
                    onRepoChange();
                    return;
                }
                await loadSettings();
                const current = await refreshHealth();
                setScreen(current?.configured ? 'queue' : 'setup');
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
            } finally {
                setBusy(false);
            }
        };

        const takeover = async (): Promise<void> => {
            if (!detail) return;
            setBusy(true);
            try {
                await api.post('/takeover', {
                    id: detail.candidate.id,
                    ...guard(),
                    owner: detail.me,
                });
                rebindDetail();
                await afterWrite();
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                void refreshHealth();
            } finally {
                setBusy(false);
            }
        };

        const approve = (): void => {
            if (!detail || !detail.selection) return;
            setPanel('');
            const decisions = detail.candidate.meta.humanDecisions ?? [];
            const confirmedIds = decisions.filter((item) => ack[item.id]).map((item) => item.id);
            const { confirmedDecisions, waivedDecisions } = evaluateHumanDecisions(
                decisions,
                confirmedIds,
                waiveReason,
            );
            void startJob('/approve', {
                id: detail.candidate.id,
                ...guard(),
                ...detail.selection,
                confirmedDecisions,
                waivedDecisions,
                commitDetail,
            });
        };

        const initReviewers = async (): Promise<void> => {
            setBusy(true);
            setError('');
            try {
                await api.post('/reviewers/init', {
                    defaultOwner: settings?.owner || health?.owner || undefined,
                });
                await refreshHealth();
                await loadQueue();
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                void refreshHealth();
            } finally {
                setBusy(false);
            }
        };

        /** AC-RECOVERY-01：人工确认工作区与 .ai-review/ 干净后显式解除持久化 RECOVERY_REQUIRED 阻塞。 */
        const clearRecoveryBlocker = async (): Promise<void> => {
            if (!health?.recoveryBlocker || !recoveryChecked || recoveryClearing) return;
            setRecoveryClearing(true);
            setRecoveryError('');
            setError('');
            try {
                await api.clearRecovery({
                    confirmWorkspaceChecked: true,
                    ...(recoveryReason.trim() ? { reason: recoveryReason.trim() } : {}),
                });
                setRecoveryChecked(false);
                setRecoveryReason('');
                await refreshHealth();
                await loadQueue();
                if (screen === 'detail' && selectedId) reloadCurrent();
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                setRecoveryError(message);
                setError(message);
                await refreshHealth();
            } finally {
                setRecoveryClearing(false);
            }
        };

        const launchFixSession = async (overrideGuard?: {
            expectedRevision: number;
            expectedOwner: string;
            expectedUpdatedAt: string;
        }): Promise<void> => {
            if (!detail || !detail.selection) return;
            setFixLaunching(true);
            setError('');
            try {
                const value = await api.post<{
                    sessionId: string;
                    title: string;
                    revision: number;
                }>('/fix-session', {
                    id: detail.candidate.id,
                    ...(overrideGuard ?? guard()),
                    ...detail.selection,
                });
                setFixSession({
                    sessionId: value.sessionId,
                    title: value.title,
                    revision: value.revision,
                });
                setFixPrompt(null);
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
            } finally {
                setFixLaunching(false);
            }
        };

        const exportFixPrompt = async (overrideRevision?: number): Promise<void> => {
            if (!detail || !detail.selection) return;
            setFixPromptLoading(true);
            setError('');
            try {
                const query = new URLSearchParams({
                    id: detail.candidate.id,
                    mode: 'session',
                    optionId: detail.selection.optionId,
                    patchId: String(detail.selection.patchId),
                });
                const value = await api.get<{ prompt: string }>(`/fix-prompt?${query.toString()}`);
                setFixPrompt({
                    text: value.prompt,
                    revision: overrideRevision ?? detail.candidate.meta.recordRevision,
                });
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
            } finally {
                setFixPromptLoading(false);
            }
        };

        /** 先保存并刷新意见（如有新草稿），再用最新并发守卫启动修复会话或导出提示词；已有未解决评论时可直接发起修订。 */
        const submitFeedbackAndFix = async (drafts: string[]): Promise<boolean> => {
            if (!detail || !detail.selection) return false;
            const trimmedDrafts = drafts.map((item) => item.trim()).filter(Boolean);
            const selectedOptionId = detail.selection.optionId;
            const allComments =
                detail.comments.length > 0
                    ? detail.comments
                    : (detail.candidate.meta.comments ?? []);
            const hasExistingUnresolved = allComments.some(
                (item) =>
                    item.status !== 'resolved' &&
                    (!item.optionId || item.optionId === selectedOptionId),
            );
            if (trimmedDrafts.length === 0 && !hasExistingUnresolved) return false;
            let nextGuard:
                | { expectedRevision: number; expectedOwner: string; expectedUpdatedAt: string }
                | undefined;
            if (trimmedDrafts.length > 0) {
                setBusy(true);
                setError('');
                try {
                    const res =
                        trimmedDrafts.length > 1
                            ? await api.post<{
                                  candidate?: {
                                      meta: {
                                          recordRevision: number;
                                          owner: string;
                                          updatedAt: string;
                                      };
                                  };
                              }>('/comments/batch', {
                                  id: detail.candidate.id,
                                  ...guard(),
                                  comments: trimmedDrafts.map((content) => ({ content })),
                                  autoFix: false,
                              })
                            : await api.post<{
                                  candidate?: {
                                      meta: {
                                          recordRevision: number;
                                          owner: string;
                                          updatedAt: string;
                                      };
                                  };
                              }>('/comments', {
                                  id: detail.candidate.id,
                                  ...guard(),
                                  content: trimmedDrafts[0],
                                  autoFix: false,
                              });
                    if (res?.candidate?.meta) {
                        nextGuard = {
                            expectedRevision: res.candidate.meta.recordRevision,
                            expectedOwner: res.candidate.meta.owner,
                            expectedUpdatedAt: res.candidate.meta.updatedAt,
                        };
                    }
                    rebindDetail();
                    await afterWrite();
                } catch (e) {
                    setError(e instanceof Error ? e.message : String(e));
                    void refreshHealth();
                    setBusy(false);
                    return false;
                }
                setBusy(false);
            }
            setFixCopied(false);
            if (fixTarget === 'session') await launchFixSession(nextGuard);
            else await exportFixPrompt(nextGuard?.expectedRevision);
            return true;
        };

        const copyFixPrompt = async (): Promise<void> => {
            if (!fixPrompt) return;
            try {
                await navigator.clipboard.writeText(fixPrompt.text);
                setFixCopied(true);
            } catch {
                setFixCopied(false);
                setError('复制失败，请手动选择提示词文本');
            }
        };

        const resumeCandidate = async (): Promise<void> => {
            if (!detail) return;
            setBusy(true);
            setError('');
            try {
                await api.post('/resume', { id: detail.candidate.id, ...guard() });
                rebindDetail();
                setAck({});
                setWaiveReason({});
                await afterWrite();
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                void refreshHealth();
            } finally {
                setBusy(false);
            }
        };

        const runWrite = async (path: string, body: unknown): Promise<void> => {
            setBusy(true);
            setError('');
            try {
                await api.post(path, body);
                rebindDetail();
                await afterWrite();
            } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                void refreshHealth();
            } finally {
                setBusy(false);
            }
        };

        const openCandidate = (
            id: string,
            selection?: { optionId: string; patchId: number },
        ): void => {
            detailFetch.current += 1;
            diffFetch.current += 1;
            detailBindingRef.current += 1;
            setSelectedIssue(selection ? { id, ...selection } : null);
            setPanel('');
            setAck({});
            setWaiveReason({});
            dispatchDetail({ type: 'open', id });
            setDiff(null);
            setDiffMode('full');
            setDiffFrom(1);
            setScreen('detail');
        };

        const auditReady = Boolean(queue?.currentBase ?? health?.currentBase);

        const renderLeaseBanner = (): unknown =>
            h(LeaseBanner, {
                queue,
                busy,
                leaseBusy: audit.leaseBusy,
                finalizeArmed: audit.finalizeArmed,
                releaseArmed: audit.releaseArmed,
                onFinalizeLease: audit.finalizeAuditLease,
                onReleaseLease: () => {
                    void audit.releaseAuditLease();
                },
                onReleaseFixOccupancy: () => {
                    void audit.releaseFixSessionOccupancy();
                },
            });

        const renderJob = (): unknown =>
            h(JobPanel, {
                job,
                onCancel: cancelJob,
                onClose: (closedId: string) => {
                    if (health?.repoRoot && auditJobsByRepo.get(health.repoRoot) === closedId)
                        auditJobsByRepo.delete(health.repoRoot);
                    setJob(null);
                },
            });

        if (health?.managed) {
            const safeCenterUrl = safeExternalHref(health.managed.centerUrl);
            return h(
                'div',
                { className: 'dcr' },
                h('h1', null, '此节点已接入中央工作台'),
                h('p', null, '项目、审查结果和任务由中央服务统一管理。'),
                safeCenterUrl
                    ? h(
                          'a',
                          {
                              className: 'dcr-btn p',
                              href: safeCenterUrl,
                              target: '_blank',
                              rel: 'noopener noreferrer',
                          },
                          '打开中央工作台',
                      )
                    : h('p', { className: 'dcr-muted' }, '中央地址格式无效。'),
            );
        }

        let content: unknown;
        if (screen === 'loading') {
            content = h('div', { className: 'dcr-empty' }, '加载评审…');
        } else if (screen === 'setup' || screen === 'settings') {
            content = h(SettingsView, {
                screen,
                settings,
                setSettings,
                settingsResponse,
                health,
                busy,
                error,
                loading,
                onSave: saveSettings,
                onInitReviewers: initReviewers,
                onRetryLoad: reloadSettings,
                onBack: () => setScreen('queue'),
            });
        } else if (screen === 'queue') {
            content = h(QueueView, {
                health,
                queue,
                findings,
                findingErrors,
                filter,
                setFilter,
                defaultOwner: settings?.owner || health?.owner || '',
                loading,
                busy,
                leaseBusy: audit.leaseBusy,
                error,
                auditOpen: audit.auditOpen,
                auditReady,
                auditTarget: audit.auditTarget,
                setAuditTarget: audit.setAuditTarget,
                auditNote: audit.auditNote,
                setAuditNote: audit.setAuditNote,
                auditExtra: audit.auditExtra,
                setAuditExtra: audit.setAuditExtra,
                auditPrompt: audit.auditPrompt,
                auditPromptLoading: audit.auditPromptLoading,
                auditLaunching: audit.auditLaunching,
                auditCopied: audit.auditCopied,
                auditSessionId: audit.auditSessionId,
                auditLeaseId: audit.auditLeaseId,
                releaseArmed: audit.releaseArmed,
                renderJob,
                renderLeaseBanner,
                onRefresh: () => {
                    void refreshHealth();
                    void loadQueue();
                },
                onInitReviewers: () => {
                    void initReviewers();
                },
                onToggleAudit: audit.toggleAudit,
                onOpenAudit: audit.openAudit,
                onCloseAudit: () => audit.setAuditOpen(false),
                onLaunchAuditSession: () => {
                    void audit.launchAuditSession();
                },
                onExportAuditPrompt: () => {
                    void audit.exportAuditPrompt();
                },
                onCopyAuditPrompt: () => {
                    void audit.copyAuditPrompt();
                },
                onStartManualAudit: () => {
                    void audit.startManualAudit();
                },
                onFinalizeAudit: (auditId: string) => {
                    void startJob('/audit/finalize', { auditId });
                },
                onReleaseAuditLease: () => {
                    void audit.releaseAuditLease();
                },
                onOpenCandidate: openCandidate,
                onSaveFindingDecision: (body: Record<string, unknown>) => {
                    void runWrite('/finding/decision', body);
                },
            });
        } else {
            content = h(DetailView, {
                detail,
                stale,
                error,
                busy,
                settings,
                panel,
                setPanel,
                ack,
                setAck,
                waiveReason,
                setWaiveReason,
                commitDetail,
                setCommitDetail,
                general,
                setGeneral,
                batchDrafts,
                setBatchDrafts,
                fixTarget,
                setFixTarget,
                fixLaunching,
                fixSession,
                fixPrompt,
                fixPromptLoading,
                fixCopied,
                diff,
                diffFiles,
                diffMode,
                setDiffMode,
                diffFrom,
                setDiffFrom,
                diffLayout,
                setDiffLayout,
                diffWidth,
                diffLoading,
                diffCardRef,
                draft,
                setDraft,
                renderJob,
                onReloadCurrent: reloadCurrent,
                onTakeover: takeover,
                onResumeCandidate: resumeCandidate,
                onApprove: approve,
                onRebase: rebaseCandidate,
                onFinalizeCandidate: () => {
                    if (!detail) return;
                    void startJob('/candidate/finalize', {
                        id: detail.candidate.id,
                        ...guard(),
                        ...(detail.selection ?? {}),
                    });
                },
                onAddComment: addComment,
                onSubmitBatch: submitBatch,
                onSubmitFeedbackAndFix: submitFeedbackAndFix,
                onSetCommentStatus: setCommentStatus,
                onCopyFixPrompt: copyFixPrompt,
                onOpenCandidate: openCandidate,
                onSaveFindingDecision: (body: Record<string, unknown>) => {
                    void runWrite('/finding/decision', body);
                },
                onLoadPatchText: async (
                    candidateId: string,
                    patchName: string,
                ): Promise<string> => {
                    const res = await api.get<{ name?: string; text?: string }>(
                        `/patch?id=${encodeURIComponent(candidateId)}&name=${encodeURIComponent(patchName)}`,
                    );
                    return res.text ?? '';
                },
            });
        }

        const openCount =
            (health?.counts.pending ?? 0) +
            (health?.counts.changes_requested ?? 0) +
            (health?.counts.repair_failed ?? 0) +
            (health?.counts.human_takeover ?? 0) +
            (health?.counts.awaiting_verification ?? 0);

        return h(
            'div',
            { className: 'dcr' },
            h(
                'div',
                { className: 'dcr-top' },
                h(
                    'div',
                    { className: 'dcr-grow' },
                    h(
                        'div',
                        { className: 'dcr-row' },
                        h('h1', null, '评审'),
                        h('span', { className: 'dcr-chip' }, `${String(openCount)} 个问题待处理`),
                        health?.vcsType
                            ? h('span', { className: 'dcr-chip' }, health.vcsType.toUpperCase())
                            : null,
                        health?.currentBase
                            ? h(
                                  'span',
                                  { className: 'dcr-chip dcr-mono' },
                                  short(health.currentBase),
                              )
                            : null,
                        health?.recoveryBlocker
                            ? h('span', { className: 'dcr-chip repair_failed' }, '待恢复阻塞')
                            : null,
                    ),
                    h(
                        'div',
                        { className: 'dcr-sub' },
                        `${health?.repoRoot || '未配置本地评审仓库'} · 审核者 ${health?.owner || settings?.owner || '未设置'}`,
                    ),
                ),
                screen === 'detail'
                    ? h(
                          'button',
                          { className: 'dcr-btn g', onClick: () => setScreen('queue') },
                          '← 队列',
                      )
                    : null,
                h(
                    'button',
                    {
                        className: 'dcr-btn',
                        onClick: () => {
                            void refreshHealth();
                            if (screen === 'queue') void loadQueue();
                            if (screen === 'detail') reloadCurrent();
                            if (screen === 'settings' || screen === 'setup') void reloadSettings();
                        },
                    },
                    '刷新',
                ),
                h(
                    'button',
                    {
                        className: 'dcr-btn',
                        disabled: busy,
                        onClick: () => {
                            void (async () => {
                                await reloadSettings();
                                setScreen('settings');
                            })();
                        },
                    },
                    '设置',
                ),
            ),
            h(RecoveryBanner, {
                blocker: health?.recoveryBlocker,
                confirmed: recoveryChecked,
                onConfirmedChange: setRecoveryChecked,
                reason: recoveryReason,
                onReasonChange: setRecoveryReason,
                clearing: recoveryClearing,
                error: recoveryError,
                onClear: () => {
                    void clearRecoveryBlocker();
                },
            }),
            content,
        );
    };
}
