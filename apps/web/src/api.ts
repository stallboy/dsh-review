import type {
    AuditPlan,
    AuditPlanRun,
    AuditPlanSettings,
    AuditReportDetail,
    CandidateView,
    CommandRecord,
    IssueFindingView,
    NodeRecord,
    ProjectDetail,
    ProjectView,
    QueueItem,
    ReviewUser,
    Session,
    TaskDebugLogEntry,
    TaskDebugLogsResponse,
    TaskLogsResponse,
} from '@dsh-review/protocol';
import type { QueryClient } from '@tanstack/react-query';

export type {
    AuditPlan,
    AuditPlanRun,
    AuditReportDetail,
    CandidateView,
    CommandRecord,
    NodeRecord,
    ProjectDetail,
    ProjectView,
    QueueItem,
    ReviewUser,
    Session,
    TaskDebugLogEntry,
    TaskDebugLogsResponse,
    TaskLogsResponse,
};
export type FindingView = IssueFindingView;

const INTENT_TTL_MS = 5 * 60_000;
const INTENT_MAX_SIZE = 128;
const DETAIL_POLL_BACKOFF_MS = [300, 500, 800, 1000, 1500] as const;
const DETAIL_POLL_MAX_ATTEMPTS = 75;

let csrfToken = '';
let unauthorizedHandler: (() => void) | null = null;
const intents = new Map<string, { key: string; createdAt: number }>();

export function setSession(value: Session | null): void {
    csrfToken = value?.csrfToken ?? '';
}

export function registerUnauthorizedHandler(handler: (() => void) | null): void {
    unauthorizedHandler = handler;
}

export function clearSession(client: QueryClient): void {
    void client.cancelQueries({ queryKey: ['session'] });
    setSession(null);
    intents.clear();
    client.setQueryData(['session'], null);
    client.removeQueries({ predicate: (query) => query.queryKey[0] !== 'session' });
    client.getMutationCache().clear();
}

export class ApiError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message: string) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

export function encodePathSegment(segment: string): string {
    return encodeURIComponent(segment);
}

function getOrCreateIntentKey(intent: string, generator: () => string): string {
    const now = Date.now();
    const existing = intents.get(intent);
    if (existing && now - existing.createdAt < INTENT_TTL_MS) {
        return existing.key;
    }
    if (intents.size >= INTENT_MAX_SIZE) {
        for (const [k, entry] of intents) {
            if (now - entry.createdAt >= INTENT_TTL_MS) intents.delete(k);
        }
        while (intents.size >= INTENT_MAX_SIZE) {
            const oldest = intents.keys().next().value;
            if (oldest === undefined) break;
            intents.delete(oldest);
        }
    }
    const key = generator();
    intents.set(intent, { key, createdAt: now });
    return key;
}

function randomHexKey(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, '0'),
    ).join('');
}

function waitWithSignal(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const abort = () => {
            clearTimeout(timer);
            reject(new DOMException('已取消', 'AbortError'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort);
            resolve();
        }, ms);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
    });
}

