import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { dshHome } from './settings.js';

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 8_000;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
    [/Bearer\s+[^\s"',;)]+/gi, 'Bearer [REDACTED]'],
    [/("(?:token|password|secret|authorization|cookie)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"'],
    [/\b(token|password|secret)=([^\s&;,]+)/gi, '$1=[REDACTED]'],
];

/** 判断文件调试日志是否开启（开发阶段默认开启，DSH_REVIEW_DEBUG_LOG=0 可关闭）。 */
export function isDebugLogEnabled(): boolean {
    return process.env['DSH_REVIEW_DEBUG_LOG'] !== '0';
}

/** 是否开启高频详细日志（如记录每次正常退出的子进程命令，默认仅记录生命周期与异常）。 */
export function isVerboseDebugLogEnabled(): boolean {
    return process.env['DSH_REVIEW_DEBUG_VERBOSE'] === '1';
}

export function debugLogFilePath(baseDir?: string): string {
    const root = baseDir || path.join(dshHome(), 'dsh-code-review');
    return path.join(root, 'logs', 'plugin-debug.log');
}

export function redactLogText(text: string, maxChars = MAX_LINE_CHARS): string {
    let output = text;
    for (const [pattern, replacement] of SECRET_PATTERNS) {
        output = output.replace(pattern, replacement);
    }
    if (output.length > maxChars) {
        output = `${output.slice(0, maxChars)}...[truncated]`;
    }
    return output;
}

function redactLine(text: string): string {
    return redactLogText(text, MAX_LINE_CHARS);
}

function serializeData(data: Record<string, unknown> | undefined): string {
    if (!data) return '';
    try {
        const cleaned: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(data)) {
            if (value === undefined) continue;
            if (/token|password|secret|cookie|authorization/i.test(key)) {
                cleaned[key] = '[REDACTED]';
            } else if (value instanceof Error) {
                cleaned[key] = { name: value.name, message: value.message };
            } else {
                cleaned[key] = value;
            }
        }
        if (Object.keys(cleaned).length === 0) return '';
        return ` ${JSON.stringify(cleaned)}`;
    } catch {
        return '';
    }
}

function rotateIfNeeded(filePath: string): void {
    try {
        const info = statSync(filePath);
        if (info.size < MAX_LOG_BYTES) return;
        const prev = filePath.replace(/\.log$/i, '.prev.log');
        renameSync(filePath, prev);
    } catch {
        // 文件尚不存在或并发轮转时忽略，不阻断写入。
    }
}

/**
 * 写入单行持久化调试日志（best-effort，绝不向外抛错影响业务流程）。
 * 日志默认落在 `<DSH_HOME>/dsh-code-review/logs/plugin-debug.log`。
 */
export function debugLog(
    scope: string,
    message: string,
    data?: Record<string, unknown>,
    baseDir?: string,
): void {
    if (!isDebugLogEnabled()) return;
    // 在未显式传入 baseDir 且运行于 node --test 测试进程时，避免测试污染本机真实 ~/.dsh 目录。
    if (!baseDir && process.env['NODE_TEST_CONTEXT'] && !process.env['DSH_HOME']) return;
    try {
        const filePath = debugLogFilePath(baseDir);
        mkdirSync(path.dirname(filePath), { recursive: true });
        rotateIfNeeded(filePath);
        const line = redactLine(
            `[${new Date().toISOString()}] [pid:${String(process.pid)}] [${scope}] ${message}${serializeData(data)}`,
        );
        appendFileSync(filePath, `${line}\n`, 'utf8');
    } catch {
        // 日志落盘失败时静默降级。
    }
}
