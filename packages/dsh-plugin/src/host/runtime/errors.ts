/**
 * 宿主底层结构化错误类与错误码枚举：
 * 取代跨模块脆弱的中文子串匹配（如 `message.includes('进程树未确认停止')`）。
 */

export class ProcessTreeNotStoppedError extends Error {
    readonly code = 'PROCESS_TREE_NOT_STOPPED' as const;
    constructor(message: string) {
        super(message);
        this.name = 'ProcessTreeNotStoppedError';
    }
}

export type ShadowGitErrorCode =
    | 'INIT_FAILED'
    | 'PROCESS_TREE_NOT_STOPPED'
    | 'SIZE_LIMIT_EXCEEDED'
    | 'EXCLUDED_PATH'
    | 'MERGE_FAILED'
    | 'SYNC_FAILED';

export class ShadowGitError extends Error {
    constructor(
        readonly code: ShadowGitErrorCode,
        message: string,
    ) {
        super(message);
        this.name = 'ShadowGitError';
    }
}

export function isProcessTreeNotStoppedError(
    error: unknown,
): error is ProcessTreeNotStoppedError | ShadowGitError {
    if (error instanceof ProcessTreeNotStoppedError) return true;
    if (error instanceof ShadowGitError && error.code === 'PROCESS_TREE_NOT_STOPPED') return true;
    return false;
}

export type ApiErrorCode =
    | 'bad_request'
    | 'not_configured'
    | 'not_found'
    | 'forbidden'
    | 'conflict'
    | 'stale'
    | 'internal';

export class ApiError extends Error {
    constructor(
        public readonly status: number,
        public readonly code: ApiErrorCode,
        message: string,
        public readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'ApiError';
    }
}

export class AuditStopUnknown extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AuditStopUnknown';
    }
}
