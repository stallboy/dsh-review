/**
 * DSH 插件后端（connection / managed / host）与插件前端（client）共享的连接与执行配置契约。
 */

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

/** SVN 外部影子 Git 过滤与体积护栏配置（SPEC §5.2.1）。 */
export interface ShadowGitConfig {
    includePaths: string[];
    excludePaths: string[];
    maxFileBytes: number;
    maxTotalFiles: number;
    maxTotalBytes: number;
}

export const DEFAULT_SHADOW_GIT_CONFIG: Readonly<ShadowGitConfig> = {
    includePaths: [],
    excludePaths: [],
    maxFileBytes: 5 * 1024 * 1024,
    maxTotalFiles: 50_000,
    maxTotalBytes: 512 * 1024 * 1024,
};

export function defaultShadowGitConfig(): ShadowGitConfig {
    return {
        includePaths: [],
        excludePaths: [],
        maxFileBytes: DEFAULT_SHADOW_GIT_CONFIG.maxFileBytes,
        maxTotalFiles: DEFAULT_SHADOW_GIT_CONFIG.maxTotalFiles,
        maxTotalBytes: DEFAULT_SHADOW_GIT_CONFIG.maxTotalBytes,
    };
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

export interface ConnectionIssueBlocker {
    commandId: string;
    projectId?: string;
    project?: string;
    operation?: string;
    state?: string;
    detail?: string;
    events?: { count: number; first: number; last: number };
}

export interface ConnectionIssue {
    stage: 'address' | 'server' | 'credentials' | 'registration' | 'startup';
    code: string;
    detail?: string;
    blockers?: ConnectionIssueBlocker[];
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

export interface ConnectionCandidateItem {
    id: string;
    label: string;
    root: string;
    vcsType?: string;
    target?: string;
    error?: string;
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
    candidates: ConnectionCandidateItem[];
    projects: ConnectionProjectItem[];
    logs: string[];
    hasCredentials: boolean;
    localAvailable: boolean;
    localRuntimeDownload?: { version: string; url: string; size: number; sha256: string };
    runtimeProgress?: RuntimeProgress;
    localRuntimeUpdate?: { currentVersion: string; latestVersion: string };
    staticManaged?: boolean;
}
