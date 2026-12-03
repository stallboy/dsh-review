/**
 * 分阶段审查执行器与多执行器降级策略（SPEC §5.4）：
 * - 支持外部专业执行器（codex / claude）优先调用以增强多模型分工；
 * - 遵循「软引导 + Host 强还原」策略，不在子阶段施加硬写拦截沙箱；
 * - 外部执行器不可用、未配置、鉴权失败或启动失败时，优雅降级为本 Harness 独立子代理（dsh-subagent）。
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AuditStage } from './audit-prompts.js';
import { debugLog } from './runtime/debug-log.js';
import { DshEventStreamParser, parseJsonPayload } from './dsh-stream.js';
import { splitCommandLine } from './runtime/runner.js';
import { commandExists, runProcess } from './runtime/shell.js';
import type { StageFallbackPolicy } from './domain/types.js';

export type AuditExecutor = 'codex' | 'claude' | 'claude-code' | 'dsh-subagent';

export interface ExecutorProbeStatus {
    name: string;
    status: 'available' | 'unavailable' | 'degraded';
    reason?: string;
}

export interface StageRunRequest {
    stage: AuditStage;
    runner: AuditExecutor;
    cwd: string;
    artifactDir?: string;
    prompt: string;
    schema: Record<string, unknown>;
    timeoutMs: number;
    signal: AbortSignal;
    dshCommand?: string;
    /** 外部执行器降级策略：on_failure（失败后降级，默认）/ direct（直接降级）/ never（禁止降级）。 */
    fallbackPolicy?: StageFallbackPolicy;
    /** DSH 桌面宿主注入的进程内独立子会话执行器（仅策略允许降级或 direct 时调用）。 */
    hostSubagent?: (request: StageRunRequest) => Promise<StageRunOutcome>;
    onLog?: (line: string) => void;
    /** 外部执行器失败准备降级至 dsh-subagent 前的前置钩子，用于核验基线未漂移并还原脏工作区。 */
    beforeFallback?: () => Promise<void>;
}

export interface StageRunOutcome {
    ok: boolean;
    output?: unknown;
    executorUsed?: AuditExecutor;
    degradedFrom?: AuditExecutor;
    degradedReason?: 'auth' | 'unavailable' | 'timeout' | 'aborted' | 'invalid_output' | 'failed';
    diagnostic?: string;
    reason?: 'auth' | 'unavailable' | 'timeout' | 'aborted' | 'invalid_output' | 'failed';
}

export type ExecuteAuditStage = (request: StageRunRequest) => Promise<StageRunOutcome>;

export class AuditStopUnknown extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AuditStopUnknown';
    }
}

export function normalizeExecutorName(raw: string): AuditExecutor {
    const lower = raw.trim().toLowerCase();
    if (lower === 'codex') return 'codex';
    if (lower === 'claude' || lower === 'claude-code') return 'claude';
    return 'dsh-subagent';
}

export interface ProbeStageExecutorOptions {
    hasHostSubagent?: boolean;
    fallbackPolicy?: StageFallbackPolicy;
}

/** 探测已配置的外部专业执行器与本 Harness 子代理的实时可用状态（诚实探测，不再对不可用入口虚假承诺）。 */
export function probeStageExecutors(
    configured: readonly string[],
    dshCommand = '',
    options: ProbeStageExecutorOptions = {},
): {
    executors: ExecutorProbeStatus[];
    availableRunners: AuditExecutor[];
} {
    const policy = options.fallbackPolicy ?? 'on_failure';
    const executors: ExecutorProbeStatus[] = [];
    const availableRunners: AuditExecutor[] = [];
    const seen = new Set<string>();

    for (const raw of configured) {
        const name = normalizeExecutorName(raw);
        if (name === 'dsh-subagent' || seen.has(name)) continue;
        seen.add(name);
        if (policy === 'direct') {
            executors.push({
                name,
                status: 'unavailable',
                reason: '节点配置为直接降级模式（stageFallbackPolicy=direct），跳过外部执行器',
            });
            continue;
        }
        const bin = name === 'codex' ? 'codex' : 'claude';
        if (commandExists(bin)) {
            executors.push({ name, status: 'available' });
            availableRunners.push(name);
        } else {
            executors.push({
                name,
                status: 'unavailable',
                reason:
                    policy === 'never'
                        ? `未检测到 ${bin} 可执行文件（节点策略禁止自动降级）`
                        : `未检测到 ${bin} 可执行文件，失败时将按策略尝试降级`,
            });
        }
    }

    const dshBin = splitCommandLine(dshCommand.trim())[0] || 'dsh';
    const cliAvailable = commandExists(dshBin);
    const hostAvailable = options.hasHostSubagent === true;

    if (policy === 'never') {
        executors.push({
            name: 'dsh-subagent',
            status: 'unavailable',
            reason: '节点配置禁止降级为本 Harness 子代理（stageFallbackPolicy=never）',
        });
    } else if (cliAvailable || hostAvailable) {
        executors.push({
            name: 'dsh-subagent',
            status: 'available',
            ...(hostAvailable && !cliAvailable
                ? { reason: '通过 DSH 桌面宿主内建子会话提供' }
                : {}),
        });
        availableRunners.push('dsh-subagent');
    } else {
        executors.push({
            name: 'dsh-subagent',
            status: 'unavailable',
            reason: `未在 PATH 检测到 ${dshBin} 且当前无可用桌面宿主子会话入口`,
        });
    }

    return { executors, availableRunners };
}

