/** 插件连接面板状态机 Hook（以 useReducer 统一收口原 18 组分散 useState）。 */

import { ApiResponseError, createApi, type ApiClient } from './api.js';
import {
    readPersistedPanelState,
    type FrameProjectTarget,
    type PanelTab,
    type PersistedPanelState,
} from './central-workbench-frame.js';
import type { DeleteConfirmationState } from './connection-form.js';
import type {
    ConnectionCheck,
    ConnectionDraft,
    ConnectionFailure,
    ConnectionStatus,
    ReactLike,
    RuntimeProgress,
    SavedConnection,
} from './types.js';

export interface DownloadConfirmationState {
    source: NonNullable<ConnectionStatus['localRuntimeDownload']>;
    submit: () => void;
}

export interface ConnectionPanelState {
    tab: PanelTab;
    showNodeSettings: boolean;
    status: ConnectionStatus | null;
    draft: ConnectionDraft;
    failure: ConnectionFailure | null;
    forgetFailedCentralId: string | null;
    loadError: string;
    check: ConnectionCheck | null;
    copyNotice: string;
    busy: boolean;
    pendingAction: string;
    runningLocalStart: boolean;
    runtimeProgress: RuntimeProgress | null;
    downloadConfirmation: DownloadConfirmationState | null;
    forceConfirmation: string | null;
    deleteConfirmation: DeleteConfirmationState | null;
    downloadNotice: string;
    centralSession: { generation: number; identity: string } | null;
    editing: boolean;
    confirmed: boolean;
    frameProject: FrameProjectTarget | null;
}

type PanelAction =
    | { type: 'patch'; patch: Partial<ConnectionPanelState> }
    | { type: 'update_draft'; change: Partial<ConnectionDraft> }
    | { type: 'set_status'; value: ConnectionStatus; backgroundPoll: boolean }
    | { type: 'set_candidates'; candidates: ConnectionStatus['candidates'] }
    | { type: 'clear_draft_failure' };

function createInitialState(persisted: PersistedPanelState): ConnectionPanelState {
    return {
        tab: persisted.tab ?? 'connection',
        showNodeSettings: false,
        status: null,
        draft: {
            mode: 'local',
            centerUrl: '',
            nodeId: '',
            token: '',
            reviewIdentity: '',
        },
        failure: null,
        forgetFailedCentralId: null,
        loadError: '',
        check: null,
        copyNotice: '',
        busy: false,
        pendingAction: '',
        runningLocalStart: false,
        runtimeProgress: null,
        downloadConfirmation: null,
        forceConfirmation: null,
        deleteConfirmation: null,
        downloadNotice: '',
        centralSession: null,
        editing: false,
        confirmed: false,
        frameProject: null,
    };
}

function panelReducer(state: ConnectionPanelState, action: PanelAction): ConnectionPanelState {
    switch (action.type) {
        case 'patch':
            return { ...state, ...action.patch };
        case 'update_draft':
            return { ...state, draft: { ...state.draft, ...action.change } };
        case 'set_status': {
            const nextStatus =
                action.backgroundPoll &&
                state.status &&
                !action.value.candidates.length &&
                state.status.candidates.length
                    ? { ...action.value, candidates: state.status.candidates }
                    : action.value;
            return {
                ...state,
                status: nextStatus,
                confirmed: true,
                loadError: '',
            };
        }
        case 'set_candidates':
            return state.status
                ? { ...state, status: { ...state.status, candidates: action.candidates } }
                : state;
        case 'clear_draft_failure':
            return {
                ...state,
                check: null,
                failure: state.failure?.forDraft ? null : state.failure,
            };
    }
}

