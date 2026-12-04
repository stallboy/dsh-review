/**
 * DSH 桌面宿主服务与会话事件协议类型定义：
 * 独立于 host/index.ts，彻底解除 host/index.ts ↔ audit/session-idle.ts 之间的循环依赖。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

export interface HostLogger {
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
    error(message: string, ...args: unknown[]): void;
}

export interface CredentialRef {
    readonly __brand?: unknown;
}

export interface CredentialService {
    resolve(reference: CredentialRef | string): Promise<{ value: string } | undefined>;
}

export interface WebRoute {
    kind: 'exact' | 'prefix';
    path: string;
    handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

export interface WebServerService {
    register(route: WebRoute): () => void;
}

export interface HostContext {
    webServer: WebServerService;
    effect(callback: () => void | (() => void | Promise<void>), label?: string): void;
    inject(services: string[], callback: (ctx: HostContext) => void): void;
    get(name: string): unknown;
    on?(event: string, listener: (...args: never[]) => void): (() => void) | void;
    logger?: HostLogger;
}

export interface DshSessionController {
    create(request: { workspaceId?: string; cwd?: string }): Promise<{ sessionId?: unknown }>;
    rename?(request: { sessionId: string; title: string }): Promise<unknown>;
    prompt(
        request: {
            requestId: string;
            sessionId: string;
            mode: 'queue' | 'steer';
            content: Array<{ type: 'text'; text: string }>;
        },
        signal: AbortSignal,
    ): Promise<{ accepted?: unknown }>;
    cancel?(request: { sessionId: string }): unknown;
    wait?(
        request: { sessionId: string; timeoutMs: number; maxMessages: number },
        signal: AbortSignal,
    ): Promise<{
        reason: string;
        state: {
            active: boolean;
            running: boolean;
            queue?: unknown[] | null;
            pendingInput?: unknown[];
        };
    }>;
}

export interface WorkspaceLike {
    id: string;
    path: string;
}

export interface WorkspaceRegistryLike {
    resolveByPath?(path: string): Promise<WorkspaceLike | undefined>;
    list?(): WorkspaceLike[];
}

export interface SessionLike {
    readonly header?: { cwd?: string };
}

export interface SessionsLike {
    get?(id: string): SessionLike | undefined;
}

export interface AgentLike {
    readonly id: string;
}

export interface AgentsLike {
    get?(id: string): AgentLike | undefined;
}

export type ApprovalPolicy = 'ask' | 'never';

export interface PermissionPresetsLike {
    current(session: SessionLike): string;
    set(session: SessionLike, name: string): void;
}

export interface ApprovalLike {
    setPolicy(agent: AgentLike, policy: ApprovalPolicy): void;
    overrideOf(session: SessionLike): ApprovalPolicy | undefined;
}

export interface AuditSessionHost {
    get(name: string): unknown;
    on?(event: string, listener: (...args: never[]) => void): (() => void) | void;
    logger?: HostLogger;
}

export interface HostSubagentFailureInfo {
    message?: string;
    code?: string;
}

export interface HostSubagentSessionEvent {
    type?: string;
    data?: {
        source?: { rpcId?: string };
        turn?: number;
        reason?: {
            kind?: string;
            failure?: HostSubagentFailureInfo;
        };
        message?: {
            role?: string;
            content?: Array<{ type?: string; text?: string }>;
        };
        stream?: Array<{
            type?: string;
            chunk?: {
                type?: string;
                reason?: {
                    kind?: string;
                    failure?: HostSubagentFailureInfo;
                };
            };
        }>;
    };
}

export type HostSubagentTurnInspection =
    | { status: 'pending' }
    | { status: 'completed' }
    | { status: 'failed'; reason: 'auth' | 'aborted' | 'failed'; diagnostic: string };

export interface CreateAuditSessionInput {
    cwd: string;
    title: string;
    prompt: string;
    requestId?: string;
    requireWorkspace?: boolean;
    cwdOnly?: true;
    signal?: AbortSignal;
    ownerSessionId?: string;
    onCreated?: (sessionId: string) => Promise<void>;
}
