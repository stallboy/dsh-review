/**
 * 五阶段强类型审查工具注册层（AC-HARNESS-READ / AC-RUNNER-01 / I17）：
 * - 将宽泛 `runAuditStage` 拆分为 `auditHistoryReview`、`auditScan`、`auditVerify`、`auditPatch` 四个强类型工具，
 *   配合 `publishAuditArtifacts` 与按需全文查阅工具 `queryAuditHistory`；
 * - 业务调用不暴露必填 `runner` 参数（由 Host 自动跨执行器路由与熔断绕开），仅对 `ephemeral` 自检会话受控放行探针 `runner`。
 */

import {
    parseAuditHistoryQueryParams,
    type AuditHistoryQueryParams,
} from '../domain/audit-history.js';
import { AUDIT_TIMEOUT_MS } from './lifecycle.js';
import type { AuditExecutor } from './stage-runner.js';

interface ToolContext {
    agent?: { id?: string; session?: { id?: string; header?: { id?: string } } };
    signal: AbortSignal;
}

interface AuditTool {
    name: string;
    description: string;
    parameters: object;
    output: {
        schema: object;
        render: (args: unknown, value: { json: string }) => Array<{ type: 'text'; text: string }>;
    };
    timeoutMs: number;
    execute(args: Record<string, unknown>, context: ToolContext): Promise<{ json: string }>;
}

export interface AuditToolRegistry {
    register(definition: AuditTool): () => void;
}