function deriveConnectionViewState(
    state: ConnectionPanelState,
    options: {
        hasConnection: boolean;
        localIdentity: string;
        progress: RuntimeProgress | null | undefined;
        controlsLocked: boolean;
    },
) {
    const { status, draft, failure, loadError, busy, pendingAction, editing, confirmed } = state;
    const { hasConnection, localIdentity, progress, controlsLocked } = options;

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
                    (!draft.expectedCentralId || status.centralId === draft.expectedCentralId) &&
                    (draft.label?.trim() ?? '') === (currentSaved?.label ?? ''))),
    );
    const savedDraft = (): ConnectionDraft => ({
        mode: status?.mode ?? 'local',
        centerUrl: status?.centerUrl ?? '',
        nodeId: status?.nodeId ?? '',
        token: '',
        reviewIdentity:
            localIdentity || (status?.mode === 'local' ? (status?.reviewIdentity ?? '') : ''),
        label: currentSaved?.label,
        expectedCentralId: currentSaved?.centralId,
    });
    const localDownload = status?.localRuntimeDownload;
    const localUnavailable = status?.localAvailable === false && !localDownload;
    const starting =
        status?.phase === 'starting' ||
        (busy && pendingAction === '/apply') ||
        Boolean(progress && !progress.error);
    const disabled = controlsLocked || !status || !confirmed || Boolean(status.staticManaged);
    const showForm = Boolean(status && !status.staticManaged && (!status.configured || editing));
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
    const fieldError: 'centerUrl' | 'nodeId' | 'token' | undefined =
        issue?.stage === 'address'
            ? 'centerUrl'
            : issue?.stage === 'credentials'
              ? issue.code === 'node_id_mismatch' || issue.code === 'invalid_node_id'
                  ? 'nodeId'
                  : 'token'
              : undefined;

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
    const diagnostics = (status?.logs ?? [])
        .map((line) =>
            draft.token.trim() ? line.replaceAll(draft.token.trim(), '[已隐藏]') : line,
        )
        .join('\n');

    return {
        credentials,
        currentSaved,
        unchanged,
        savedDraft,
        localDownload,
        localUnavailable,
        starting,
        disabled,
        showForm,
        localStartLabel,
        applyLabel,
        phaseTitle,
        visibleFailure,
        formFailure,
        fieldError,
        selectedSaved,
        savedCredentials,
        diagnostics,
    };
}

interface ConnectionControllerScope {
    api: ApiClient;
    reads: ApiClient;
    active: boolean;
    loading: boolean;
    writing: boolean;
    ready: boolean;
    revision: number;
    token: string;
}

async function executeConnectionWrite(params: {
    scope: ConnectionControllerScope | null;
    working: boolean;
    staticManaged: boolean;
    draftRevision: { current: number };
    patch: (next: Partial<ConnectionPanelState>) => void;
    dispatch: (action: PanelAction) => void;
    refresh: (afterWrite?: boolean, backgroundPoll?: boolean) => Promise<void>;
    path: string;
    body: unknown;
    forDraft: boolean;
}): Promise<boolean> {
    const {
        scope,
        working,
        staticManaged,
        draftRevision,
        patch,
        dispatch,
        refresh,
        path,
        body,
        forDraft,
    } = params;
    if (
        !scope?.active ||
        !scope.token ||
        !scope.ready ||
        scope.writing ||
        working ||
        staticManaged
    ) {
        return false;
    }
    const revision = draftRevision.current;
    scope.writing = true;
    scope.ready = false;
    scope.revision += 1;
    scope.reads.dispose();
    scope.reads = createApi('/dsh-code-review/connection', () => scope.token);
    scope.loading = false;
    patch({
        confirmed: false,
        busy: true,
        pendingAction: path,
        failure: null,
        ...(path === '/forget' ? { forgetFailedCentralId: null } : {}),
        ...(forDraft ? { check: null } : {}),
    });
    try {
        const result = await scope.api.post<ConnectionCheck>(path, body);
        if (!scope.active) return false;
        if (forDraft && revision === draftRevision.current) {
            if (path === '/test') patch({ check: result });
            if (path === '/apply') dispatch({ type: 'update_draft', change: { token: '' } });
        }
        await refresh(true);
        return scope.active && scope.ready;
    } catch (reason) {
        if (scope.active && (!forDraft || revision === draftRevision.current)) {
            const forgetCentralId =
                path === '/forget' &&
                body &&
                typeof body === 'object' &&
                typeof (body as { centralId?: unknown }).centralId === 'string' &&
                (body as { force?: unknown }).force !== true
                    ? (body as { centralId: string }).centralId
                    : null;
            patch({
                failure: {
                    message: reason instanceof Error ? reason.message : String(reason),
                    issue: reason instanceof ApiResponseError ? reason.issue : undefined,
                    forDraft,
                    stopFailed: path === '/stop' || path === '/force-stop',
                },
                ...(forgetCentralId ? { forgetFailedCentralId: forgetCentralId } : {}),
                ...(forDraft && path === '/apply' ? { editing: true } : {}),
            });
        }
        if (scope.active) await refresh(true);
        return false;
    } finally {
        scope.writing = false;
        if (scope.active) {
            patch({ busy: false, pendingAction: '' });
        }
    }
}

