/**
 * DSH 桌面宿主工作区解析与审查会话创建服务：
 * - 统一合并 createDshAuditSession 与 runDshHostSubagent 两套工作区路径匹配逻辑；
 * - 负责会话创建、标题重命名、权限策略继承与初始提示词投递。
 */

import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { resolveWorktree } from '../../connection/config.js';
import { ApiError } from '../domain/types.js';
import { canonicalRepoKey, sameRepoRoot } from '../store/recovery-store.js';
import type {
    AgentsLike,
    ApprovalLike,
    ApprovalPolicy,
    AuditSessionHost,
    CreateAuditSessionInput,
    DshSessionController,
    PermissionPresetsLike,
    SessionsLike,
    WorkspaceLike,
    WorkspaceRegistryLike,
} from './types.js';

export function describeSessionError(error: unknown): string {
    if (error instanceof Error) {
        const code = (error as { code?: unknown }).code;
        return typeof code === 'string' && code.length > 0
            ? `${error.message}（${code}）`
            : error.message;
    }
    return String(error);
}

/**
 * 统一解析 DSH 工作区登记项：
 * - strictExact=true 时仅允许 realpath 精确匹配目标目录（用于审查会话与宿主子会话）；
 * - requireSingle=true 时强制存在且仅存在唯一匹配项，否则抛 412 not_configured。
 */
export async function resolveMatchingWorkspace(
    host: AuditSessionHost,
    cwd: string,
    options: {
        strictExact: boolean;
        requireSingle: boolean;
        cwdOnly?: boolean;
    },
): Promise<WorkspaceLike | undefined> {
    const registry = host.get('workspaceRegistry') as WorkspaceRegistryLike | undefined;
    let resolved: WorkspaceLike | undefined;
    if (!options.cwdOnly && registry) {
        try {
            resolved = await registry.resolveByPath?.(cwd);
        } catch (error) {
            host.logger?.warn(
                `dsh-code-review: 按路径解析工作区失败：${describeSessionError(error)}`,
            );
        }
        if (!resolved) {
            resolved = registry.list?.().find((item) => sameRepoRoot(item.path, cwd));
        }
    }

    if (options.requireSingle) {
        const root = await realpath(cwd);
        const candidates = new Map((registry?.list?.() ?? []).map((c) => [c.id, c]));
        if (resolved) candidates.set(resolved.id, resolved);
        const paths = await Promise.all(
            [...candidates.values()].map(async (candidate) => ({
                candidate,
                directory: await realpath(candidate.path).catch(() => null),
            })),
        );
        const exact = paths.filter(
            ({ directory }) => directory !== null && sameRepoRoot(directory, root),
        );
        const rootKey = canonicalRepoKey(root);
        const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
        const matches =
            options.strictExact || exact.length
                ? exact
                : (
                      await Promise.all(
                          paths.map(async (entry) => {
                              if (
                                  !entry.directory ||
                                  !canonicalRepoKey(entry.directory).startsWith(rootPrefix)
                              ) {
                                  return null;
                              }
                              const worktree = await resolveWorktree(entry.directory).catch(
                                  () => null,
                              );
                              return worktree?.root && sameRepoRoot(worktree.root, root)
                                  ? entry
                                  : null;
                          }),
                      )
                  ).filter((entry) => entry !== null);
        if (matches.length !== 1) {
            const detail = matches.length
                ? 'DSH 中有多个项目匹配同一审查工作副本'
                : 'DSH 中找不到审查工作副本所属的项目，请登记工作副本根目录';
            throw new ApiError(412, 'not_configured', `${detail}：${cwd}`);
        }
        const matched = matches[0];
        if (!matched) {
            throw new ApiError(
                412,
                'not_configured',
                `DSH 中找不到审查工作副本所属的项目，请登记工作副本根目录：${cwd}`,
            );
        }
        return matched.candidate;
    }

    if (!options.strictExact) return resolved;

    const targetReal = await realpath(cwd).catch(() => path.resolve(cwd));
    if (resolved) {
        const wsReal = await realpath(resolved.path).catch(() => null);
        if (wsReal && sameRepoRoot(wsReal, targetReal)) return resolved;
        resolved = undefined;
    }
    if (registry?.list) {
        for (const ws of registry.list()) {
            const wsReal = await realpath(ws.path).catch(() => path.resolve(ws.path));
            if (sameRepoRoot(wsReal, targetReal)) return ws;
        }
    }
    return undefined;
}

