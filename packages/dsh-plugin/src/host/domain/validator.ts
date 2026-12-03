import { performance } from 'node:perf_hooks';
import { runShell, tailLines } from '../runtime/shell.js';
import type { GateCheckResult } from './types.js';

export interface GateOptions {
    cwd: string;
    timeoutMs: number;
    log?: (line: string) => void;
    onLine?: (line: string, stream: 'stdout' | 'stderr', command: string) => void;
    signal?: AbortSignal;
    run?: typeof runShell;
}

export type GateCheckExecutionResult = GateCheckResult & {
    /** 仅在明确无法确认后代进程树已完全退出时置 false，供批准编排进入 RECOVERY_REQUIRED。 */
    processTreeStopped?: boolean;
};

const MAX_TAIL_LINES = 120;
const MAX_FAILURE_LOG_LINES = 30;

/** 获批修复阶段顺序执行所选方案的全部 gate_checks，空门禁列表直接拦截；日志采用滚动尾缓冲保留真实末尾 120 行。 */
export async function runGateChecks(
    commands: string[],
    options: GateOptions,
): Promise<GateCheckExecutionResult[]> {
    if (commands.length === 0 || commands.some((cmd) => !cmd.trim())) {
        throw new Error('gate_checks 必须至少包含一条非空门禁命令，禁止空门禁直接放行');
    }
    const results: GateCheckExecutionResult[] = [];
    for (const command of commands) {
        options.log?.(`[门禁] 执行：${command}`);
        const startedAt = performance.now();
        // 滚动尾缓冲：大输出（>8 MiB）时不靠静态截断，始终保留真实末尾 120 行用于失败诊断。
        const ring: string[] = [];
        const pushTailLine = (line: string): void => {
            ring.push(line);
            if (ring.length > MAX_TAIL_LINES * 2) {
                ring.splice(0, ring.length - MAX_TAIL_LINES);
            }
        };
        const result = await (options.run ?? runShell)(command, {
            cwd: options.cwd,
            timeoutMs: options.timeoutMs,
            captureStdout: false,
            onLine: (line, stream) => {
                pushTailLine(line);
                options.onLine?.(line, stream, command);
            },
            ...(options.signal ? { signal: options.signal } : {}),
        });
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const treeStopped = result.processTreeStopped !== false;
        const passed =
            result.code === 0 &&
            !result.timedOut &&
            !result.aborted &&
            !result.error &&
            treeStopped;
        const fallbackOutput = [result.stdout, result.stderr].filter(Boolean).join('\n');
        const tailText =
            ring.length > 0
                ? [
                      ...ring.slice(-MAX_TAIL_LINES),
                      ...(!treeStopped ? ['[门禁进程树未确认完全退出]'] : []),
                  ].join('\n')
                : tailLines(
                      [fallbackOutput, ...(!treeStopped ? ['[门禁进程树未确认完全退出]'] : [])]
                          .filter(Boolean)
                          .join('\n'),
                      MAX_TAIL_LINES,
                  );
        results.push({
            command,
            exitCode: result.timedOut ? null : result.code,
            passed,
            timedOut: result.timedOut,
            durationMs,
            outputTail: tailText,
            ...(!treeStopped ? { processTreeStopped: false } : {}),
        });
        options.log?.(
            `[门禁] ${passed ? '通过' : '失败'}（exit=${String(result.code)}，${String(durationMs)}ms）：${command}`,
        );
        if (!passed && tailText && options.log) {
            const outputLines = tailText.split(/\r?\n/).filter((line) => line.length > 0);
            const excerpt = outputLines.slice(-MAX_FAILURE_LOG_LINES);
            if (outputLines.length > MAX_FAILURE_LOG_LINES) {
                options.log(
                    `[门禁] 失败输出末尾（显示最后 ${String(excerpt.length)} / ${String(outputLines.length)} 行）：`,
                );
            }
            for (const line of excerpt) {
                options.log(`  | ${line}`);
            }
        }
        if (result.aborted || !treeStopped) break;
    }
    return results;
}