function buildConnectionHandlers(params: {
    state: ConnectionPanelState;
    derived: ReturnType<typeof deriveConnectionViewState>;
    scopeRef: { current: ConnectionControllerScope | null };
    edited: { current: boolean };
    controlsLocked: boolean;
    localIdentity: string;
    clearDraftFeedback: () => void;
    patch: (next: Partial<ConnectionPanelState>) => void;
    write: (path: string, body: unknown, forDraft?: boolean) => Promise<boolean>;
}) {
    const {
        state,
        derived,
        scopeRef,
        edited,
        controlsLocked,
        localIdentity,
        clearDraftFeedback,
        patch,
        write,
    } = params;
    const { status, draft } = state;
    const { credentials, unchanged, savedDraft, localDownload, starting, diagnostics } = derived;

    const editSavedConnection = (connection?: SavedConnection): void => {
        clearDraftFeedback();
        edited.current = true;
        patch({
            downloadNotice: '',
            editing: true,
            draft: {
                mode: 'external',
                centerUrl: connection?.centerUrl ?? '',
                nodeId: connection?.nodeId ?? '',
                token: '',
                reviewIdentity: localIdentity || '',
                label: connection?.label,
                expectedCentralId: connection?.centralId,
            },
        });
    };
    const editConnection = (): void => {
        clearDraftFeedback();
        edited.current = false;
        patch({ downloadNotice: '', draft: savedDraft(), editing: true });
    };
    const cancelEditing = (): void => {
        clearDraftFeedback();
        edited.current = false;
        patch({ downloadNotice: '', draft: savedDraft(), editing: false });
    };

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
        patch({ downloadNotice: '' });
        const submit = async (): Promise<void> => {
            if (scopeRef.current?.writing) return;
            patch({
                downloadConfirmation: null,
                runtimeProgress: null,
                runningLocalStart: body.mode === 'local',
            });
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
                    edited.current = false;
                    patch({ editing: false });
                }
            } finally {
                patch({ runningLocalStart: false });
            }
        };
        if (download) {
            patch({
                downloadConfirmation: {
                    source: download,
                    submit: () => {
                        void submit();
                    },
                },
            });
        } else {
            void submit();
        }
    };

    const apply = (): void => {
        if (
            (status?.phase === 'ready' && unchanged) ||
            (draft.mode === 'external' && state.check?.registrationCompatibility === 'incompatible')
        ) {
            return;
        }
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
        patch({ frameProject: { centralId: status.centralId, projectId }, tab: 'central' });
    };

    const copyDiagnostics = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(diagnostics);
            patch({ copyNotice: '诊断已复制' });
        } catch {
            patch({ copyNotice: '无法自动复制，请选择下方文本进行复制。' });
        }
    };

    return {
        editSavedConnection,
        editConnection,
        cancelEditing,
        startConnection,
        apply,
        openProject,
        copyDiagnostics,
    };
}