const BANNER_LINE_PATTERN =
    /^(?:-{3,}|={3,}|OpenAI Codex\b|workdir:|model:|provider:|approval:|sandbox:|reasoning\b|session id:)/i;
const ERROR_SIGNAL_PATTERN =
    /\b(?:error|failed|fatal|timeout|timed out|unauthorized|forbidden|denied|exception|panic|401|403|429|5\d\d)\b|失败|超时|拒绝|错误/i;
const AUTH_FAILURE_PATTERN =
    /\b(?:401|403|unauthorized|unauthenticated|forbidden)\b|(?:invalid|missing|expired|revoked|no)[_ -]?(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|bearer[_ -]?token|token|credential)s?|authentication[_ -]?(?:error|failed|required)|not[_ -]?logged[_ -]?in|please[_ -]?log[_ -]?in|login[_ -]?required|\bapi[_ -]?key\b|\bcredentials?\b|permission[_ -]?denied|认证失败|鉴权失败|未登录|无效的?\s*(?:api\s*key|令牌|凭证)/i;

/** 精准识别鉴权失败，避免把 429 限额或用量统计中的 inputTokens/outputTokens 误判为鉴权不可用。 */
export function isExternalAuthFailure(summary: string, stderr: string): boolean {
    const text = `${summary}\n${stderr}`;
    return AUTH_FAILURE_PATTERN.test(text);
}

/**
 * 将标准 JSON Schema 递归转换为 OpenAI / Codex strict structured outputs 兼容格式：
 * - 所有 object 节点补齐 additionalProperties: false；
 * - 所有 properties 键均列入 required，原非必填键包装为可空 anyOf: [schema, { type: 'null' }]。
 */
export function toCodexStrictSchema(schema: Record<string, unknown>): Record<string, unknown> {
    const transform = (node: unknown): unknown => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
        const src = node as Record<string, unknown>;
        const out: Record<string, unknown> = { ...src };

        if (
            src['type'] === 'object' &&
            src['properties'] &&
            typeof src['properties'] === 'object' &&
            !Array.isArray(src['properties'])
        ) {
            const rawProps = src['properties'] as Record<string, unknown>;
            const requiredSet = new Set(
                Array.isArray(src['required'])
                    ? (src['required'] as unknown[]).filter(
                          (k): k is string => typeof k === 'string',
                      )
                    : [],
            );
            const nextProps: Record<string, unknown> = {};
            const allKeys = Object.keys(rawProps);
            for (const key of allKeys) {
                const transformedProp = transform(rawProps[key]);
                if (requiredSet.has(key)) {
                    nextProps[key] = transformedProp;
                } else {
                    nextProps[key] = { anyOf: [transformedProp, { type: 'null' }] };
                }
            }
            out['properties'] = nextProps;
            out['required'] = allKeys;
            out['additionalProperties'] = false;
        } else if (src['type'] === 'object') {
            out['additionalProperties'] = false;
        }

        if (src['items'] !== undefined) {
            out['items'] = transform(src['items']);
        }
        for (const comb of ['anyOf', 'oneOf', 'allOf'] as const) {
            if (Array.isArray(src[comb])) {
                out[comb] = (src[comb] as unknown[]).map(transform);
            }
        }
        return out;
    };
    return transform(schema) as Record<string, unknown>;
}

