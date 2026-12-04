import type { ConnectionIssue } from './types.js';

export interface ApiClient {
    get<T>(path: string, timeoutMs?: number): Promise<T>;
    post<T>(path: string, body?: unknown, timeoutMs?: number): Promise<T>;
    dispose(): void;
}

export class ApiResponseError extends Error {
    constructor(
        message: string,
        readonly issue?: ConnectionIssue,
    ) {
        super(message);
    }
}

const DEFAULT_GET_TIMEOUT_MS = 15_000;
const DEFAULT_POST_TIMEOUT_MS = 120_000;

function composeTimeoutSignal(controller: AbortController, timeoutMs: number): AbortSignal {
    if (
        typeof AbortSignal !== 'undefined' &&
        typeof AbortSignal.timeout === 'function' &&
        typeof AbortSignal.any === 'function'
    ) {
        return AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    }
    return controller.signal;
}

/** 释放时取消在途请求，并按请求类型施加超时上限防止挂死锁死面板。 */
export function createApi(apiRoot: string, controlToken?: () => string): ApiClient {
    const inflight = new Set<AbortController>();
    let disposed = false;

    const request = async <T>(
        path: string,
        method: string,
        body: unknown,
        timeoutMs: number,
    ): Promise<T> => {
        if (disposed) throw new Error('评审面板已卸载');
        const controller = new AbortController();
        inflight.add(controller);
        const signal = composeTimeoutSignal(controller, timeoutMs);
        try {
            const base = typeof document === 'undefined' ? '/' : document.baseURI;
            const url = new URL(`${apiRoot}${path}`, base);
            const response = await fetch(url.toString(), {
                method,
                cache: 'no-store',
                signal,
                headers: {
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                    ...(method !== 'GET' && controlToken
                        ? { 'x-dsh-review-control': controlToken() }
                        : {}),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            const text = await response.text();
            let payload: { error?: ConnectionIssue & { message?: string } } | null = null;
            try {
                payload = text
                    ? (JSON.parse(text) as { error?: ConnectionIssue & { message?: string } })
                    : null;
            } catch {
                payload = null;
            }
            if (!response.ok) {
                const error = payload?.error;
                throw new ApiResponseError(
                    error?.message ?? `HTTP ${String(response.status)}`,
                    error?.stage ? error : undefined,
                );
            }
            return payload as T;
        } catch (error) {
            if (controller.signal.aborted) throw new Error('评审面板已卸载');
            if (
                typeof error === 'object' &&
                error !== null &&
                (error as { name?: unknown }).name === 'TimeoutError'
            ) {
                throw new Error('请求超时，请检查连接状态或重试');
            }
            throw error;
        } finally {
            inflight.delete(controller);
        }
    };

    return {
        get: <T>(path: string, timeoutMs = DEFAULT_GET_TIMEOUT_MS): Promise<T> =>
            request<T>(path, 'GET', undefined, timeoutMs),
        post: <T>(path: string, body?: unknown, timeoutMs = DEFAULT_POST_TIMEOUT_MS): Promise<T> =>
            request<T>(path, 'POST', body, timeoutMs),
        dispose: (): void => {
            disposed = true;
            for (const controller of inflight) controller.abort();
            inflight.clear();
        },
    };
}

export function runtimeBytes(bytes: number, total: number): string {
    return total < 1024 * 1024
        ? `${(bytes / 1024).toFixed(1)} KiB`
        : `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}
