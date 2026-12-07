/**
 * 中央内存态任务调试日志按需回源管理器（AC-TASK-LOG-01）：
 * - 零 SQLite 持久化：调试日志仅驻留节点本地，中央仅在用户显式查看调试日志时做瞬态转发；
 * - 零 VCS / 快照绑定：任务运行中与完成后均可实时响应，不受活动写任务互斥或快照推进阻塞；
 * - 自动去重同 (commandId, since) 在途请求、短缓存终态已完成结果，并定期清理过期查询。
 */

import { randomUUID } from 'node:crypto';
import {
    validateDebugLogQueryResult,
    type CommandRecord,
    type ManagedDebugLogQuery,
    type TaskDebugLogsResponse,
} from '@dsh-review/protocol';
import { type CentralDatabase, CentralError } from './database.js';

const PENDING_TIMEOUT_MS = 25_000;
const COMPLETED_CACHE_TTL_MS = 15_000;
const RECORD_GC_TTL_MS = 60_000;
const MAX_RECORDS = 256;
const MAX_PENDING_PER_POLL = 20;

interface DebugLogQueryRecord {
    queryId: string;
    commandId: string;
    nodeId: string;
    since: number;
    commandCompleted: boolean;
    state: 'pending' | 'ready' | 'not_found' | 'error';
    data?: TaskDebugLogsResponse;
    error?: string;
    createdAtMs: number;
    updatedAtMs: number;
}

export class DebugLogQueries {
    private readonly records = new Map<string, DebugLogQueryRecord>();

    constructor(private readonly database: CentralDatabase) {}

    private nowMs(): number {
        return this.database.clock().getTime();
    }

    private prune(nowMs: number): void {
        for (const [id, entry] of this.records) {
            if (nowMs - entry.updatedAtMs >= RECORD_GC_TTL_MS) {
                this.records.delete(id);
            }
        }
        while (this.records.size > MAX_RECORDS) {
            const oldest = this.records.keys().next().value;
            if (!oldest) break;
            this.records.delete(oldest);
        }
    }

    request(
        command: CommandRecord,
        since = 0,
    ):
        | { status: 200; body: TaskDebugLogsResponse }
        | { status: 202; body: { queryId: string; pollUrl: string } } {
        if (!Number.isSafeInteger(since) || since < 0) {
            throw new CentralError(422, 'bad_request', '调试日志偏移无效');
        }
        const nowMs = this.nowMs();
        this.prune(nowMs);

        const completed = command.state === 'completed';
        if (completed) {
            for (const entry of this.records.values()) {
                if (
                    entry.commandId === command.commandId &&
                    entry.since === since &&
                    entry.state === 'ready' &&
                    entry.data &&
                    nowMs - entry.updatedAtMs <= COMPLETED_CACHE_TTL_MS
                ) {
                    return { status: 200, body: entry.data };
                }
            }
        }

        const node = this.database.getNode(command.nodeId);
        if (!node.online) {
            throw new CentralError(503, 'node_offline', '执行节点离线，无法按需拉取调试日志');
        }

        for (const entry of this.records.values()) {
            if (
                entry.commandId === command.commandId &&
                entry.since === since &&
                entry.state === 'pending' &&
                nowMs - entry.createdAtMs < PENDING_TIMEOUT_MS
            ) {
                return {
                    status: 202,
                    body: {
                        queryId: entry.queryId,
                        pollUrl: `/api/v1/debug-log-queries/${entry.queryId}`,
                    },
                };
            }
        }

        const queryId = randomUUID();
        this.records.set(queryId, {
            queryId,
            commandId: command.commandId,
            nodeId: command.nodeId,
            since,
            commandCompleted: completed,
            state: 'pending',
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
        });
        this.prune(nowMs);
        return {
            status: 202,
            body: {
                queryId,
                pollUrl: `/api/v1/debug-log-queries/${queryId}`,
            },
        };
    }

    pending(nodeId: string): ManagedDebugLogQuery[] {
        const nowMs = this.nowMs();
        this.prune(nowMs);
        const list: ManagedDebugLogQuery[] = [];
        for (const entry of this.records.values()) {
            if (entry.nodeId !== nodeId || entry.state !== 'pending') continue;
            if (nowMs - entry.createdAtMs >= PENDING_TIMEOUT_MS) {
                entry.state = 'error';
                entry.error = '节点未在时限内返回调试日志（请确认节点在线且版本已升级）';
                entry.updatedAtMs = nowMs;
                continue;
            }
            list.push({
                queryId: entry.queryId,
                commandId: entry.commandId,
                since: entry.since,
            });
            if (list.length >= MAX_PENDING_PER_POLL) break;
        }
        return list;
    }

    complete(nodeId: string, rawResult: unknown): void {
        const parsed = validateDebugLogQueryResult(rawResult);
        const entry = this.records.get(parsed.queryId);
        if (!entry) return;
        if (entry.nodeId !== nodeId) {
            throw new CentralError(403, 'forbidden', '调试日志查询不属于该节点');
        }
        if (entry.state !== 'pending') return;
        entry.state = parsed.status;
        if (parsed.status === 'ready' && parsed.data) {
            entry.data = parsed.data;
        } else if (parsed.error) {
            entry.error = parsed.error;
        }
        entry.updatedAtMs = this.nowMs();
    }

    status(queryId: string): {
        state: DebugLogQueryRecord['state'];
        commandId: string;
        data?: TaskDebugLogsResponse;
        error?: string;
    } {
        const nowMs = this.nowMs();
        this.prune(nowMs);
        const entry = this.records.get(queryId);
        if (!entry) {
            throw new CentralError(404, 'not_found', '调试日志查询不存在或已过期');
        }
        if (entry.state === 'pending' && nowMs - entry.createdAtMs >= PENDING_TIMEOUT_MS) {
            entry.state = 'error';
            entry.error = '节点未在时限内返回调试日志（请确认节点在线且版本已升级）';
            entry.updatedAtMs = nowMs;
        }
        return {
            state: entry.state,
            commandId: entry.commandId,
            ...(entry.data ? { data: entry.data } : {}),
            ...(entry.error ? { error: entry.error } : {}),
        };
    }
}
