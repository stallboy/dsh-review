/**
 * 节点本地任务调试日志存储（AC-TASK-LOG-01）：
 * - 按 commandId 持久化保存完整时间线（info + debug）至节点本机运行时目录（绝不污染被审仓库）；
 * - 每行 JSONL 携带单调递增绝对 offset，支持重启后精确增量读取与窗口截断重置提示；
 * - 自动执行凭据脱敏、单任务 8000 行滚动窗口与最多 40 任务文件淘汰。
 */

import {
    appendFileSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { TaskDebugLogEntry, TaskDebugLogsResponse, TaskLogLevel } from '@dsh-review/protocol';
import { redactLogText } from './debug-log.js';

const MAX_LINES_PER_COMMAND = 8000;
const COMPACT_TRIGGER_LINES = 12000;
const MAX_COMMANDS_IN_MEMORY = 40;
const MAX_COMMAND_FILES_ON_DISK = 40;
const MAX_LINE_CHARS = 4000;
const DEFAULT_PAGE_MAX_LINES = 500;
const DEFAULT_PAGE_MAX_BYTES = 384 * 1024;
const VALID_COMMAND_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

interface StoredLine extends TaskDebugLogEntry {
    offset: number;
}

interface MemoryBucket {
    entries: StoredLine[];
    totalLines: number;
    writtenSinceCompact: number;
    fileKnown: boolean;
}

function formatDebugLine(entry: TaskDebugLogEntry): string {
    const timePart = entry.at.length >= 19 ? entry.at.slice(11, 19) : entry.at;
    return `[${timePart}] [${entry.level.toUpperCase()}] ${entry.line}`;
}

export class TaskDebugLogStore {
    private readonly dir: string;
    private readonly buckets = new Map<string, MemoryBucket>();
    private dirEnsured = false;

    constructor(baseDir: string) {
        this.dir = path.join(baseDir, 'task-debug-logs');
    }

    private filePathFor(commandId: string): string | null {
        if (!VALID_COMMAND_ID.test(commandId)) return null;
        return path.join(this.dir, `${commandId}.jsonl`);
    }

    private ensureDir(): void {
        if (this.dirEnsured) return;
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        this.dirEnsured = true;
    }

    private pruneMemory(): void {
        while (this.buckets.size > MAX_COMMANDS_IN_MEMORY) {
            const oldest = this.buckets.keys().next().value;
            if (!oldest) break;
            this.buckets.delete(oldest);
        }
    }

    private pruneDiskFiles(keepCommandId: string): void {
        try {
            const names = readdirSync(this.dir).filter((name) => name.endsWith('.jsonl'));
            if (names.length <= MAX_COMMAND_FILES_ON_DISK) return;
            const keepName = `${keepCommandId}.jsonl`;
            const ranked = names
                .filter((name) => name !== keepName)
                .map((name) => {
                    const full = path.join(this.dir, name);
                    try {
                        return { full, mtimeMs: statSync(full).mtimeMs };
                    } catch {
                        return { full, mtimeMs: 0 };
                    }
                })
                .sort((a, b) => a.mtimeMs - b.mtimeMs);
            const excess = names.length - MAX_COMMAND_FILES_ON_DISK;
            for (const item of ranked.slice(0, excess)) {
                try {
                    rmSync(item.full, { force: true });
                } catch {
                    // 忽略并发清理失败
                }
            }
        } catch {
            // 目录尚不可读时忽略
        }
    }

    private loadDiskEntries(filePath: string): StoredLine[] | null {
        let raw: string;
        try {
            raw = readFileSync(filePath, 'utf8');
        } catch {
            return null;
        }
        const parsed: StoredLine[] = [];
        for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
                const item = JSON.parse(line) as Partial<StoredLine>;
                if (
                    typeof item.offset === 'number' &&
                    Number.isSafeInteger(item.offset) &&
                    item.offset >= 0 &&
                    typeof item.at === 'string' &&
                    (item.level === 'info' || item.level === 'debug') &&
                    typeof item.line === 'string'
                ) {
                    parsed.push({
                        offset: item.offset,
                        at: item.at,
                        level: item.level,
                        line: item.line,
                    });
                }
            } catch {
                // 跳过半写尾部损坏行
            }
        }
        if (parsed.length > MAX_LINES_PER_COMMAND) {
            return parsed.slice(parsed.length - MAX_LINES_PER_COMMAND);
        }
        return parsed;
    }

    private compactFile(filePath: string, entries: readonly StoredLine[]): void {
        try {
            const tempPath = `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
            const body = entries.map((item) => JSON.stringify(item)).join('\n');
            writeFileSync(tempPath, body ? `${body}\n` : '', { encoding: 'utf8', mode: 0o600 });
            renameSync(tempPath, filePath);
        } catch {
            // 紧凑失败不影响内存视图，留待下次重试
        }
    }

    /** 追加一条任务日志到本地调试存储（best-effort，绝不向外抛错阻断业务流程）。 */
    append(commandId: string, level: TaskLogLevel, rawLine: string): void {
        const filePath = this.filePathFor(commandId);
        if (!filePath) return;
        const cleaned = redactLogText(rawLine, MAX_LINE_CHARS);
        const now = new Date().toISOString();

        let bucket = this.buckets.get(commandId);
        if (!bucket) {
            const existing = this.loadDiskEntries(filePath);
            const entries = existing ?? [];
            const last = entries[entries.length - 1];
            bucket = {
                entries,
                totalLines: last ? last.offset + 1 : 0,
                writtenSinceCompact: entries.length,
                fileKnown: existing !== null,
            };
            this.buckets.set(commandId, bucket);
            this.pruneMemory();
        } else {
            // 维护 LRU 顺序
            this.buckets.delete(commandId);
            this.buckets.set(commandId, bucket);
        }

        const record: StoredLine = {
            offset: bucket.totalLines,
            at: now,
            level,
            line: cleaned,
        };
        bucket.totalLines += 1;
        bucket.writtenSinceCompact += 1;
        bucket.entries.push(record);
        if (bucket.entries.length > MAX_LINES_PER_COMMAND) {
            bucket.entries.splice(0, bucket.entries.length - MAX_LINES_PER_COMMAND);
        }

        try {
            this.ensureDir();
            if (bucket.writtenSinceCompact >= COMPACT_TRIGGER_LINES) {
                this.compactFile(filePath, bucket.entries);
                bucket.writtenSinceCompact = bucket.entries.length;
                bucket.fileKnown = true;
            } else {
                appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
                    encoding: 'utf8',
                    mode: 0o600,
                });
                if (!bucket.fileKnown) {
                    bucket.fileKnown = true;
                    this.pruneDiskFiles(commandId);
                }
            }
        } catch {
            // 本地调试日志落盘失败时静默降级，不阻断主流程
        }
    }

    /** 按绝对偏移增量读取指定任务的本地调试日志（带单页行数与字节双上限，防止回传超 2 MiB 请求体限制）。 */
    read(
        commandId: string,
        since = 0,
        options?: { maxLines?: number; maxBytes?: number },
    ): TaskDebugLogsResponse {
        const filePath = this.filePathFor(commandId);
        if (!filePath) {
            return {
                log: [],
                entries: [],
                logOffset: 0,
                totalLogLines: 0,
                earliestLogOffset: 0,
                logResetRequired: false,
                available: false,
                hasMore: false,
                message: '无效的任务标识',
            };
        }

        let entries: StoredLine[] | null = null;
        let total = 0;
        const cached = this.buckets.get(commandId);
        if (cached) {
            entries = cached.entries;
            total = cached.totalLines;
        } else {
            const loaded = this.loadDiskEntries(filePath);
            if (loaded) {
                entries = loaded;
                const last = loaded[loaded.length - 1];
                total = last ? last.offset + 1 : 0;
            }
        }

        if (!entries) {
            return {
                log: [],
                entries: [],
                logOffset: 0,
                totalLogLines: 0,
                earliestLogOffset: 0,
                logResetRequired: false,
                available: false,
                hasMore: false,
                message: '节点本地未找到该任务的调试日志（可能尚未产生输出或已过期清理）',
            };
        }

        const earliest = entries.length > 0 ? (entries[0]?.offset ?? 0) : total;
        const normalizedSince = Number.isSafeInteger(since) && since >= 0 ? since : 0;
        const reset = normalizedSince < earliest || normalizedSince > total;
        const effectiveSince = reset ? earliest : normalizedSince;
        const maxLines = Math.max(1, options?.maxLines ?? DEFAULT_PAGE_MAX_LINES);
        const maxBytes = Math.max(4096, options?.maxBytes ?? DEFAULT_PAGE_MAX_BYTES);

        const page: StoredLine[] = [];
        let approxBytes = 0;
        for (const item of entries) {
            if (item.offset < effectiveSince) continue;
            const itemBytes = Buffer.byteLength(item.line, 'utf8') + 64;
            if (
                page.length > 0 &&
                (page.length >= maxLines || approxBytes + itemBytes > maxBytes)
            ) {
                break;
            }
            page.push(item);
            approxBytes += itemBytes;
        }

        const lastReturned = page[page.length - 1];
        const nextOffset = lastReturned ? lastReturned.offset + 1 : total;
        const hasMore = nextOffset < total;
        const sliced: TaskDebugLogEntry[] = page.map((item) => ({
            at: item.at,
            level: item.level,
            line: item.line,
        }));

        return {
            log: sliced.map(formatDebugLine),
            entries: sliced,
            logOffset: nextOffset,
            totalLogLines: total,
            earliestLogOffset: earliest,
            logResetRequired: reset,
            available: true,
            hasMore,
        };
    }
}
