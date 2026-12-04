/**
 * 门禁失败输出提炼与结构化失败结果提取工具。
 */

import type { GateCheckResult } from './domain.js';

const GATE_NOISE_LINE_RE =
    /^(?:npm\s+(?:error|err!)\s*$|npm\s+(?:error|err!)\s+(?:To see a list of scripts|A complete log of this run|code\s+|path\s+|errno\s+|location\s+|workspace\s+|\s*npm run\b)|\s*at\s+\S+)/i;

const GATE_HIGH_SIGNAL_LINE_RE =
    /(?:Missing script:|error TS\d+:|AssertionError|TypeError:|ReferenceError:|SyntaxError:|RangeError:|not ok\b|✖|FAIL\b|Error:|npm\s+error\b)/i;

/**
 * 从门禁输出尾部提炼单行核心错误摘要，用于 repair_attempts[].evidence 与前端精简提示，
 * 避免向用户暴露冗长堆栈同时一眼说清失败原因。
 */
export function summarizeGateFailureOutput(
    outputTail: string | undefined,
    maxLength = 140,
): string {
    if (!outputTail) return '';
    const lines = outputTail
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    if (lines.length === 0) return '';
    const meaningful = lines.filter((line) => !GATE_NOISE_LINE_RE.test(line));
    const pool = meaningful.length > 0 ? meaningful : lines;
    const missingScript = pool.find((line) => /Missing script:/i.test(line));
    const picked =
        missingScript ??
        pool.find((line) => GATE_HIGH_SIGNAL_LINE_RE.test(line)) ??
        pool[pool.length - 1] ??
        '';
    if (!picked) return '';
    return picked.length > maxLength ? `${picked.slice(0, Math.max(1, maxLength - 1))}…` : picked;
}

/** 从命令结果 outcome 中安全提取失败的门禁执行项，供前端精简展示。 */
export function extractFailedGateResults(outcome: unknown): GateCheckResult[] {
    if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return [];
    const raw = (outcome as Record<string, unknown>)['gateResults'];
    if (!Array.isArray(raw)) return [];
    const failed: GateCheckResult[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (entry['passed'] === true) continue;
        if (typeof entry['command'] !== 'string' || !entry['command'].trim()) continue;
        failed.push({
            command: entry['command'],
            exitCode: typeof entry['exitCode'] === 'number' ? entry['exitCode'] : null,
            passed: false,
            timedOut: entry['timedOut'] === true,
            durationMs: typeof entry['durationMs'] === 'number' ? entry['durationMs'] : 0,
            ...(typeof entry['outputTail'] === 'string' && entry['outputTail'].trim()
                ? { outputTail: entry['outputTail'] }
                : {}),
        });
    }
    return failed;
}
