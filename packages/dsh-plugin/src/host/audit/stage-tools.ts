import {
    parseAuditHistoryQueryParams,
    type AuditHistoryQueryParams,
} from '../domain/audit-history.js';
import { AUDIT_TIMEOUT_MS } from './lifecycle.js';
import type { AuditStage } from './prompts.js';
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

/** 阶段工具所需的最小运行时接口（ReviewApi 结构化满足，消除 audit → api 反向依赖）。 */
export interface AuditStageToolRuntime {
    runAuditStage(
        sessionId: string,
        stage: AuditStage,
        runner: AuditExecutor,
        task: unknown,
        signal: AbortSignal,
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
    const run = registry.register({
        name: 'runAuditStage',
        description:
            '在当前审查租约运行初审(scan)、独立复核(verify)或补丁方案(patch)阶段。task 直接传结构化对象（亦兼容 JSON 字符串）。',
        parameters: {
            type: 'object',
            properties: {
                stage: { type: 'string', enum: ['scan', 'verify', 'patch'] },
                runner: {
                    type: 'string',
                    enum: ['codex', 'claude', 'claude-code', 'dsh-subagent'],
                },
                task: {
                    oneOf: [{ type: 'object', additionalProperties: true }, { type: 'string' }],
                    description:
                        '按 stage 传入结构化字段：scan={taskScope:string[], scenarios:string[], questions?:string[], constraints?:string[]}；verify={subjectId:string, scenario?:string, navigation?:{path:string,line?:number,symbol?:string}, expectationIndexes?:number[]}（或批量 items：重度模式 1..3，经济模式 1..20）；patch={subjectId:string, auditType:string, allowedPaths:string[], acceptance:string[], gateCommands:string[], optionId?:string, approach?:string, findingId?:string}（经济模式支持批量 items:[1..10]，与单条互斥）。',
                },
            },
            required: ['stage', 'runner', 'task'],
            additionalProperties: false,
        },
        output,
        timeoutMs: AUDIT_TIMEOUT_MS,
        async execute(args, context) {
            const { runtime, sessionId } = owner(context);
            const result = await runtime.runAuditStage(
                sessionId,
                args['stage'] as AuditStage,
                args['runner'] as AuditExecutor,
                parseStageJsonPayload(args['task'], 'task', 128 * 1024),
                context.signal,
            );
            return { json: JSON.stringify(result) };
        },
    });
    const unregister = [run];
    try {
        unregister.push(
            registry.register({
                name: 'publishAuditArtifacts',
                description:
                    '发布已核验的正式问题记录与本轮索引，供 Host 校验收尾。publication 直接传结构化对象（亦兼容 JSON 字符串）。',
                parameters: {
                    type: 'object',
                    properties: {
                        publication: {
                            oneOf: [
                                { type: 'object', additionalProperties: true },
                                { type: 'string' },
                            ],
                            description:
                                '{ findings: Array<{subjectId, title, priority, kind, repairPlan, ...}>, coverage: string[], requirements?: string[], history?: string[], reviewedFindings?: Array<{findingId, status, reason?}> }',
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
                    '只读分页查询本轮审查范围内的历史问题、人工处置与历史拒绝记忆（返回结构化信封；单查 findingId 返回全文）。',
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