export function createConnectionControllerHook(React: ReactLike) {
    const { useReducer, useEffect, useRef, useCallback } = React;

    return function useConnectionController(controlTokenRef: { current: string }) {
        const persistedRef = useRef<PersistedPanelState | null>(null);
        const initialPersisted = persistedRef.current ?? readPersistedPanelState();
        if (persistedRef.current === null) persistedRef.current = initialPersisted;

        const [state, dispatch] = useReducer(panelReducer, createInitialState(initialPersisted));
        const initialized = useRef(false);
        const edited = useRef(false);
        const confirmationPanel = useRef<HTMLElement | null>(null);
        const draftRevision = useRef(0);
        const scopeRef = useRef<ConnectionControllerScope | null>(null);

        const patch = useCallback(
            (next: Partial<ConnectionPanelState>) => dispatch({ type: 'patch', patch: next }),
            [],
        );

        const {
            tab,
            status,
            busy,
            runningLocalStart,
            runtimeProgress,
            downloadConfirmation,
            forceConfirmation,
            deleteConfirmation,
            confirmed,
        } = state;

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
                    controlTokenRef.current = value.controlToken;
                    scope.ready = true;
                    dispatch({ type: 'set_status', value, backgroundPoll });
                    if (!initialized.current) {
                        initialized.current = true;
                        if (!edited.current) {
                            dispatch({
                                type: 'patch',
                                patch: {
                                    draft: {
                                        mode: value.mode,
                                        centerUrl: value.centerUrl,
                                        nodeId: value.nodeId,
                                        token: '',
                                        reviewIdentity:
                                            value.localReviewIdentity ||
                                            (value.mode === 'local' ? value.reviewIdentity : ''),
                                    },
                                },
                            });
                        }
                    }
                } catch (reason) {
                    if (scope.active && revision === scope.revision) {
                        patch({
                            loadError: reason instanceof Error ? reason.message : String(reason),
                        });
                    }
                } finally {
                    if (revision === scope.revision) scope.loading = false;
                }
            },
            [controlTokenRef, patch],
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
            patch({
                busy: false,
                pendingAction: '',
                check: null,
                failure: null,
                forgetFailedCentralId: null,
                copyNotice: '',
                confirmed: false,
            });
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
        }, [patch, refresh]);

        const refreshCandidates = useCallback(async (): Promise<void> => {
            const scope = scopeRef.current;
            if (!scope?.active) return;
            try {
                const payload = await scope.reads.get<{
                    candidates?: ConnectionStatus['candidates'];
                }>('/candidates');
                if (!scope.active || !Array.isArray(payload?.candidates)) return;
                dispatch({ type: 'set_candidates', candidates: payload.candidates });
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
                    if (active && value) patch({ runtimeProgress: value });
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
        }, [runningLocalStart, patch]);

        const externalGeneration =
            tab === 'connection' && status?.mode === 'external' && status.phase === 'ready'
                ? status.generation
                : undefined;
        useEffect(() => {
            patch({ centralSession: null });
            if (externalGeneration === undefined) return;
            const api = createApi('/dsh-code-review/central');
            let active = true;
            void api
                .get<{ user: { reviewIdentity: string } }>('/api/v1/auth/session')
                .then((value) => {
                    if (active && typeof value?.user?.reviewIdentity === 'string') {
                        patch({
                            centralSession: {
                                generation: externalGeneration,
                                identity: value.user.reviewIdentity,
                            },
                        });
                    }
                })
                .catch(() => undefined);
            return () => {
                active = false;
                api.dispose();
            };
        }, [externalGeneration, patch]);

        const clearDraftFeedback = (): void => {
            draftRevision.current += 1;
            dispatch({ type: 'clear_draft_failure' });
        };

        const edit = (change: Partial<ConnectionDraft>): void => {
            edited.current = true;
            clearDraftFeedback();
            patch({ downloadNotice: '' });
            dispatch({ type: 'update_draft', change });
        };

        const write = (path: string, body: unknown, forDraft = false): Promise<boolean> =>
            executeConnectionWrite({
                scope: scopeRef.current,
                working,
                staticManaged: Boolean(status?.staticManaged),
                draftRevision,
                patch,
                dispatch,
                refresh,
                path,
                body,
                forDraft,
            });

        const derived = deriveConnectionViewState(state, {
            hasConnection,
            localIdentity,
            progress,
            controlsLocked,
        });
        const handlers = buildConnectionHandlers({
            state,
            derived,
            scopeRef,
            edited,
            controlsLocked,
            localIdentity,
            clearDraftFeedback,
            patch,
            write,
        });

        return {
            state,
            patch,
            initialPersisted,
            confirmationPanel,
            progress,
            working,
            controlsLocked,
            hasConnection,
            localIdentity,
            ...derived,
            refresh,
            refreshCandidates,
            write,
            edit,
            ...handlers,
        };
    };
}
