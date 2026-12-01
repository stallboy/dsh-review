import type { ConnectionIssue } from './types.js';

export interface ApiClient {
    get<T>(path: string): Promise<T>;
    post<T>(path: string, body?: unknown): Promise<T>;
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

/** 释放时取消在途请求，避免卸载后再更新视图。 */
export function createApi(apiRoot: string, controlToken?: () => string): ApiClient {
    const inflight = new Set<AbortController>();
    let disposed = false;

    const request = async <T>(path: string, method: string, body: unknown): Promise<T> => {
        if (disposed) throw new Error('评审面板已卸载');
        const controller = new AbortController();
        inflight.add(controller);
        try {
            const base = typeof document === 'undefined' ? '/' : document.baseURI;
            const url = new URL(`${apiRoot}${path}`, base);
            const response = await fetch(url.toString(), {
                method,
                cache: 'no-store',
                signal: controller.signal,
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
            throw error;
        } finally {
            inflight.delete(controller);
        }
    };

    return {
        get: <T>(path: string): Promise<T> => request<T>(path, 'GET', undefined),
        post: <T>(path: string, body?: unknown): Promise<T> => request<T>(path, 'POST', body),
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
