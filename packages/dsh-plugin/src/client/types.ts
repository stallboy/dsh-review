export interface ReactLike {
    createElement(
        type: unknown,
        props?: Record<string, unknown> | null,
        ...children: unknown[]
    ): unknown;
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void];
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
    useLayoutEffect?: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
    useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
    useRef<T>(initial: T): { current: T };
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T;
    useReducer<S, A>(reducer: (state: S, action: A) => S, initial: S): [S, (action: A) => void];
    Component?: new <P = Record<string, unknown>, S = Record<string, unknown>>(
        props: P,
    ) => {
        props: P;
        state: S;
        setState(next: Partial<S>): void;
        render(): unknown;
    };
}

export interface Slots {
    inject(name: string, callback: () => void | (() => void)): void;
    register(
        options: Record<string, unknown>,
        component: (props: Record<string, unknown>) => unknown,
    ): void | (() => void);
}

export interface LocaleService {
    register(namespace: string, dicts: Record<string, Record<string, string>>): () => void;
    bind(namespace: string): (key: string) => string;
}

export interface ClientCtx {
    slots: Slots;
    locale: LocaleService;
    effect(callback: () => void | (() => void), label?: string): void;
    get(name: string): unknown;
}

export interface Loader {
    load(spec: { id: string; factory: (require: (id: string) => unknown) => unknown }): void;
}

export type StageFallbackPolicy = 'on_failure' | 'direct' | 'never';

/** 节点本地执行配置（SPEC §6.4 / AC-SETTINGS-01）。 */
export interface NodeExecutionSettings {
    shadowGitRoot: string;
    runner: 'dsh' | 'manual' | 'external';
    dshCommand: string;
    externalCommand: string;
    stageExecutors: string[];
    stageFallbackPolicy?: StageFallbackPolicy;
    autoFixOnFailure: boolean;
    gateTimeoutMs: number;
    syncBeforeApprove: boolean;
}

export interface ConnectionDraft {
    mode: 'local' | 'external';
    centerUrl: string;
    nodeId: string;
    token: string;
    reviewIdentity: string;
    label?: string;
    expectedCentralId?: string;
}

export interface SavedConnection {
    centralId: string;
    centerUrl: string;
    nodeId: string;
    label?: string;
}

export interface RuntimeProgress {
    stage:
        | 'preparing'
        | 'requesting'
        | 'downloading'
        | 'verifying'
        | 'unpacking'
        | 'switching'
        | 'starting';
    received?: number;
    total?: number;
    error?: string;
}

export type RegistrationCompatibility = 'supported' | 'unknown' | 'incompatible';

export interface ConnectionIssue {
    stage: 'address' | 'server' | 'credentials' | 'registration' | 'startup';
    code: string;
    detail?: string;
    blockers?: Array<{
        commandId: string;
        projectId?: string;
        project?: string;
        operation?: string;
        state?: string;
        detail?: string;
        events?: { count: number; first: number; last: number };
    }>;
    registrationCompatibility?: RegistrationCompatibility;
}

export interface ConnectionCheck {
    authenticated: boolean;
    registrationCompatibility: RegistrationCompatibility;
}

export interface ConnectionFailure {
    message: string;
    issue?: ConnectionIssue;
    forDraft?: boolean;
    stopFailed?: boolean;
}

export interface ConnectionProjectItem {
    workspaceId: string;
    root: string;
    label: string;
    enabled: boolean;
    projectId?: string;
    vcsType: string;
    target: string;
    workspaceIssue?: string;
    settings?: Partial<NodeExecutionSettings>;
    effectiveSettings?: NodeExecutionSettings;
}

export interface ConnectionStatus {
    controlToken: string;
    configured: boolean;
    enabled: boolean;
    mode: 'local' | 'external';
    centerUrl: string;
    centralId: string;
    nodeId: string;
    reviewIdentity: string;
    localReviewIdentity?: string;
    executionSettings?: NodeExecutionSettings;
    savedConnections?: SavedConnection[];
    phase: 'stopped' | 'starting' | 'ready' | 'error';
    serverReachable?: boolean;
    nodeOnline: boolean;
    error?: string;
    issue?: ConnectionIssue;
    generation: number;
    candidates: {
        id: string;
        label: string;
        root: string;
        vcsType?: string;
        target?: string;
        error?: string;
    }[];
    projects: ConnectionProjectItem[];
    logs: string[];
    hasCredentials: boolean;
    localAvailable: boolean;
    localRuntimeDownload?: { version: string; url: string; size: number; sha256: string };
    runtimeProgress?: RuntimeProgress;
    localRuntimeUpdate?: { currentVersion: string; latestVersion: string };
    staticManaged?: boolean;
}
