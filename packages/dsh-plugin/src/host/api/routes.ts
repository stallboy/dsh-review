/** 声明式内部引擎路由表（SPEC §6.2–§6.3）。仅供节点进程内 ManagedOperations 调用。 */

export type RouteCategory = 'read' | 'repo_write' | 'audit_control';

export interface RouteDefinition {
    method: 'GET' | 'POST';
    path: string;
    pattern?: RegExp;
    category: RouteCategory;
    blockedByActiveAudit: boolean;
    blockedByRecovery: boolean;
    requiresRepoLock: boolean;
}

export const ROUTES: readonly RouteDefinition[] = [
    {
        method: 'GET',
        path: '/health',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/queue',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/candidate',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/patch',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/diff',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/jobs',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/jobs/:id',
        pattern: /^\/jobs\/([^/]+)$/,
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/reviewers',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/audits',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },
    {
        method: 'GET',
        path: '/findings',
        category: 'read',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },

    {
        method: 'POST',
        path: '/audit/session',
        category: 'audit_control',
        blockedByActiveAudit: false,
        blockedByRecovery: true,
        requiresRepoLock: false,
    },
    {
        method: 'POST',
        path: '/audit',
        category: 'audit_control',
        blockedByActiveAudit: false,
        blockedByRecovery: true,
        requiresRepoLock: false,
    },
    {
        method: 'POST',
        path: '/audit/finalize',
        category: 'audit_control',
        blockedByActiveAudit: false,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/audit/release',
        category: 'audit_control',
        blockedByActiveAudit: false,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/recovery/clear',
        category: 'audit_control',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/jobs/:id/cancel',
        pattern: /^\/jobs\/([^/]+)\/cancel$/,
        category: 'audit_control',
        blockedByActiveAudit: false,
        blockedByRecovery: false,
        requiresRepoLock: false,
    },

    {
        method: 'POST',
        path: '/comments',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/comments/batch',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/comment-status',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/takeover',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/finding/decision',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/approve',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/ai-fix',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/rebase',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/candidate/finalize',
        category: 'repo_write',
        blockedByActiveAudit: false,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
    {
        method: 'POST',
        path: '/sync',
        category: 'repo_write',
        blockedByActiveAudit: true,
        blockedByRecovery: true,
        requiresRepoLock: true,
    },
];

export function matchRoute(
    method: string,
    pathname: string,
): { route: RouteDefinition; params: string[] } | null {
    for (const route of ROUTES) {
        if (route.method !== method) continue;
        if (route.pattern) {
            const match = route.pattern.exec(pathname);
            if (match) return { route, params: match.slice(1) };
        } else if (route.path === pathname) {
            return { route, params: [] };
        }
    }
    return null;
}