/** 新会话继承打开面板时选定的权限与审批策略，避免无人值守的门禁退回部署默认值后卡在审批。 */
function inheritOwnerPolicy(
    host: AuditSessionHost,
    ownerSessionId: string,
    auditSessionId: string,
): { preset?: string; approval?: ApprovalPolicy } {
    if (!ownerSessionId || ownerSessionId === auditSessionId) return {};
    const sessions = host.get('sessions') as SessionsLike | undefined;
    const owner = sessions?.get?.(ownerSessionId);
    const audit = sessions?.get?.(auditSessionId);
    if (!owner || !audit) return {};
    const inherited: { preset?: string; approval?: ApprovalPolicy } = {};

    const presets = host.get('permissionPresets') as PermissionPresetsLike | undefined;
    if (presets?.current && presets.set) {
        try {
            const name = presets.current(owner);
            if (name && name !== 'custom') {
                presets.set(audit, name);
                inherited.preset = name;
            }
        } catch (error) {
            host.logger?.warn(`dsh-code-review: 继承权限预设失败：${describeSessionError(error)}`);
        }
    }

    const approval = host.get('approval') as ApprovalLike | undefined;
    const policy = approval?.overrideOf?.(owner);
    if (!inherited.preset && policy && approval?.setPolicy) {
        const agent = (host.get('agents') as AgentsLike | undefined)?.get?.(auditSessionId);
        if (agent) {
            try {
                approval.setPolicy(agent, policy);
                inherited.approval = policy;
            } catch (error) {
                host.logger?.warn(
                    `dsh-code-review: 继承审批策略失败：${describeSessionError(error)}`,
                );
            }
        }
    } else if (policy) {
        inherited.approval = policy;
    }
    return inherited;
}

export async function createDshAuditSession(
    host: AuditSessionHost,
    input: CreateAuditSessionInput,
): Promise<{ sessionId: string }> {
    const label = '审查';
    const controller = host.get('sessionController') as DshSessionController | undefined;
    if (
        !controller ||
        typeof controller.create !== 'function' ||
        typeof controller.prompt !== 'function'
    ) {
        const message = `当前 DSH Host 未挂载 sessionController，无法创建${label}会话（请确认 DSH 版本包含 API Session 控制服务）`;
        if (input.requireWorkspace) throw new ApiError(412, 'not_configured', message);
        throw new Error(message);
    }

    const workspace = await resolveMatchingWorkspace(host, input.cwd, {
        strictExact: true,
        requireSingle: Boolean(input.requireWorkspace),
        ...(input.cwdOnly ? { cwdOnly: true } : {}),
    });

    input.signal?.throwIfAborted();
    let created: { sessionId?: unknown };
    try {
        created = workspace
            ? await controller.create({ workspaceId: workspace.id })
            : await controller.create({ cwd: input.cwd });
    } catch (error) {
        throw new Error(`创建 DSH ${label}会话失败：${describeSessionError(error)}`);
    }
    const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : '';
    if (!sessionId) throw new Error(`创建 DSH ${label}会话未返回 sessionId`);

    await input.onCreated?.(sessionId);
    if (controller.rename) {
        try {
            await controller.rename({ sessionId, title: input.title });
        } catch (error) {
            host.logger?.warn(
                `dsh-code-review: ${label}会话改名失败：${describeSessionError(error)}`,
            );
        }
    }

    const inherited = inheritOwnerPolicy(host, '', sessionId);
    try {
        const prompted = await controller.prompt(
            {
                requestId: input.requestId ?? `dsh-code-review-${randomUUID()}`,
                sessionId,
                mode: 'queue',
                content: [{ type: 'text', text: input.prompt }],
            },
            AbortSignal.any([AbortSignal.timeout(60_000), ...(input.signal ? [input.signal] : [])]),
        );
        if (prompted?.accepted !== true) throw new Error(`DSH 未接受${label}提示词`);
    } catch (error) {
        throw new Error(`发送${label}任务失败：${describeSessionError(error)}`);
    }
    host.logger?.info(
        `dsh-code-review: 已创建${label}会话 ${sessionId}（workspace=${workspace?.id ?? 'cwd'}，title=${input.title}，` +
            `preset=${inherited.preset ?? 'default'}，approval=${inherited.approval ?? 'default'}）`,
    );
    return { sessionId };
}
