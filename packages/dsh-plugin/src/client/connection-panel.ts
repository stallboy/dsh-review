import { safeExternalHref } from '@dsh-review/protocol';
import { ApiResponseError, createApi, runtimeBytes, type ApiClient } from './api.js';
import { createConnectionFeedback, RUNTIME_STAGE_LABELS } from './connection-feedback.js';
import { createConnectionConfirmations, createConnectionForm } from './connection-form.js';
import { createConnectionProjectsTab } from './connection-projects-tab.js';
import { createNodeSettingsEditor } from './node-settings-card.js';
import type {
    ConnectionCheck,
    ConnectionDraft,
    ConnectionFailure,
    ConnectionStatus,
    NodeExecutionSettings,
    ReactLike,
    RuntimeProgress,
    SavedConnection,
} from './types.js';

const PANEL_STATE_KEY = 'dsh-code-review:panel-state:v1';

interface PersistedPanelState {
    tab?: 'connection' | 'projects' | 'central';
    centralId?: string;
    centralRoute?: string;
}

function normalizeCentralRoute(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (
        !trimmed.startsWith('/') ||
        trimmed.startsWith('//') ||
        trimmed.length > 512 ||
        /[\\\x00-\x1f\x7f]/.test(trimmed)
    ) {
        return undefined;
    }
    return trimmed;
}

