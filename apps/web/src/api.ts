import type {
    AuditPlanSettings,
    CandidateSummary,
    CommandRecord,
    IssueFindingView,
    NodeRecord,
    ProjectRecord,
    ProjectSnapshot,
} from '@dsh-review/protocol';
import type { QueryClient } from '@tanstack/react-query';

export interface Session {
    user: { userId: string; username: string; reviewIdentity: string };
    csrfToken: string;
    localAccess?: true;
}
export interface ReviewUser {
    reviewIdentity: string;
}
export interface ProjectView {
    project: ProjectRecord;
    online: boolean;
    compatible: boolean;
    freshness: 'not_synced' | 'synced' | 'offline' | 'stale';
    writable: boolean;
    workspaceIssue?: string;
    syncError?: string;
    recoveryCommand?: { commandId: string; operation: string };
    lastSyncedAt: string | null;
    vcsSnapshot: string | null;
    snapshot?: ProjectSnapshot;
}
export interface AuditPlanRun {
    scheduledAt: string;
    state: CommandRecord['state'] | 'waiting' | 'skipped';
    reason: string | null;
    commandId: string | null;
}
export interface AuditPlan extends AuditPlanSettings {
    planId: string;
    version: number;
    nextRunAt: string | null;
    lastRun: AuditPlanRun | null;
}
export interface ProjectDetail extends ProjectView {
    auditPlans: AuditPlan[];
}
export type QueueItem = CandidateSummary & { projectId: string; projectName: string };
export type FindingView = IssueFindingView;
export type { CommandRecord, NodeRecord };

let csrfToken = '';
const intents = new Map<string, string>();
export function setSession(value: Session | null) {
    csrfToken = value?.csrfToken ?? '';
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

export function listReviewUsers() {
    return request<{ users: ReviewUser[] }>('/users');
}

export async function saveAuditPlan(
    projectId: string,
    settings: AuditPlanSettings,
    plan?: Pick<AuditPlan, 'planId' | 'version'>,
) {
    const base = `/projects/${projectId}/audit-plans`;
    if (plan)
        return request<{ auditPlan: AuditPlan }>(`${base}/${plan.planId}`, 'PUT', {
            ...settings,
            expectedVersion: plan.version,
        });
    const intent = JSON.stringify(['audit-plan', projectId, settings]);
    const key =
        intents.get(intent) ??
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
            byte.toString(16).padStart(2, '0'),
        ).join('');
    intents.set(intent, key);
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
        `/projects/${projectId}/audit-plans/${planId}`,
        'PATCH',
        { enabled },
    );
}

export function deleteAuditPlan(projectId: string, planId: string) {
    return request<{ deleted: true }>(`/projects/${projectId}/audit-plans/${planId}`, 'DELETE');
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
    const value = await request<{ data?: T; queryId?: string }>(
        `/projects/${projectId}/${kind}?${new URLSearchParams(params)}`,
        'GET',
        undefined,
        signal,
    );
    if (value.data !== undefined) return unpack(value.data);
    for (let attempt = 0; attempt < 90; attempt++) {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', abort);
                resolve();
            }, 1000);
            const abort = () => {
                clearTimeout(timer);
                reject(new DOMException('已取消', 'AbortError'));
            };
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
        });
        const result = await request<{ state: string; data?: T & { error?: string } }>(
            `/queries/${value.queryId}`,
            'GET',
            undefined,
            signal,
        );
        if (result.state === 'ready') return unpack(result.data);
        if (result.state === 'snapshot_moved')
            throw new ApiError(409, 'snapshot_moved', '仓库版本已变化，请刷新后查看');
        if (result.state === 'error' || result.state === 'retired')
            throw new ApiError(502, 'query_failed', result.data?.error ?? '节点读取失败，请重试');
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
    const idempotencyKey = intents.get(intent) ?? crypto.randomUUID();
    intents.set(intent, idempotencyKey);
    try {
        const result = await request<{ command: CommandRecord }>(
            `/projects/${projectId}/commands`,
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

export async function triggerSelfTest(projectId: string) {
    const intent = JSON.stringify(['audit-self-test', projectId]);
    const idempotencyKey = intents.get(intent) ?? crypto.randomUUID();
    intents.set(intent, idempotencyKey);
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