/** 五阶段工具所需的最小运行时接口（ReviewApi 结构化满足，消除 audit → api 反向依赖）。 */
export interface AuditStageToolRuntime {
    runAuditHistoryReview(
        sessionId: string,
        task: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown>;
    runAuditScan(
        sessionId: string,
        task: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown>;
    runAuditVerify(
        sessionId: string,
        task: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown>;
    runAuditPatch(
        sessionId: string,
        task: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown>;
    publishAuditStages(
        sessionId: string,
        publication: unknown,
        signal: AbortSignal,
    ): Promise<unknown>;
    queryAuditHistory(sessionId: string, query?: AuditHistoryQueryParams): Promise<unknown>;
}

/** 统一解析阶段工具的对象或 JSON 字符串入参并校验字节上限（供 stage-tools 与 auditor 回环通道共用）。 */
export function parseStageJsonPayload(value: unknown, field: string, maxBytes: number): unknown {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const serialized = JSON.stringify(value);
        if (serialized.length > maxBytes) {
            throw new Error(
                `阶段工具参数 ${field} 超过 ${String(Math.round(maxBytes / 1024))}KB 上限`,
            );
        }
        return value;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed || trimmed.length > maxBytes) {
            throw new Error(`阶段工具参数 ${field} 必须是非空对象或不超过上限的 JSON 字符串`);
        }
        try {
            return JSON.parse(trimmed);
        } catch (error) {
            throw new Error(
                `阶段工具参数 ${field} JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    throw new Error(`阶段工具参数 ${field} 需要有效对象或 JSON 字符串`);
}

function extractOptionalRunner(args: Record<string, unknown>): {
    runner?: AuditExecutor;
    rest: Record<string, unknown>;
} {
    const { runner, ...rest } = args;
    if (typeof runner === 'string' && runner.trim()) {
        return { runner: runner.trim() as AuditExecutor, rest };
    }
    return { rest };
}

const NAVIGATION_POINTER_SCHEMA = {
    type: 'object',
    properties: {
        path: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        symbol: { type: 'string' },
    },
    required: ['path'],
    additionalProperties: false,
};

export function registerAuditStageTools(
    registry: AuditToolRegistry,
    api: AuditStageToolRuntime | ((sessionId: string) => AuditStageToolRuntime | undefined),
): () => void {
    const output = {
        schema: {
            type: 'object',
            properties: { json: { type: 'string' } },
            required: ['json'],
            additionalProperties: false,
        },
        render: (_args: unknown, value: { json: string }) => [
            { type: 'text' as const, text: value.json },
        ],
    };
    const owner = (context: ToolContext) => {
        const sessionId = context.agent?.session?.id ?? context.agent?.session?.header?.id ?? '';
        const runtime = typeof api === 'function' ? api(sessionId) : api;
        if (!runtime) throw new Error('阶段工具需要有效租约绑定的审查会话');
        return { runtime, sessionId };
    };

    const unregister: Array<() => void> = [];
    try {
        unregister.push(
            registry.register({
                name: 'auditHistoryReview',
                description:
                    '阶段 0 历史清理与外部完成项独立复核：先纯代码轻扫 Frontmatter 获取有效不管清单、开放/暂停台账与损坏记录，再仅对 awaiting 外部完成项派发独立子代理核验。',
                parameters: {
                    type: 'object',
                    properties: {
                        scanOnly: {
                            type: 'boolean',
                            description:
                                '仅执行纯代码 Frontmatter 扫描，跳过子代理核验（默认 false）',
                        },
                    },
                    additionalProperties: false,
                },
                output,
                timeoutMs: AUDIT_TIMEOUT_MS,
                async execute(args, context) {
                    const { runtime, sessionId } = owner(context);
                    const { runner, rest } = extractOptionalRunner(args);
                    const result = await runtime.runAuditHistoryReview(
                        sessionId,
                        rest,
                        context.signal,
                        runner,
                    );
                    return { json: JSON.stringify(result) };
                },
            }),
        );

        unregister.push(
            registry.register({
                name: 'auditScan',
                description:
                    '阶段 1 初审扫描：在独立上下文中自主探索仓库并收集可核验的问题线索（Host 自动路由执行器）。',
                parameters: {
                    type: 'object',
                    properties: {
                        taskScope: {
                            type: 'array',
                            items: { type: 'string' },
                            description: '待扫描的仓库相对路径数组（全仓传 ["."]）',
                        },
                        scenarios: {
                            type: 'array',
                            items: { type: 'string' },
                            description: '重点排查的风险维度或业务场景',
                        },
                        questions: {
                            type: 'array',
                            items: { type: 'string' },
                            description: '可选具体排查问题',
                        },
                        constraints: {
                            type: 'array',
                            items: { type: 'string' },
                            description: '可选约束条件（严禁传入历史拒绝理由）',
                        },
                        runner: {
                            type: 'string',
                            enum: ['codex', 'claude', 'claude-code', 'dsh-subagent'],
                            description:
                                '仅限内部自检会话使用的目标执行器探测参数，业务审查请勿传入',
                        },
                    },
                    additionalProperties: false,
                },
                output,
                timeoutMs: AUDIT_TIMEOUT_MS,
                async execute(args, context) {
                    const { runtime, sessionId } = owner(context);
                    const { runner, rest } = extractOptionalRunner(args);
                    const result = await runtime.runAuditScan(
                        sessionId,
                        parseStageJsonPayload(rest, 'task', 128 * 1024),
                        context.signal,
                        runner,
                    );
                    return { json: JSON.stringify(result) };
                },
            }),
        );

        unregister.push(
            registry.register({
                name: 'auditVerify',
                description:
                    '阶段 2 受控中性独立复核：按风险从高到低提交排序后的线索列表，Host 自动跨执行器路由、按模式保序拆批并核验基线源码证据。',
                parameters: {
                    type: 'object',
                    properties: {
                        items: {
                            type: 'array',
                            minItems: 1,
                            items: {
                                type: 'object',
                                properties: {
                                    subjectId: {
                                        type: 'string',
                                        description: '已登记的初审 leadId',
                                    },
                                    question: {
                                        type: 'string',
                                        description:
                                            '简短中性待证问题（≤ 240 字，说清前提与待核行为，不含严重度/修法/断言）',
                                    },
                                    navigation: {
                                        oneOf: [
                                            NAVIGATION_POINTER_SCHEMA,
                                            {
                                                type: 'array',
                                                minItems: 1,
                                                maxItems: 12,
                                                items: NAVIGATION_POINTER_SCHEMA,
                                            },
                                        ],
                                        description: '可选定位链（省略时自动继承线索的 path:line）',
                                    },
                                    requirementIndexes: {
                                        type: 'array',
                                        items: { type: 'integer', minimum: 0 },
                                        description: '可选关联 extraRequirements 非负整数下标数组',
                                    },
                                    isolate: {
                                        type: 'boolean',
                                        description:
                                            '可选高危隔离标记（仅 Host 调度消费，不透传给子代理）',
                                    },
                                },
                                required: ['subjectId', 'question'],
                                additionalProperties: false,
                            },
                        },
                        runner: {
                            type: 'string',
                            enum: ['codex', 'claude', 'claude-code', 'dsh-subagent'],
                            description:
                                '仅限内部自检会话使用的目标执行器探测参数，业务审查请勿传入',
                        },
                    },
                    required: ['items'],
                    additionalProperties: false,
                },
                output,
                timeoutMs: AUDIT_TIMEOUT_MS,
                async execute(args, context) {
                    const { runtime, sessionId } = owner(context);
                    const { runner, rest } = extractOptionalRunner(args);
                    const result = await runtime.runAuditVerify(
                        sessionId,
                        parseStageJsonPayload(rest, 'task', 128 * 1024),
                        context.signal,
                        runner,
                    );
                    return { json: JSON.stringify(result) };
                },
            }),
        );

        unregister.push(
            registry.register({
                name: 'auditPatch',
                description:
                    '阶段 3 方案与补丁生成：提交按风险排序的已确认 repair 问题列表，Host 自动从病历本装配证据、逐条预检路径与门禁并按模式拆批生成补丁。',
                parameters: {
                    type: 'object',
                    properties: {
                        items: {
                            type: 'array',
                            minItems: 1,
                            items: {
                                type: 'object',
                                properties: {
                                    subjectId: { type: 'string' },
                                    auditType: {
                                        type: 'string',
                                        enum: [
                                            'bugfix',
                                            'delete',
                                            'shrink',
                                            'reuse',
                                            'merge',
                                            'split',
                                            'stdlib',
                                            'native',
                                            'yagni',
                                        ],
                                    },
                                    allowedPaths: { type: 'array', items: { type: 'string' } },
                                    acceptance: { type: 'array', items: { type: 'string' } },
                                    gateCommands: { type: 'array', items: { type: 'string' } },
                                    approach: { type: 'string' },
                                    findingId: { type: 'string' },
                                    optionId: { type: 'string' },
                                },
                                required: [
                                    'subjectId',
                                    'auditType',
                                    'allowedPaths',
                                    'gateCommands',
                                ],
                                additionalProperties: false,
                            },
                        },
                    },
                    required: ['items'],
                    additionalProperties: false,
                },
                output,
                timeoutMs: AUDIT_TIMEOUT_MS,
                async execute(args, context) {
                    const { runtime, sessionId } = owner(context);
                    const { runner, rest } = extractOptionalRunner(args);
                    const result = await runtime.runAuditPatch(
                        sessionId,
                        parseStageJsonPayload(rest, 'task', 128 * 1024),
                        context.signal,
                        runner,
                    );
                    return { json: JSON.stringify(result) };
                },
            }),
        );

        unregister.push(
            registry.register({
                name: 'publishAuditArtifacts',
                description:
                    '阶段 4 发布审查产物：按 subjectId 引用已确认发现并撰写多行 Markdown 分析，Host 自动装配证据/补丁与阶段 0 核验结论并校验归档。',
                parameters: {
                    type: 'object',
                    properties: {
                        publication: {
                            oneOf: [
                                { type: 'object', additionalProperties: true },
                                { type: 'string' },
                            ],
                            description:
                                '{ findings: Array<{subjectId, title, priority, kind, auditType?, summary?, rootCause?, repairPlan, module?, tags?, dependsOn?, findingId?}>, coverage: string[], requirements?: string[], history?: string[], reviewedFindings?: Array<{findingId, status, reason?}> }',
                        },
                    },
                    required: ['publication'],
                    additionalProperties: false,
                },
                output,
                timeoutMs: 60_000,
                async execute(args, context) {
                    context.signal.throwIfAborted();
                    const { runtime, sessionId } = owner(context);
                    const result = await runtime.publishAuditStages(
                        sessionId,
                        parseStageJsonPayload(args['publication'], 'publication', 512 * 1024),
                        context.signal,
                    );
                    return { json: JSON.stringify(result) };
                },
            }),
        );

        unregister.push(
            registry.register({
                name: 'queryAuditHistory',
                description:
                    '按需只读分页查询本轮审查范围内的历史问题或单查 findingId 全文（含完整正文与历史修复尝试）。',
                parameters: {
                    type: 'object',
                    properties: {
                        status: {
                            type: 'string',
                            enum: ['open', 'human_takeover', 'rejected', 'closed'],
                            description: '按 4 业务主状态筛选（缺省排除 closed）',
                        },
                        paused: {
                            type: 'boolean',
                            description:
                                '是否处于人工 defer 暂停态（仅 status=open 项可能为 true）',
                        },
                        verification: {
                            type: 'string',
                            enum: ['in_progress', 'awaiting'],
                            description: '按 human_takeover 外部修复核验子态筛选',
                        },
                        hasRejectionHistory: { type: 'boolean' },
                        module: { type: 'string' },
                        pathPrefix: { type: 'string' },
                        findingId: { type: 'string' },
                        limit: { type: 'integer', minimum: 1, maximum: 100 },
                        offset: { type: 'integer', minimum: 0 },
                    },
                    additionalProperties: false,
                },
                output,
                timeoutMs: 60_000,
                async execute(args, context) {
                    context.signal.throwIfAborted();
                    const { runtime, sessionId } = owner(context);
                    const query = parseAuditHistoryQueryParams(args);
                    const result = await runtime.queryAuditHistory(sessionId, query);
                    return { json: JSON.stringify(result) };
                },
            }),
        );

        return () => {
            for (const remove of [...unregister].reverse()) remove();
        };
    } catch (error) {
        for (const remove of unregister.reverse()) remove();
        throw error;
    }
}