function readPersistedPanelState(): PersistedPanelState {
    try {
        if (typeof window === 'undefined' || !window.sessionStorage) return {};
        const raw = window.sessionStorage.getItem(PANEL_STATE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return {};
        const tab =
            parsed.tab === 'connection' || parsed.tab === 'projects' || parsed.tab === 'central'
                ? parsed.tab
                : undefined;
        const centralId = typeof parsed.centralId === 'string' ? parsed.centralId : undefined;
        const centralRoute = normalizeCentralRoute(parsed.centralRoute);
        return {
            ...(tab ? { tab } : {}),
            ...(centralId ? { centralId } : {}),
            ...(centralRoute ? { centralRoute } : {}),
        };
    } catch {
        return {};
    }
}

function writePersistedPanelState(next: PersistedPanelState): void {
    try {
        if (typeof window === 'undefined' || !window.sessionStorage) return;
        window.sessionStorage.setItem(PANEL_STATE_KEY, JSON.stringify(next));
    } catch {
        // 忽略受限环境或无 sessionStorage 时的持久化失败。
    }
}

export function createReviewPanel(React: ReactLike): () => unknown {
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;
    const { renderCheckSteps, renderFeedback, renderDiagnostics } = createConnectionFeedback(React);
    const ConnectionProjectsTab = createConnectionProjectsTab(React);
    const renderConnectionConfirmations = createConnectionConfirmations(React);
    const ConnectionForm = createConnectionForm(React);
    const NodeSettingsEditor = createNodeSettingsEditor(React);
    let lastControlToken = '';

    const reportClientError = (payload: {
        source: string;
        message: string;
        stack?: string;
        route?: string;
    }): void => {
        if (!lastControlToken || typeof fetch !== 'function') return;
        try {
            const base = typeof document === 'undefined' ? '/' : document.baseURI;
            const url = new URL('/dsh-code-review/connection/client-error', base);
            void fetch(url.toString(), {
                method: 'POST',
                cache: 'no-store',
                headers: {
                    'content-type': 'application/json',
                    'x-dsh-review-control': lastControlToken,
                },
                body: JSON.stringify(payload),
            }).catch(() => {});
        } catch {
            // 忽略错误上报自身的异常。
        }
    };

    function ReviewPanelInner() {
        const persisted = useRef<PersistedPanelState | null>(null);
        if (persisted.current === null) persisted.current = readPersistedPanelState();
        const [tab, setTab] = useState<'connection' | 'projects' | 'central'>(
            persisted.current.tab ?? 'connection',
        );
        const [showNodeSettings, setShowNodeSettings] = useState(false);
        const [status, setStatus] = useState<ConnectionStatus | null>(null);
        const [draft, setDraft] = useState<ConnectionDraft>({
            mode: 'local',
            centerUrl: '',
            nodeId: '',
            token: '',
            reviewIdentity: '',
        });
        const [failure, setFailure] = useState<ConnectionFailure | null>(null);
        const [loadError, setLoadError] = useState('');
        const [check, setCheck] = useState<ConnectionCheck | null>(null);
        const [copyNotice, setCopyNotice] = useState('');
        const [busy, setBusy] = useState(false);
        const [pendingAction, setPendingAction] = useState('');
        const [runningLocalStart, setRunningLocalStart] = useState(false);
        const [runtimeProgress, setRuntimeProgress] = useState<RuntimeProgress | null>(null);
        const [downloadConfirmation, setDownloadConfirmation] = useState<{
            source: NonNullable<ConnectionStatus['localRuntimeDownload']>;
            submit: () => void;
        } | null>(null);
        const [forceConfirmation, setForceConfirmation] = useState<string | null>(null);
        const [deleteConfirmation, setDeleteConfirmation] = useState<{
            centralId: string;
            name: string;
            stopCurrent: boolean;
        } | null>(null);
        const [downloadNotice, setDownloadNotice] = useState('');
        const [centralSession, setCentralSession] = useState<{
            generation: number;
            identity: string;
        } | null>(null);
        const [editing, setEditing] = useState(false);
        const [confirmed, setControlReady] = useState(false);
        const [frameProject, setFrameProject] = useState<{
            centralId: string;
            projectId?: string;
            commandId?: string;
        } | null>(null);
        const initialized = useRef(false);
        const edited = useRef(false);
        const confirmationPanel = useRef<HTMLElement | null>(null);
        const draftRevision = useRef(0);
        const scopeRef = useRef<{
            api: ApiClient;
            reads: ApiClient;
            active: boolean;
            loading: boolean;
            writing: boolean;
            ready: boolean;
            revision: number;
            token: string;
        } | null>(null);

        const progress = runningLocalStart ? runtimeProgress : status?.runtimeProgress;
        const working =
            busy || status?.phase === 'starting' || Boolean(progress && !progress.error);
        const controlsLocked =
            working || Boolean(downloadConfirmation || deleteConfirmation || forceConfirmation);
        const hasConnection = Boolean(
            status?.configured &&
                (status.mode === 'local' || (status.centralId && status.centerUrl)),
        );
        const localIdentity =
            status?.localReviewIdentity ||
            (status?.mode === 'local' && status.configured && status.centralId
                ? status.reviewIdentity
                : '');
        const activeCentralIdRef = useRef(persisted.current.centralId ?? '');
        const savedCentralRouteRef = useRef<{ centralId?: string; route?: string }>({
            centralId: persisted.current.centralId,
            route: persisted.current.centralRoute,
        });
        const mountedCentralFrameRef = useRef<{
            generation: number;
            centralId: string;
            explicitPath: string | null;
            path: string;
        } | null>(null);
        const centralHome = '/dsh-code-review/central/';
        const restoredCentralPath =
            savedCentralRouteRef.current.route &&
            (!savedCentralRouteRef.current.centralId ||
                savedCentralRouteRef.current.centralId === status?.centralId)
                ? `${centralHome}${savedCentralRouteRef.current.route.slice(1)}`
                : centralHome;
        const explicitFramePath =
            frameProject && frameProject.centralId === status?.centralId
                ? frameProject.commandId
                    ? `${centralHome}tasks?${new URLSearchParams({ commandId: frameProject.commandId, ...(frameProject.projectId ? { projectId: frameProject.projectId } : {}) })}`
                    : `${centralHome}projects/${encodeURIComponent(frameProject.projectId!)}`
                : null;

        useEffect(() => {
            if (status?.centralId) {
                activeCentralIdRef.current = status.centralId;
                if (
                    savedCentralRouteRef.current.centralId &&
                    savedCentralRouteRef.current.centralId !== status.centralId
                ) {
                    savedCentralRouteRef.current = { centralId: status.centralId };
                }
            }
            writePersistedPanelState({
                tab,
                ...(activeCentralIdRef.current ? { centralId: activeCentralIdRef.current } : {}),
                ...(savedCentralRouteRef.current.route
                    ? { centralRoute: savedCentralRouteRef.current.route }
                    : {}),
            });
        }, [tab, status?.centralId]);

        useEffect(() => {
            if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
                return;
            }
            const onMessage = (event: MessageEvent): void => {
                if (
                    event.origin &&
                    window.location?.origin &&
                    event.origin !== window.location.origin
                ) {
                    return;
                }
                const data = event.data as Record<string, unknown> | null;
                if (!data || typeof data !== 'object') return;
                if (data.type === 'dsh-code-review:route') {
                    const route = normalizeCentralRoute(data.route);
                    if (!route) return;
                    savedCentralRouteRef.current = {
                        centralId: activeCentralIdRef.current || undefined,
                        route,
                    };
                    writePersistedPanelState({
                        tab: 'central',
                        ...(activeCentralIdRef.current
                            ? { centralId: activeCentralIdRef.current }
                            : {}),
                        centralRoute: route,
                    });
                } else if (data.type === 'dsh-code-review:client-error') {
                    reportClientError({
                        source: typeof data.source === 'string' ? data.source : 'central-web',
                        message:
                            typeof data.message === 'string' ? data.message : '中央工作台渲染异常',
                        ...(typeof data.stack === 'string' ? { stack: data.stack } : {}),
                        ...(typeof data.route === 'string' ? { route: data.route } : {}),
                    });
                }
            };
            window.addEventListener('message', onMessage);
            return () => window.removeEventListener('message', onMessage);
        }, []);

        useEffect(() => {
            if (
                (downloadConfirmation || deleteConfirmation || forceConfirmation) &&
                tab === 'connection'
            ) {
                confirmationPanel.current?.focus();
            }
        }, [downloadConfirmation, deleteConfirmation, forceConfirmation, tab]);

        const refresh = useCallback(
            async (afterWrite = false, backgroundPoll = false): Promise<void> => {
                const scope = scopeRef.current;
                if (!scope?.active || scope.loading || (scope.writing && !afterWrite)) return;
                const revision = scope.revision;
                scope.loading = true;
                try {
                    const value = await scope.reads.get<ConnectionStatus>(
                        backgroundPoll ? '?poll=1' : '',
                    );
                    if (!scope.active || revision !== scope.revision) return;
                    scope.token = value.controlToken;
                    lastControlToken = value.controlToken;
                    scope.ready = true;
                    setStatus((previous) =>
                        backgroundPoll &&
                        previous &&
                        !value.candidates.length &&
                        previous.candidates.length
                            ? { ...value, candidates: previous.candidates }
                            : value,
                    );
                    setControlReady(true);
                    setLoadError('');
                    if (!initialized.current) {
                        initialized.current = true;
                        if (!edited.current) {
                            setDraft({
                                mode: value.mode,
                                centerUrl: value.centerUrl,
                                nodeId: value.nodeId,
                                token: '',
                                reviewIdentity:
                                    value.localReviewIdentity ||
                                    (value.mode === 'local' ? value.reviewIdentity : ''),
                            });
                        }
                    }
                } catch (reason) {
                    if (scope.active && revision === scope.revision) {
                        setLoadError(reason instanceof Error ? reason.message : String(reason));
                    }
                } finally {
                    if (revision === scope.revision) scope.loading = false;
                }
            },
            [],
        );

        useEffect(() => {
            const scope = {
                api: null as unknown as ApiClient,
                reads: null as unknown as ApiClient,
                active: true,
                loading: false,
                writing: false,
                ready: false,
                revision: 0,
                token: '',
            };
            scope.api = createApi('/dsh-code-review/connection', () => scope.token);
            scope.reads = createApi('/dsh-code-review/connection', () => scope.token);
            scopeRef.current = scope;
            setBusy(false);
            setPendingAction('');
            setCheck(null);
            setFailure(null);
            setCopyNotice('');
            setControlReady(false);
            void refresh();
            const timer = setInterval(() => {
                void refresh(false, true);
            }, 3000);
            return () => {
                scope.active = false;
                clearInterval(timer);
                scope.api.dispose();
                scope.reads.dispose();
                if (scopeRef.current === scope) scopeRef.current = null;
            };
        }, [refresh]);

        const refreshCandidates = useCallback(async (): Promise<void> => {
            const scope = scopeRef.current;
            if (!scope?.active) return;
            try {
                const payload = await scope.reads.get<{
                    candidates?: ConnectionStatus['candidates'];
                }>('/candidates');
                if (!scope.active || !Array.isArray(payload?.candidates)) return;
                const nextCandidates = payload.candidates;
                setStatus((previous) =>
                    previous ? { ...previous, candidates: nextCandidates } : previous,
                );
            } catch {
                // 候选刷新失败不覆盖既有连接状态，避免项目页签白屏。
            }
        }, []);

        useEffect(() => {
            if (tab === 'projects' && confirmed) {
                void refreshCandidates();
            }
        }, [tab, confirmed, refreshCandidates]);

        useEffect(() => {
            if (!runningLocalStart) return;
            const api = createApi('/dsh-code-review/connection');
            let active = true;
            let reading = false;
            const timer = setInterval(async () => {
                if (reading) return;
                reading = true;
                try {
                    const value = await api.get<RuntimeProgress | null>('/progress');
                    if (active && value) setRuntimeProgress(value);
                } catch {
                    // 完整错误及连接状态由写请求和写后刷新处理。
                } finally {
                    reading = false;
                }
            }, 750);
            return () => {
                active = false;
                clearInterval(timer);
                api.dispose();
            };
        }, [runningLocalStart]);

        const externalGeneration =
            tab === 'connection' && status?.mode === 'external' && status.phase === 'ready'
                ? status.generation
                : undefined;
        useEffect(() => {
            setCentralSession(null);
            if (externalGeneration === undefined) return;
            const api = createApi('/dsh-code-review/central');
            let active = true;
            void api
                .get<{ user: { reviewIdentity: string } }>('/api/v1/auth/session')
                .then((value) => {
                    if (active && typeof value?.user?.reviewIdentity === 'string') {
                        setCentralSession({
                            generation: externalGeneration,
                            identity: value.user.reviewIdentity,
                        });
                    }
                })
                .catch(() => {});
            return () => {
                active = false;
                api.dispose();
            };
        }, [externalGeneration]);

        const clearDraftFeedback = (): void => {
            draftRevision.current += 1;
            setCheck(null);
            setFailure((previous) => (previous?.forDraft ? null : previous));
        };
        const edit = (change: Partial<ConnectionDraft>): void => {
            edited.current = true;
            clearDraftFeedback();
            setDownloadNotice('');
            setDraft((previous) => ({ ...previous, ...change }));
        };
        const write = async (path: string, body: unknown, forDraft = false): Promise<boolean> => {
            const scope = scopeRef.current;
            if (
                !scope?.active ||
                !scope.token ||
                !scope.ready ||
                scope.writing ||
                working ||
                status?.staticManaged
            )
                return false;
            const revision = draftRevision.current;
            scope.writing = true;
            scope.ready = false;
            scope.revision += 1;
            scope.reads.dispose();
            scope.reads = createApi('/dsh-code-review/connection', () => scope.token);
            scope.loading = false;
            setControlReady(false);
            setBusy(true);
            setPendingAction(path);
            setFailure(null);
            if (forDraft) setCheck(null);
            try {
                const result = await scope.api.post<ConnectionCheck>(path, body);
                if (!scope.active) return false;
                if (forDraft && revision === draftRevision.current) {
                    if (path === '/test') setCheck(result);
                    if (path === '/apply') setDraft((previous) => ({ ...previous, token: '' }));
                }
                await refresh(true);
                return scope.active && scope.ready;
            } catch (reason) {
                if (scope.active && (!forDraft || revision === draftRevision.current)) {
                    setFailure({
                        message: reason instanceof Error ? reason.message : String(reason),
                        issue: reason instanceof ApiResponseError ? reason.issue : undefined,
                        forDraft,
                        stopFailed: path === '/stop' || path === '/force-stop',
                    });
                    if (forDraft && path === '/apply') setEditing(true);
                }
                if (scope.active) await refresh(true);
                return false;
            } finally {
                scope.writing = false;
                if (scope.active) {
                    setBusy(false);
                    setPendingAction('');
                }
            }
        };

        const credentials = {
            centerUrl: draft.centerUrl.trim(),
            ...(draft.nodeId.trim() ? { nodeId: draft.nodeId.trim() } : {}),
            ...(draft.token ? { token: draft.token } : {}),
            ...(draft.expectedCentralId ? { expectedCentralId: draft.expectedCentralId } : {}),
        };
        const currentSaved = status?.savedConnections?.find(
            (connection) => connection.centralId === status.centralId,
        );
        const unchanged = Boolean(
            hasConnection &&
                status &&
                draft.mode === status.mode &&
                (draft.mode === 'local' ||
                    (draft.centerUrl.trim() === status.centerUrl &&
                        draft.nodeId.trim() === status.nodeId &&
                        !draft.token &&
                        (!draft.expectedCentralId ||
                            status.centralId === draft.expectedCentralId) &&
                        (draft.label?.trim() ?? '') === (currentSaved?.label ?? ''))),
        );
        const savedDraft = (): ConnectionDraft => ({
            mode: status!.mode,
            centerUrl: status!.centerUrl,
            nodeId: status!.nodeId,
            token: '',
            reviewIdentity:
                localIdentity || (status!.mode === 'local' ? status!.reviewIdentity : ''),
            label: currentSaved?.label,
            expectedCentralId: currentSaved?.centralId,
        });
        const editSavedConnection = (connection?: SavedConnection): void => {
            clearDraftFeedback();
            setDownloadNotice('');
            setDraft({
                mode: 'external',
                centerUrl: connection?.centerUrl ?? '',
                nodeId: connection?.nodeId ?? '',
                token: '',
                reviewIdentity: localIdentity || '',
                label: connection?.label,
                expectedCentralId: connection?.centralId,
            });
            edited.current = true;
            setEditing(true);
        };
        const editConnection = (): void => {
            clearDraftFeedback();
            setDownloadNotice('');
            setDraft(savedDraft());
            edited.current = false;
            setEditing(true);
        };
        const cancelEditing = (): void => {
            clearDraftFeedback();
            setDownloadNotice('');
            setDraft(savedDraft());
            edited.current = false;
            setEditing(false);
        };

        const localDownload = status?.localRuntimeDownload;
        const localUnavailable = status?.localAvailable === false && !localDownload;
        const startConnection = (
            body: {
                mode: ConnectionDraft['mode'];
                reviewIdentity: string;
                centerUrl?: string;
                nodeId?: string;
                expectedCentralId?: string;
                token?: string;
                label?: string;
            },
            forDraft = false,
        ): void => {
            if (scopeRef.current?.writing || controlsLocked) return;
            const download = body.mode === 'local' ? localDownload : undefined;
            setDownloadNotice('');
            const submit = async (): Promise<void> => {
                if (scopeRef.current?.writing) return;
                setDownloadConfirmation(null);
                setRuntimeProgress(null);
                setRunningLocalStart(body.mode === 'local');
                try {
                    const applied = await write(
                        '/apply',
                        {
                            ...body,
                            ...(download ? { confirmRuntimeDownload: download.sha256 } : {}),
                        },
                        forDraft,
                    );
                    if (applied && forDraft) {
                        setEditing(false);
                        edited.current = false;
                    }
                } finally {
                    setRunningLocalStart(false);
                }
            };
            if (download)
                setDownloadConfirmation({
                    source: download,
                    submit: () => {
                        void submit();
                    },
                });
            else void submit();
        };
        const apply = (): void => {
            if (
                (status?.phase === 'ready' && unchanged) ||
                (draft.mode === 'external' && check?.registrationCompatibility === 'incompatible')
            )
                return;
            startConnection(
                {
                    mode: draft.mode,
                    ...(draft.mode === 'external'
                        ? {
                              ...credentials,
                              ...(draft.label !== undefined ? { label: draft.label.trim() } : {}),
                          }
                        : {}),
                    reviewIdentity:
                        draft.mode === 'local' && localIdentity
                            ? localIdentity
                            : draft.reviewIdentity.trim(),
                },
                true,
            );
        };
        const openProject = (projectId: string, event: { preventDefault(): void }): void => {
            event.preventDefault();
            if (!status || starting) return;
            setFrameProject({ centralId: status.centralId, projectId });
            setTab('central');
        };

        const disabled = controlsLocked || !status || !confirmed || Boolean(status.staticManaged);
        const showForm = Boolean(
            status && !status.staticManaged && (!status.configured || editing),
        );
        const localStartLabel = localDownload ? '正在下载并启动…' : '正在启动…';
        const switchingConnection = Boolean(
            status?.configured &&
                (draft.mode !== status.mode ||
                    (draft.expectedCentralId && draft.expectedCentralId !== status.centralId)),
        );
        const applyLabel =
            busy && pendingAction === '/apply'
                ? draft.mode === 'local'
                    ? localStartLabel
                    : '正在连接…'
                : hasConnection && switchingConnection
                  ? '切换并连接'
                  : hasConnection
                    ? '应用更改'
                    : draft.mode === 'local'
                      ? '应用并启动'
                      : '保存并连接';
        const starting =
            status?.phase === 'starting' ||
            (busy && pendingAction === '/apply') ||
            Boolean(progress && !progress.error);
        const showProgress = Boolean(progress || runningLocalStart);
        const showBytes =
            !progress?.error && progress?.received !== undefined && progress.total !== undefined;
        const phaseTitle = !status
            ? '正在读取状态…'
            : status.staticManaged
              ? '静态托管节点'
              : starting
                ? '正在连接…'
                : status.phase === 'error'
                  ? '连接失败'
                  : status.phase === 'ready'
                    ? status.nodeOnline
                        ? '中央已连接'
                        : status.serverReachable === false
                          ? '连接状态待确认'
                          : '节点离线'
                    : hasConnection
                      ? '连接已停止'
                      : status.configured
                        ? '未选择中央连接'
                        : '尚未配置';
        const savedFailure: ConnectionFailure | null = loadError
            ? { message: loadError }
            : status?.error
              ? { message: status.error, issue: status.issue }
              : !busy && progress?.error
                ? { message: progress.error }
                : null;
        const visibleFailure = failure ?? savedFailure;
        const formFailure = visibleFailure?.forDraft ? visibleFailure : null;
        const issue = formFailure?.issue;
        const fieldError =
            issue?.stage === 'address'
                ? 'centerUrl'
                : issue?.stage === 'credentials'
                  ? issue.code === 'node_id_mismatch' || issue.code === 'invalid_node_id'
                      ? 'nodeId'
                      : 'token'
                  : undefined;
        const feedbackId = 'dcr-connection-feedback';
        const selectedSaved = status?.savedConnections?.find(
            (connection) => connection.centralId === draft.expectedCentralId,
        );
        const credentialSource =
            selectedSaved ??
            (status?.mode === 'external' && status.hasCredentials ? status : undefined);
        const savedCredentials = Boolean(
            credentialSource &&
                draft.centerUrl.trim().replace(/\/+$/, '') ===
                    credentialSource.centerUrl.replace(/\/+$/, '') &&
                (!draft.nodeId.trim() || draft.nodeId.trim() === credentialSource.nodeId),
        );

        const feedback = (problem: ConnectionFailure): unknown =>
            renderFeedback(problem, {
                feedbackId,
                status,
                controlsLocked,
                onOpenBlocker: (centralId, projectId, commandId) => {
                    setFrameProject({ centralId, projectId, commandId });
                    setTab('central');
                },
            });

        const diagnostics = (status?.logs ?? [])
            .map((line) =>
                draft.token.trim() ? line.replaceAll(draft.token.trim(), '[已隐藏]') : line,
            )
            .join('\n');
        const copyDiagnostics = async (): Promise<void> => {
            try {
                await navigator.clipboard.writeText(diagnostics);
                setCopyNotice('诊断已复制');
            } catch {
                setCopyNotice('无法自动复制，请选择下方文本进行复制。');
            }
        };
        const diagnosticDetails = renderDiagnostics(diagnostics, copyNotice, () => {
            void copyDiagnostics();
        });

        const projectRegistrationFailure =
            tab === 'projects' && visibleFailure?.issue?.stage === 'registration'
                ? visibleFailure
                : null;
        const safeStaticCenterUrl = status?.centerUrl ? safeExternalHref(status.centerUrl) : null;

        // 仅在首次挂载、切回「中央工作台」、显式跨页签跳转或连接 generation/centralId 变化时确定 iframe 入口，
        // 避免 iframe 内部路由 postMessage 叠加 3 秒轮询重渲染导致 key/src 变化触发整页闪烁重载。
        const showCentralFrame = Boolean(
            tab === 'central' && !status?.staticManaged && status?.phase === 'ready' && !starting,
        );
        let mountedFramePath = centralHome;
        if (!showCentralFrame || !status) {
            mountedCentralFrameRef.current = null;
        } else {
            const prev = mountedCentralFrameRef.current;
            const needRemount =
                !prev ||
                prev.generation !== status.generation ||
                prev.centralId !== status.centralId ||
                (explicitFramePath !== null && prev.explicitPath !== explicitFramePath);
            if (needRemount) {
                mountedCentralFrameRef.current = {
                    generation: status.generation,
                    centralId: status.centralId,
                    explicitPath: explicitFramePath,
                    path: explicitFramePath ?? restoredCentralPath,
                };
            }
            mountedFramePath = mountedCentralFrameRef.current!.path;
        }

        let content: unknown;
        if (tab === 'central') {
            content = status?.staticManaged
                ? safeStaticCenterUrl
                    ? h(
                          'div',
                          { className: 'dcr-body' },
                          h(
                              'section',
                              { className: 'dcr-card' },
                              h('h2', null, '既有中央工作台'),
                              h(
                                  'p',
                                  null,
                                  '当前节点处于静态托管模式（managed-node.json），请在对应中央工作台处理评审任务。',
                              ),
                              h(
                                  'a',
                                  {
                                      className: 'dcr-btn p',
                                      href: safeStaticCenterUrl,
                                      target: '_blank',
                                      rel: 'noopener noreferrer',
                                  },
                                  '打开已有中央工作台',
                              ),
                          ),
                      )
                    : h(
                          'div',
                          { className: 'dcr-empty' },
                          '静态托管节点配置中的中央地址无效，请检查 managed-node.json。',
                      )
                : showCentralFrame && status
                  ? h('iframe', {
                        className: 'dcr-central-frame',
                        title: '中央工作台',
                        src: mountedFramePath,
                        key: `${status.generation}:${mountedFramePath}`,
                    })
                  : h(
                        'div',
                        { className: 'dcr-empty' },
                        '中央尚未就绪，请在中央连接中应用配置或重试。',
                    );
        } else if (tab === 'projects') {
            content = h(ConnectionProjectsTab, {
                status,
                disabled,
                registrationFailure: projectRegistrationFailure,
                renderFeedback: feedback,
                diagnosticDetails,
                onAddCandidate: (candidateId: string) => {
                    void write('/projects', { candidateId, enabled: true });
                },
                onToggleProject: (workspaceId: string, enabled: boolean) => {
                    void write('/projects', { workspaceId, enabled });
                },
                onOpenProject: openProject,
                onSaveWorkspaceSettings: (
                    workspaceId: string,
                    settings: Partial<NodeExecutionSettings> | null,
                ) => {
                    void write('/settings', { scope: 'workspace', workspaceId, settings });
                },
            });
        } else {
            const hasProjects = status?.projects.some((project) => project.enabled);
            const canEnterWorkbench = status?.staticManaged || status?.phase === 'ready';
            const firstProject = status?.phase === 'ready' && status.nodeOnline && !hasProjects;
            content = h(
                'div',
                { className: 'dcr-body' },
                h(
                    'div',
                    { className: 'dcr-wrap dcr-connection' },
                    h(
                        'header',
                        { className: 'dcr-connection-head' },
                        h('h1', null, '中央连接'),
                        h(
                            'span',
                            {
                                'aria-live': 'polite',
                                className: `dcr-chip ${!starting && status?.nodeOnline ? 'approved' : !starting && status?.phase === 'error' ? 'rejected' : 'pending'}`,
                            },
                            phaseTitle,
                        ),
                    ),
                    ...renderConnectionConfirmations({
                        confirmationPanel,
                        downloadConfirmation,
                        forceConfirmation,
                        deleteConfirmation,
                        onCancelDownload: () => {
                            setDownloadConfirmation(null);
                            setDownloadNotice('已取消，未开始下载。');
                        },
                        onConfirmForceStop: (centralId: string) => {
                            setForceConfirmation(null);
                            void write('/force-stop', { confirm: true, centralId });
                        },
                        onCancelForceStop: () => setForceConfirmation(null),
                        onConfirmDelete: (centralId: string, stopCurrent: boolean) => {
                            setDeleteConfirmation(null);
                            void write('/forget', { centralId, stopCurrent });
                        },
                        onCancelDelete: () => setDeleteConfirmation(null),
                    }),
                    downloadNotice
                        ? h('p', { className: 'dcr-banner info', role: 'status' }, downloadNotice)
                        : null,
                    showProgress
                        ? h(
                              'section',
                              {
                                  className: 'dcr-card dcr-connection-card',
                                  'aria-label': '本机中央启动进度',
                              },
                              h(
                                  'h2',
                                  { role: 'status' },
                                  progress
                                      ? `${progress.error ? '' : '正在'}${RUNTIME_STAGE_LABELS[progress.stage]}${progress.error ? '失败' : '…'}`
                                      : '正在准备启动本机中央…',
                              ),
                              progress?.error
                                  ? null
                                  : h('progress', {
                                        'aria-label': '运行包下载与启动进度',
                                        ...(showBytes
                                            ? { value: progress!.received, max: progress!.total }
                                            : {}),
                                    }),
                              showBytes
                                  ? h(
                                        'p',
                                        null,
                                        `已下载 ${runtimeBytes(progress!.received!, progress!.total!)} / ${runtimeBytes(progress!.total!, progress!.total!)}`,
                                    )
                                  : null,
                          )
                        : null,
                    status && (hasConnection || status.staticManaged)
                        ? h(
                              'section',
                              { className: 'dcr-card dcr-connection-card' },
                              h(
                                  'h2',
                                  null,
                                  currentSaved?.label ||
                                      (status.mode === 'local' ? '本机托管' : '已有中央'),
                              ),
                              h(
                                  'dl',
                                  { className: 'dcr-connection-meta' },
                                  h('dt', null, '中央地址'),
                                  h(
                                      'dd',
                                      { className: 'dcr-mono' },
                                      status.centerUrl || '等待中央启动',
                                  ),
                                  h('dt', null, '节点 ID'),
                                  h('dd', { className: 'dcr-mono' }, status.nodeId || '未分配'),
                                  h('dt', null, '审核身份'),
                                  h(
                                      'dd',
                                      null,
                                      status.mode === 'local'
                                          ? localIdentity || status.reviewIdentity || '未设置'
                                          : centralSession?.generation === status.generation
                                            ? centralSession.identity
                                            : '由中央工作台的登录账号决定',
                                  ),
                              ),
                              visibleFailure && !formFailure ? feedback(visibleFailure) : null,
                              status.localRuntimeUpdate
                                  ? h(
                                        'p',
                                        { className: 'dcr-banner info', role: 'status' },
                                        `中央运行包有新版本 ${status.localRuntimeUpdate.latestVersion}，当前运行 ${status.localRuntimeUpdate.currentVersion}。`,
                                    )
                                  : null,
                              status.phase === 'ready' && !status.nodeOnline
                                  ? h(
                                        'p',
                                        { className: 'dcr-banner info', role: 'status' },
                                        status.serverReachable === false
                                            ? '无法确认中央服务可用。请检查服务和网络，再刷新连接状态。'
                                            : '中央服务可访问，节点暂时离线。节点恢复后可继续执行评审。',
                                    )
                                  : null,
                              firstProject && !showForm
                                  ? h(
                                        'p',
                                        { className: 'dcr-muted' },
                                        '选择要接入中央评审的工作副本。',
                                    )
                                  : null,
                              h(
                                  'div',
                                  { className: 'dcr-connection-actions' },
                                  firstProject && !showForm
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn p',
                                                onClick: () => setTab('projects'),
                                            },
                                            '接入项目',
                                        )
                                      : null,
                                  canEnterWorkbench && !showForm
                                      ? h(
                                            'button',
                                            {
                                                className: `dcr-btn${firstProject ? '' : ' p'}`,
                                                onClick: () => setTab('central'),
                                            },
                                            '进入中央工作台',
                                        )
                                      : null,
                                  status.phase === 'ready' && hasProjects && !showForm
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn',
                                                onClick: () => setTab('projects'),
                                            },
                                            '管理项目',
                                        )
                                      : null,
                                  !status.staticManaged &&
                                      (status.phase === 'error' || status.phase === 'stopped')
                                      ? h(
                                            'button',
                                            {
                                                className: `dcr-btn${showForm ? '' : ' p'}`,
                                                disabled:
                                                    disabled ||
                                                    (status.mode === 'local' && localUnavailable),
                                                onClick: () =>
                                                    startConnection({
                                                        mode: status.mode,
                                                        reviewIdentity: status.reviewIdentity,
                                                        ...(status.mode === 'external'
                                                            ? {
                                                                  centerUrl: status.centerUrl,
                                                                  nodeId: status.nodeId,
                                                                  expectedCentralId:
                                                                      status.centralId || undefined,
                                                              }
                                                            : {}),
                                                    }),
                                            },
                                            busy &&
                                                pendingAction === '/apply' &&
                                                status.mode === 'local' &&
                                                localDownload
                                                ? localStartLabel
                                                : status.phase === 'error'
                                                  ? '重试已保存连接'
                                                  : '启动已保存连接',
                                        )
                                      : null,
                                  !status.staticManaged &&
                                      (!showForm ||
                                          visibleFailure?.issue?.code === 'connection_busy') &&
                                      canEnterWorkbench &&
                                      (status.mode === 'external' ||
                                          visibleFailure?.issue?.code === 'connection_busy')
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn',
                                                onClick: () => {
                                                    setFrameProject(null);
                                                    setTab('central');
                                                },
                                            },
                                            visibleFailure?.issue?.code === 'connection_busy'
                                                ? '返回原中央处理任务'
                                                : '前往工作台切换账号',
                                        )
                                      : null,
                                  !status.staticManaged && !showForm
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn',
                                                disabled,
                                                onClick: editConnection,
                                            },
                                            '修改连接',
                                        )
                                      : null,
                                  status.configured && !status.staticManaged && !showForm
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn d',
                                                disabled: disabled || !status.enabled,
                                                onClick: () => {
                                                    void write('/stop', {});
                                                },
                                            },
                                            busy &&
                                                (pendingAction === '/stop' ||
                                                    pendingAction === '/force-stop')
                                                ? '正在停止…'
                                                : '停止连接',
                                        )
                                      : null,
                                  status.enabled &&
                                      !status.staticManaged &&
                                      !showForm &&
                                      visibleFailure?.stopFailed
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn d',
                                                disabled,
                                                onClick: () =>
                                                    setForceConfirmation(status.centralId),
                                            },
                                            '强制退出连接',
                                        )
                                      : null,
                                  !status.staticManaged && !showForm && status.mode === 'external'
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn d',
                                                disabled,
                                                onClick: () =>
                                                    setDeleteConfirmation({
                                                        centralId: status.centralId,
                                                        name:
                                                            currentSaved?.label || status.centerUrl,
                                                        stopCurrent: status.enabled,
                                                    }),
                                            },
                                            '删除当前配置',
                                        )
                                      : null,
                              ),
                          )
                        : visibleFailure && !showForm
                          ? feedback(visibleFailure)
                          : null,
                    status?.configured && !status.staticManaged && !showForm
                        ? h(
                              'section',
                              { className: 'dcr-card dcr-connection-card' },
                              h('h2', null, '管理连接'),
                              ...(status.savedConnections ?? [])
                                  .filter((connection) => connection.centralId !== status.centralId)
                                  .map((connection) =>
                                      h(
                                          'div',
                                          {
                                              className: 'dcr-saved-connection',
                                              key: connection.centralId,
                                          },
                                          h(
                                              'div',
                                              null,
                                              h('strong', null, connection.label || '已有中央'),
                                              h(
                                                  'small',
                                                  { className: 'dcr-muted' },
                                                  connection.centerUrl,
                                              ),
                                          ),
                                          h(
                                              'div',
                                              { className: 'dcr-connection-actions' },
                                              h(
                                                  'button',
                                                  {
                                                      className: 'dcr-btn p',
                                                      'aria-label': `切换到 ${connection.label || connection.centerUrl}`,
                                                      disabled,
                                                      onClick: () => {
                                                          void write('/apply', {
                                                              savedCentralId: connection.centralId,
                                                          });
                                                      },
                                                  },
                                                  '切换',
                                              ),
                                              h(
                                                  'button',
                                                  {
                                                      className: 'dcr-btn',
                                                      'aria-label': `编辑连接 ${connection.label || connection.centerUrl}`,
                                                      disabled,
                                                      onClick: () =>
                                                          editSavedConnection(connection),
                                                  },
                                                  '编辑',
                                              ),
                                              h(
                                                  'button',
                                                  {
                                                      className: 'dcr-btn d',
                                                      'aria-label': `删除连接 ${connection.label || connection.centerUrl}`,
                                                      disabled,
                                                      onClick: () =>
                                                          setDeleteConfirmation({
                                                              centralId: connection.centralId,
                                                              name:
                                                                  connection.label ||
                                                                  connection.centerUrl,
                                                              stopCurrent: false,
                                                          }),
                                                  },
                                                  '删除',
                                              ),
                                          ),
                                      ),
                                  ),
                              status.mode !== 'local' && localIdentity
                                  ? h(
                                        'div',
                                        { className: 'dcr-saved-connection' },
                                        h(
                                            'div',
                                            null,
                                            h('strong', null, '本机托管'),
                                            h('small', { className: 'dcr-muted' }, localIdentity),
                                        ),
                                        h(
                                            'button',
                                            {
                                                className: 'dcr-btn p',
                                                'aria-label': '切换到本机托管',
                                                disabled: disabled || localUnavailable,
                                                onClick: () =>
                                                    startConnection({
                                                        mode: 'local',
                                                        reviewIdentity: localIdentity,
                                                    }),
                                            },
                                            '切换',
                                        ),
                                    )
                                  : null,
                              h(
                                  'div',
                                  { className: 'dcr-connection-actions' },
                                  h(
                                      'button',
                                      {
                                          className: 'dcr-btn',
                                          disabled,
                                          onClick: () => editSavedConnection(),
                                      },
                                      '添加连接',
                                  ),
                              ),
                          )
                        : null,
                    showForm
                        ? h(ConnectionForm, {
                              status,
                              draft,
                              hasConnection,
                              working,
                              controlsLocked,
                              disabled,
                              unchanged,
                              editing,
                              pendingAction,
                              applyLabel,
                              localIdentity,
                              localDownload,
                              localUnavailable,
                              savedCredentials,
                              hasSelectedSaved: Boolean(selectedSaved),
                              feedbackId,
                              fieldError,
                              visibleFailure,
                              formFailure,
                              check,
                              renderFeedback: feedback,
                              renderCheckSteps,
                              onEdit: edit,
                              onApply: apply,
                              onTest: () => {
                                  void write('/test', credentials, true);
                              },
                              onCancelEditing: cancelEditing,
                          })
                        : null,
                    status?.configured &&
                        !status.staticManaged &&
                        !showForm &&
                        status.executionSettings
                        ? h(
                              'section',
                              { className: 'dcr-card dcr-connection-card' },
                              h(
                                  'div',
                                  { className: 'dcr-row' },
                                  h('h2', { className: 'dcr-grow' }, '节点执行配置'),
                                  h(
                                      'button',
                                      {
                                          type: 'button',
                                          className: 'dcr-btn',
                                          disabled,
                                          onClick: () => setShowNodeSettings((prev) => !prev),
                                      },
                                      showNodeSettings ? '收起配置' : '展开配置',
                                  ),
                              ),
                              h(
                                  'p',
                                  { className: 'dcr-muted' },
                                  `Runner: ${status.executionSettings.runner} · 外部执行器: ${status.executionSettings.stageExecutors.join(', ') || '仅本 Harness 子代理'} · 门禁超时: ${String(Math.round(status.executionSettings.gateTimeoutMs / 1000))}s`,
                              ),
                              showNodeSettings
                                  ? h(NodeSettingsEditor, {
                                        idPrefix: 'dcr-node-default',
                                        title: '节点默认执行参数',
                                        description:
                                            '保存在本机节点配置（connection.json），应用于所有未单独覆盖的工作副本；修改后自动向中央更新执行配置哈希。',
                                        value: status.executionSettings,
                                        disabled,
                                        onSave: (next: NodeExecutionSettings) => {
                                            void write('/settings', {
                                                scope: 'node',
                                                settings: next,
                                            });
                                        },
                                    })
                                  : null,
                          )
                        : null,
                    diagnosticDetails,
                ),
            );
        }

        return h(
            'div',
            { className: 'dcr dcr-workbench' },
            h(
                'nav',
                { className: 'dcr-central-nav', 'aria-label': '评审入口' },
                ...(
                    [
                        ['connection', '中央连接'],
                        ['projects', '项目接入'],
                        ['central', '中央工作台'],
                    ] as [typeof tab, string][]
                ).map(([key, label]) =>
                    h(
                        'button',
                        {
                            className: 'dcr-btn',
                            key,
                            'aria-selected': tab === key,
                            onClick: () => {
                                if (key === 'central') setFrameProject(null);
                                setTab(key);
                            },
                        },
                        label,
                    ),
                ),
                h('span', { className: 'dcr-grow' }),
                h(
                    'button',
                    {
                        className: 'dcr-btn g',
                        disabled: busy,
                        onClick: () => {
                            void refresh();
                            if (tab === 'projects') void refreshCandidates();
                        },
                    },
                    '刷新连接',
                ),
            ),
            tab !== 'connection' && visibleFailure && !projectRegistrationFailure
                ? h('div', { className: 'dcr-banner err', role: 'alert' }, visibleFailure.message)
                : null,
            status?.staticManaged
                ? h(
                      'div',
                      { className: 'dcr-banner info', role: 'status' },
                      '当前节点处于静态托管模式（managed-node.json）。如需改为桌面交互连接，请先在原中央处理未决任务，停用静态托管配置并重启插件。',
                  )
                : null,
            content,
        );
    }

    if (typeof React.Component !== 'function') {
        return ReviewPanelInner;
    }

    interface BoundaryState {
        error: string | null;
    }
    class PanelErrorBoundary extends React.Component<Record<string, unknown>, BoundaryState> {
        override state: BoundaryState = { error: null };

        static getDerivedStateFromError(error: unknown): BoundaryState {
            return { error: error instanceof Error ? error.message : String(error) };
        }

        componentDidCatch(error: unknown, info?: { componentStack?: string }): void {
            const msg = error instanceof Error ? error.message : String(error);
            const stack = [error instanceof Error ? error.stack : '', info?.componentStack ?? '']
                .filter(Boolean)
                .join('\n');
            console.error('[dsh-code-review] 评审面板渲染异常:', error, info);
            reportClientError({
                source: 'plugin-panel',
                message: msg,
                ...(stack ? { stack } : {}),
            });
        }

        override render(): unknown {
            if (this.state.error) {
                return h(
                    'div',
                    { className: 'dcr dcr-workbench' },
                    h(
                        'div',
                        { className: 'dcr-body' },
                        h(
                            'section',
                            { className: 'dcr-card dcr-connection-card', role: 'alert' },
                            h('h2', null, '评审面板渲染出现异常'),
                            h(
                                'p',
                                { className: 'dcr-banner err' },
                                `错误信息：${this.state.error}（已尝试写入 plugin-debug.log）`,
                            ),
                            h(
                                'div',
                                { className: 'dcr-connection-actions' },
                                h(
                                    'button',
                                    {
                                        type: 'button',
                                        className: 'dcr-btn p',
                                        onClick: () => this.setState({ error: null }),
                                    },
                                    '重新加载评审面板',
                                ),
                            ),
                        ),
                    ),
                );
            }
            return h(ReviewPanelInner, null);
        }
    }

    return function ReviewPanel() {
        return h(PanelErrorBoundary, null);
    };
}