export async function request<T>(
    path: string,
    method = 'GET',
    body?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
): Promise<T> {
    const basePath =
        typeof document === 'undefined'
            ? ''
            : new URL(document.baseURI).pathname.replace(/\/$/, '');
    const response = await fetch(`${basePath}/api/v1${path}`, {
        method,
        credentials: 'same-origin',
        signal,
        headers: {
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...(method !== 'GET' ? { 'x-csrf-token': csrfToken } : {}),
            ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let raw = '';
    let value: (T & { error?: { code?: string; message?: string } }) | null = null;
    if (typeof response.text === 'function') {
        raw = await response.text();
        if (raw) {
            try {
                value = JSON.parse(raw) as T & { error?: { code?: string; message?: string } };
            } catch {
                value = null;
            }
        }
    } else {
        try {
            value = (await response.json()) as T & { error?: { code?: string; message?: string } };
        } catch {
            value = null;
        }
    }
    if (!response.ok) {
        if (response.status === 401 && !path.startsWith('/auth/')) {
            unauthorizedHandler?.();
        }
        const fallback =
            raw.trim().replace(/\s+/g, ' ').slice(0, 200) || `请求失败（${response.status}）`;
        throw new ApiError(
            response.status,
            value?.error?.code ?? 'http_error',
            value?.error?.message ?? fallback,
        );
    }
    if (value === null) {
        throw new ApiError(response.status, 'invalid_json', '服务器返回了非 JSON 响应');
    }
    return value;
}

export function listReviewUsers(signal?: AbortSignal) {
    return request<{ users: ReviewUser[] }>('/users', 'GET', undefined, signal);
}

export async function saveAuditPlan(
    projectId: string,
    settings: AuditPlanSettings,
    plan?: Pick<AuditPlan, 'planId' | 'version'>,
) {
    const base = `/projects/${encodePathSegment(projectId)}/audit-plans`;
    if (plan) {
        return request<{ auditPlan: AuditPlan }>(
            `${base}/${encodePathSegment(plan.planId)}`,
            'PUT',
            {
                ...settings,
                expectedVersion: plan.version,
            },
        );
    }
    const intent = JSON.stringify(['audit-plan', projectId, settings]);
    const key = getOrCreateIntentKey(intent, randomHexKey);
    try {
        const result = await request<{ auditPlan: AuditPlan }>(base, 'POST', settings, undefined, {
            'idempotency-key': key,
        });
        intents.delete(intent);
        return result;
    } catch (error) {
        if (error instanceof ApiError && error.status < 500) intents.delete(intent);
        throw error;
    }
}

export function setAuditPlanEnabled(projectId: string, planId: string, enabled: boolean) {
    return request<{ auditPlan: AuditPlan }>(
        `/projects/${encodePathSegment(projectId)}/audit-plans/${encodePathSegment(planId)}`,
        'PATCH',
        { enabled },
    );
}

export function deleteAuditPlan(projectId: string, planId: string) {
    return request<{ deleted: true }>(
        `/projects/${encodePathSegment(projectId)}/audit-plans/${encodePathSegment(planId)}`,
        'DELETE',
    );
}

export async function detail<T>(
    projectId: string,
    kind: string,
    params: Record<string, string>,
    signal: AbortSignal,
): Promise<T> {
    const unpack = async (data: unknown): Promise<T> => {
        const value = data as { type?: string; hash?: string };
        return value?.type === 'central-artifact' && /^[a-f0-9]{64}$/.test(value.hash ?? '')
            ? request<T>(`/artifacts/${value.hash}`, 'GET', undefined, signal)
            : (data as T);
    };
    const queryPath = `/projects/${encodePathSegment(projectId)}/${encodePathSegment(kind)}?${new URLSearchParams(params)}`;
    const value = await request<{ data?: T; queryId?: string }>(
        queryPath,
        'GET',
        undefined,
        signal,
    );
    if (value.data !== undefined) return unpack(value.data);
    if (!value.queryId) {
        throw new ApiError(502, 'invalid_query_response', '服务端未返回有效查询标识');
    }
    const pollPath = `/queries/${encodePathSegment(value.queryId)}`;
    for (let attempt = 0; attempt < DETAIL_POLL_MAX_ATTEMPTS; attempt++) {
        const delayMs =
            DETAIL_POLL_BACKOFF_MS[Math.min(attempt, DETAIL_POLL_BACKOFF_MS.length - 1)] ?? 1000;
        await waitWithSignal(delayMs, signal);
        const result = await request<{ state: string; data?: T & { error?: string } }>(
            pollPath,
            'GET',
            undefined,
            signal,
        );
        if (result.state === 'ready') return unpack(result.data);
        if (result.state === 'snapshot_moved') {
            throw new ApiError(409, 'snapshot_moved', '仓库版本已变化，请刷新后查看');
        }
        if (result.state === 'error' || result.state === 'retired') {
            throw new ApiError(502, 'query_failed', result.data?.error ?? '节点读取失败，请重试');
        }
    }
    throw new ApiError(504, 'query_timeout', '节点读取尚未完成，请稍后重试');
}

export async function command(
    projectId: string,
    operation: string,
    payload: unknown,
    guard?: unknown,
) {
    const intent = JSON.stringify({ projectId, operation, payload, guard });
    const idempotencyKey = getOrCreateIntentKey(intent, () => crypto.randomUUID());
    try {
        const result = await request<{ command: CommandRecord }>(
            `/projects/${encodePathSegment(projectId)}/commands`,
            'POST',
            { operation, payload, guard, idempotencyKey },
        );
        intents.delete(intent);
        return result;
    } catch (error) {
        if (error instanceof ApiError && error.status < 500) intents.delete(intent);
        throw error;
    }
}

export async function fetchTaskDebugLogs(
    commandId: string,
    since: number | null,
    signal?: AbortSignal,
): Promise<TaskDebugLogsResponse> {
    const query = since === null ? '' : `?since=${String(since)}`;
    const initial = await request<
        TaskDebugLogsResponse | { queryId?: string; pollUrl?: string; log?: undefined }
    >(`/tasks/${encodePathSegment(commandId)}/debug-logs${query}`, 'GET', undefined, signal);
    if (Array.isArray(initial.log)) {
        return initial as TaskDebugLogsResponse;
    }
    const queryId = 'queryId' in initial ? initial.queryId : undefined;
    if (!queryId) {
        throw new ApiError(502, 'invalid_query_response', '服务端未返回有效的调试日志查询标识');
    }
    const pollPath = `/debug-log-queries/${encodePathSegment(queryId)}`;
    const pollDelays = [200, 350, 500, 800, 1000] as const;
    for (let attempt = 0; attempt < 30; attempt++) {
        const delayMs = pollDelays[Math.min(attempt, pollDelays.length - 1)] ?? 1000;
        if (signal) {
            await waitWithSignal(delayMs, signal);
        } else {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        const polled = await request<{
            state: 'pending' | 'ready' | 'not_found' | 'error';
            data?: TaskDebugLogsResponse;
            error?: string;
        }>(pollPath, 'GET', undefined, signal);
        if (polled.state === 'ready' && polled.data) {
            return polled.data;
        }
        if (polled.state === 'not_found') {
            return {
                log: [],
                entries: [],
                logOffset: since ?? 0,
                totalLogLines: since ?? 0,
                earliestLogOffset: 0,
                logResetRequired: false,
                available: false,
                message: polled.error ?? '节点本地未找到该任务的调试日志',
            };
        }
        if (polled.state === 'error') {
            throw new ApiError(
                502,
                'debug_log_query_failed',
                polled.error ?? '节点读取调试日志失败',
            );
        }
    }
    throw new ApiError(504, 'query_timeout', '等待节点返回调试日志超时，请稍后重试');
}

export async function triggerSelfTest(projectId: string) {
    const intent = JSON.stringify(['audit-self-test', projectId]);
    const idempotencyKey = getOrCreateIntentKey(intent, () => crypto.randomUUID());
    try {
        const result = await request<{ command: CommandRecord }>('/test', 'POST', {
            projectId,
            idempotencyKey,
        });
        intents.delete(intent);
        return result;
    } catch (error) {
        if (error instanceof ApiError && error.status < 500) intents.delete(intent);
        throw error;
    }
}
