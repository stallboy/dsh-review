export type {
    ConnectionCandidateItem,
    ConnectionCheck,
    ConnectionDraft,
    ConnectionFailure,
    ConnectionIssue,
    ConnectionProjectItem,
    ConnectionStatus,
    NodeExecutionSettings,
    RegistrationCompatibility,
    RuntimeProgress,
    SavedConnection,
    StageFallbackPolicy,
} from '@dsh-review/protocol';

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