/** 提取外部执行器失败的尾部有效诊断，过滤前置启动 banner 并保留末尾关键报错信息。 */
export function extractFailureDiagnostic(
    stdoutLines: readonly string[],
    stderr: string,
    maxChars = 600,
): string {
    const rawLines = [...stderr.split(/\r?\n/), ...stdoutLines]
        .map((line) => line.trim())
        .filter(Boolean);
    const meaningful = rawLines.filter((line) => !BANNER_LINE_PATTERN.test(line));
    const errorLines = meaningful.filter((line) => ERROR_SIGNAL_PATTERN.test(line));
    const source =
        errorLines.length > 0
            ? errorLines.slice(-8)
            : meaningful.length > 0
              ? meaningful.slice(-8)
              : rawLines.slice(-8);
    const joined = source.join('\n').trim();
    if (joined.length <= maxChars) return joined;
    return `…${joined.slice(-maxChars)}`;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function runExternalExecutor(
    executor: 'codex' | 'claude',
    request: StageRunRequest,
): Promise<StageRunOutcome> {
    const bin = executor === 'codex' ? 'codex' : 'claude';
    if (!commandExists(bin)) {
        return { ok: false, reason: 'unavailable', diagnostic: `未安装外部执行器 ${bin}` };
    }

    const tempDir = await mkdtemp(path.join(tmpdir(), `dcr-stage-${executor}-`));
    try {
        const schemaPath = path.join(tempDir, 'schema.json');
        const outputPath = path.join(tempDir, 'output.json');
        await writeFile(
            schemaPath,
            JSON.stringify(
                executor === 'codex' ? toCodexStrictSchema(request.schema) : request.schema,
                null,
                2,
            ),
            'utf8',
        );

        const args =
            executor === 'codex'
                ? ['exec', '--output-schema', schemaPath, '-o', outputPath, '-']
                : [
                      '-p',
                      '--output-format',
                      'json',
                      '--json-schema',
                      JSON.stringify(request.schema),
                  ];

        const streamParser = new DshEventStreamParser();
        const stdoutTail: string[] = [];
        const result = await runProcess(bin, args, {
            cwd: request.cwd,
            input: request.prompt,
            timeoutMs: request.timeoutMs,
            signal: request.signal,
            maxBytes: 256 * 1024,
            captureStdout: false,
            killTreeOnExit: true,
            onLine: (line, stream) => {
                if (stream === 'stderr') {
                    request.onLog?.(`[${executor}:stderr] ${line.slice(0, 400)}`);
                    return;
                }
                if (stdoutTail.length >= 200) stdoutTail.shift();
                stdoutTail.push(line);
                if (executor === 'claude') streamParser.feedLine(line);
                request.onLog?.(`[${executor}] ${line.slice(0, 400)}`);
            },
        });

        if (result.processTreeStopped === false) {
            throw new AuditStopUnknown(`${executor} 阶段退出后无法确认后代进程树已停止`);
        }
        if (result.aborted)
            return { ok: false, reason: 'aborted', diagnostic: `${executor} 阶段已取消` };
        if (result.timedOut)
            return { ok: false, reason: 'timeout', diagnostic: `${executor} 阶段超时` };

        if (result.code !== 0) {
            const summary = extractFailureDiagnostic(stdoutTail, result.stderr, 600);
            debugLog('audit-stage-runner', '外部执行器非零退出', {
                executor,
                stage: request.stage,
                code: result.code,
                diagnostic: summary,
                stderrTail: result.stderr.trim().slice(-2000),
                stdoutTail: stdoutTail.slice(-20).join('\n').slice(-2000),
            });
            if (isExternalAuthFailure(summary, result.stderr)) {
                return {
                    ok: false,
                    reason: 'auth',
                    diagnostic: `${executor} 鉴权不可用：${summary}`,
                };
            }
            return {
                ok: false,
                reason: 'failed',
                diagnostic: `${executor} 退出码 ${String(result.code)}：${summary}`,
            };
        }

        let parsed: unknown;
        if (executor === 'codex') {
            const fromFile = await readFile(outputPath, 'utf8').catch(() => '');
            const fileParsed = parseJsonPayload(fromFile);
            parsed = isJsonObject(fileParsed)
                ? fileParsed
                : parseJsonPayload(stdoutTail.join('\n'));
        } else {
            parsed = streamParser.extractJsonOutput();
        }
        if (!isJsonObject(parsed)) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `${executor} 未输出合法结构化 JSON 对象`,
            };
        }
        return { ok: true, output: parsed, executorUsed: executor };
    } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

async function runNativeHarnessSubagent(request: StageRunRequest): Promise<StageRunOutcome> {
    const tokens = splitCommandLine(request.dshCommand?.trim() || 'dsh');
    const bin = tokens[0] ?? 'dsh';
    if (!commandExists(bin)) {
        if (request.hostSubagent) {
            request.onLog?.('[dsh-subagent] 通过 DSH 桌面宿主内建独立子会话执行当前阶段');
            const hostRes = await request.hostSubagent({ ...request, runner: 'dsh-subagent' });
            return hostRes.ok
                ? { ...hostRes, executorUsed: hostRes.executorUsed ?? 'dsh-subagent' }
                : hostRes;
        }
        return {
            ok: false,
            reason: 'unavailable',
            diagnostic: `未检测到本 Harness 子代理入口：${bin}（且无可用桌面宿主子会话）`,
        };
    }
    const promptWithSchema = [
        request.prompt,
        '',
        '## 输出 JSON Schema（必须严格满足并输出合法 JSON）',
        '```json',
        JSON.stringify(request.schema, null, 2),
        '```',
    ].join('\n');

    const streamParser = new DshEventStreamParser();
    const stdoutTail: string[] = [];
    const args = [...tokens.slice(1), '--profile', 'headless', '--json', '-'];
    const result = await runProcess(bin, args, {
        cwd: request.cwd,
        input: promptWithSchema,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        maxBytes: 256 * 1024,
        captureStdout: false,
        killTreeOnExit: true,
        onLine: (line, stream) => {
            if (stream === 'stderr') {
                request.onLog?.(`[dsh-subagent:stderr] ${line.slice(0, 400)}`);
                return;
            }
            if (stdoutTail.length >= 200) stdoutTail.shift();
            stdoutTail.push(line);
            streamParser.feedLine(line);
            request.onLog?.(`[dsh-subagent] ${line.slice(0, 400)}`);
        },
    });

    if (result.processTreeStopped === false) {
        throw new AuditStopUnknown('dsh-subagent 阶段退出后无法确认后代进程树已停止');
    }
    if (result.aborted) return { ok: false, reason: 'aborted', diagnostic: '子代理阶段已取消' };
    if (result.timedOut) return { ok: false, reason: 'timeout', diagnostic: '子代理阶段超时' };
    if (result.code !== 0) {
        const summary = extractFailureDiagnostic(stdoutTail, result.stderr, 600);
        debugLog('audit-stage-runner', 'dsh-subagent 非零退出', {
            stage: request.stage,
            code: result.code,
            diagnostic: summary,
        });
        return {
            ok: false,
            reason: 'failed',
            diagnostic: `dsh-subagent 退出码 ${String(result.code)}：${summary}`,
        };
    }
    const parsed = streamParser.extractJsonOutput();
    if (!isJsonObject(parsed)) {
        return {
            ok: false,
            reason: 'invalid_output',
            diagnostic: 'dsh-subagent 未输出合法结构化 JSON 对象',
        };
    }
    return { ok: true, output: parsed, executorUsed: 'dsh-subagent' };
}

/**
 * 默认分阶段执行器（AC-RUNNER-01 / SPEC §5.4）：
 * 按 stageFallbackPolicy 控制外部执行器与本 Harness 子代理的协作策略：
 * - on_failure（默认）：优先外部执行器，仅失败/不可用时还原工作区并降级至本 Harness 子代理；
 * - direct：跳过外部 CLI，直接使用本 Harness 子代理；
 * - never：严禁自动降级至本 Harness 子代理，外部失败直接返回完整诊断。
 */
export async function executeAuditCli(request: StageRunRequest): Promise<StageRunOutcome> {
    const normalized = normalizeExecutorName(request.runner);
    const policy = request.fallbackPolicy ?? 'on_failure';

    if (policy === 'direct') {
        const directResult = await runNativeHarnessSubagent({
            ...request,
            runner: 'dsh-subagent',
        });
        return normalized !== 'dsh-subagent'
            ? { ...directResult, degradedFrom: normalized }
            : directResult;
    }

    if (normalized === 'dsh-subagent') {
        if (policy === 'never') {
            return {
                ok: false,
                reason: 'unavailable',
                diagnostic:
                    '当前节点策略禁止降级使用本 Harness 子代理（stageFallbackPolicy=never）',
            };
        }
        return runNativeHarnessSubagent(request);
    }

    const externalKind: 'codex' | 'claude' = normalized === 'claude-code' ? 'claude' : normalized;
    const primary = await runExternalExecutor(externalKind, request);
    if (primary.ok || primary.reason === 'aborted' || primary.reason === 'timeout') {
        return primary;
    }

    if (policy === 'never') {
        return {
            ...primary,
            diagnostic: `${primary.diagnostic ?? primary.reason ?? '外部执行器失败'}（节点策略 stageFallbackPolicy=never，已禁止自动降级）`,
        };
    }

    // 外部专业执行器不可用 / 鉴权失败 / 异常时，先完成基线核验与工作区还原，再按策略降级至本 Harness 独立子代理。
    request.onLog?.(
        `[降级] 外部执行器 ${normalized} 不可用（${primary.diagnostic ?? primary.reason ?? 'unknown'}），降级使用本 Harness 独立子代理`,
    );
    await request.beforeFallback?.();
    const fallback = await runNativeHarnessSubagent({ ...request, runner: 'dsh-subagent' });
    return {
        ...fallback,
        degradedFrom: normalized,
        ...(primary.reason ? { degradedReason: primary.reason } : {}),
        diagnostic: fallback.ok
            ? `由 ${normalized} 自动降级至 dsh-subagent 完成（原原因：${primary.diagnostic ?? primary.reason ?? 'unavailable'}）`
            : `外部执行器 ${normalized} 失败（${primary.diagnostic ?? ''}），且降级 dsh-subagent 失败（${fallback.diagnostic ?? ''}）`,
    };
}
