/**
 * 五阶段审查状态机 Schema、输入白名单校验与完整持久态容器（AC-RUNNER-01 / AC-HARNESS-READ / I17 / I18）：
 * - 记录单线索 `LeadRecord.scanExecutor`（替代全局集合，精准判定跨模型独立性）；
 * - 持久化阶段 0 历史清理状态、配额截断项与降级信息，支撑重启收缩发布；
 * - 提供 Just-in-Time `buildActionHint()`，消除总调度提示词里的死线分钟常数背诵。
 */

import { readFile, rm } from 'node:fs/promises';
import {
    normalizeAuditMode,
    type AuditMode,
    type AuditStage as AuditCommandStage,
    type CommandStageEntry,
} from '@dsh-review/protocol';
import type { AuditHistorySnapshot } from '../domain/audit-history.js';
import type { PublishedPatchProposal } from '../domain/issue-publication.js';
import type {
    AuditType,
    IssueEvidence,
    ReviewPriority,
    StageFallbackPolicy,
} from '../domain/types.js';
import { debugLog } from '../runtime/debug-log.js';
import { atomicWriteJson } from '../runtime/settings.js';
import type { AuditTrigger } from '../store/audit-archive.js';
import type { ReviewStore } from '../store/index.js';
import type { SharedCandidateSource } from '../store/shared-facts.js';
import { validSourcePath, type StageSeal } from '../store/stage-artifacts.js';
import type { VcsAdapter } from '../vcs/index.js';
import { AUDIT_TIMEOUT_MS } from './lifecycle.js';
import type { AuditStage } from './prompts.js';
import type { AuditExecutor, ExecuteAuditStage, StageRunRequest } from './stage-runner.js';

export interface LeadRecord {
    leadId: string;
    entry: string;
    path: string;
    line: number;
    precondition: string;
    expected: string;
    impact: string;
    priorityHint?: ReviewPriority;
    /** 产出该线索的初审执行器（AC-RUNNER-01 / I17：按单线索精确判定独立性）。 */
    scanExecutor?: AuditExecutor;
}

export interface VerifiedArtifact {
    path: string;
    summary: string;
}

export interface VerifiedLead {
    subjectId: string;
    verdict: 'confirmed' | 'refuted' | 'insufficient_evidence';
    reason: string;
    evidence: IssueEvidence[];
    artifacts?: VerifiedArtifact[];
    executor: AuditExecutor;
    independenceDegraded?: boolean;
}

export interface VerifiedExternalReview {
    findingId: string;
    verdict: 'confirmed' | 'resolved' | 'unverified';
    reason: string;
    evidence: IssueEvidence[];
    artifacts?: VerifiedArtifact[];
    executor: AuditExecutor;
}

export interface RegisteredProposal {
    subjectId: string;
    findingId?: string;
    proposal: PublishedPatchProposal;
}

export interface AuditStageClock {
    serverNow: string;
    deadlineAt: string;
    remainingMinutes: number;
    shouldWrapUp: boolean;
}

export type BatchStopReason =
    | 'wrap_up'
    | 'patch_cutoff'
    | 'deadline'
    | 'slice_budget'
    | 'history_quota'
    | 'all_runners_unavailable'
    | 'aborted';

export interface PersistedAuditStageState {
    version: 1;
    auditId: string;
    baseRevision: string;
    savedAt: string;
    scanCount: number;
    historyQueryCount: number;
    historyReviewCompleted?: boolean;
    historyReviewTruncated?: boolean;
    historyReviewElapsedMs?: number;
    stageFailures: number;
    taskSeq: number;
    leads: LeadRecord[];
    verified: VerifiedLead[];
    verifiedExternal: VerifiedExternalReview[];
    attemptedExternalVerifications?: string[];
    proposals: Array<{
        subjectId: string;
        findingId?: string;
        patchBytesBase64?: string;
        proposal: Omit<PublishedPatchProposal, 'patchBytes'>;
    }>;
    failedRunners: Array<[AuditExecutor, string]>;
    runnerFailureCounts?: Array<[AuditExecutor, number]>;
    scanExecutors: AuditExecutor[];
    dirtyWorkspaceReason?: string | null;
    stopUnknownReason?: string | null;
    published?: boolean;
    auditMode?: AuditMode;
}

export const STAGE_MAX_TIMEOUT_MS: Readonly<Record<AuditStage, number>> = {
    history_review: 16 * 60_000,
    scan: 40 * 60_000,
    verify: 16 * 60_000,
    patch: 20 * 60_000,
};

export const ECONOMY_BATCH_STAGE_TIMEOUT_MS: Readonly<
    Record<'history_review' | 'verify' | 'patch', number>
> = {
    history_review: 30 * 60_000,
    verify: 30 * 60_000,
    patch: 40 * 60_000,
};

export const VERIFY_BATCH_LIMIT: Readonly<Record<AuditMode, number>> = {
    deep: 3,
    economy: 20,
};

export const PATCH_BATCH_LIMIT: Readonly<Record<AuditMode, number>> = {
    deep: 1,
    economy: 10,
};

export const WRAP_UP_THRESHOLD_MS = 25 * 60_000;
export const PATCH_CUTOFF_MS = 8 * 60_000;
export const VERIFY_QUESTION_MAX_CHARS = 240;
export const HISTORY_REVIEW_BUDGET_RATIO = 0.3;
export const HEADLESS_SLICE_SOFT_LIMIT_MS = 5 * 60_000;

export interface AuditStageObservation {
    stage: AuditStage;
    requestedRunner: AuditExecutor;
    result: Record<string, unknown>;
}

export interface AuditStageSessionOptions {
    auditId: string;
    root: string;
    scope: string;
    baseRevision: string;
    svnUrl?: string;
    trigger: AuditTrigger;
    auditMode?: AuditMode;
    owner: string;
    note: string;
    deadlineAt: string;
    vcs: VcsAdapter;
    store: ReviewStore;
    source?: SharedCandidateSource;
    stageExecutors: readonly string[];
    stageFallbackPolicy?: StageFallbackPolicy;
    hostSubagent?: StageRunRequest['hostSubagent'];
    hasHostSubagent?: () => boolean;
    stateFilePath?: string;
    dshCommand?: string;
    executor?: ExecuteAuditStage;
    /** 仅对 `ephemeral` 节点自检会话开放显式指定目标执行器探针能力（AC-SELF-TEST-01）。 */
    allowExplicitRunner?: boolean;
    /** 标记当前会话经由 Headless / Manual HTTP 回环通道调用，启用单次调用软时间片上限。 */
    isHeadlessChannel?: boolean;
    /** 可选覆盖 Headless 软时间片阈值（毫秒，便于测试与调优）。 */
    headlessSliceSoftLimitMs?: number;
    /** 可选覆盖阶段 0 历史核验总时间配额（毫秒，默认 30% 总预算）。 */
    historyReviewBudgetMs?: number;
    onLog?: (line: string) => void;
    onDebugLog?: (line: string) => void;
    onCommandStage?: (
        stage: AuditCommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ) => void;
    onSeal?: (manifest: StageSeal, issueIds: string[]) => Promise<void>;
    onStageStateChange?: (active: boolean) => Promise<void>;
    onBeforeStage?: (stage: AuditStage, requestedRunner: AuditExecutor) => Promise<void> | void;
    onStageResult?: (observation: AuditStageObservation) => void;
    onStopUnknown?: (reason: string) => void;
}

export interface PreparedPatchSpec {
    subjectId: string;
    verified: VerifiedLead;
    auditType: AuditType;
    allowedPaths: string[];
    existingPaths: string[];
    newPaths: string[];
    gateCommands: string[];
    acceptance: string[];
    requestedFindingId?: string;
    existing: AuditHistorySnapshot['allCandidates'][number] | undefined;
    retiredSet: Set<string>;
    approach?: string;
    suggestedOptionId?: string;
}

export const SCAN_SCHEMA = {
    type: 'object',
    properties: {
        leads: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    leadId: { type: 'string' },
                    entry: { type: 'string' },
                    path: { type: 'string' },
                    line: { type: 'integer' },
                    precondition: { type: 'string' },
                    expected: { type: 'string' },
                    impact: { type: 'string' },
                    priorityHint: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
                },
                required: ['leadId', 'entry', 'path', 'line', 'precondition', 'expected', 'impact'],
            },
        },
        coverage: { type: 'array', items: { type: 'string' } },
        limits: { type: 'array', items: { type: 'string' } },
    },
    required: ['leads', 'coverage', 'limits'],
};

export const ARTIFACT_LIST_SCHEMA = {
    type: 'array',
    items: {
        type: 'object',
        properties: {
            path: { type: 'string' },
            summary: { type: 'string' },
        },
        required: ['path', 'summary'],
    },
};

export const EVIDENCE_LIST_SCHEMA = {
    type: 'array',
    items: {
        type: 'object',
        properties: {
            path: { type: 'string' },
            line: { type: 'integer' },
            excerpt: { type: 'string' },
            reason: { type: 'string' },
        },
        required: ['path', 'line', 'excerpt', 'reason'],
    },
};

export const VERIFY_BATCH_SCHEMA = {
    type: 'object',
    properties: {
        results: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    subjectId: { type: 'string' },
                    verdict: {
                        type: 'string',
                        enum: ['confirmed', 'refuted', 'insufficient_evidence'],
                    },
                    reason: { type: 'string' },
                    evidence: EVIDENCE_LIST_SCHEMA,
                    artifacts: ARTIFACT_LIST_SCHEMA,
                },
                required: ['subjectId', 'verdict', 'reason', 'evidence'],
            },
        },
    },
    required: ['results'],
};

export const HISTORY_REVIEW_SCHEMA = {
    type: 'object',
    properties: {
        results: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    findingId: { type: 'string' },
                    verdict: {
                        type: 'string',
                        enum: ['confirmed', 'resolved', 'refuted', 'insufficient_evidence'],
                    },
                    reason: { type: 'string' },
                    evidence: EVIDENCE_LIST_SCHEMA,
                    artifacts: ARTIFACT_LIST_SCHEMA,
                },
                required: ['findingId', 'verdict', 'reason', 'evidence'],
            },
        },
    },
    required: ['results'],
};

export const PATCH_ITEM_SCHEMA = {
    type: 'object',
    properties: {
        subjectId: { type: 'string' },
        status: { type: 'string', enum: ['ready', 'blocked'] },
        optionId: { type: 'string' },
        title: { type: 'string' },
        patchPath: { type: 'string' },
        summary: { type: 'string' },
        tradeoff: { type: 'string' },
        confidence: { type: 'integer' },
        humanDecisions: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    id: { type: 'string' },
                    question: { type: 'string' },
                    note: { type: 'string' },
                },
                required: ['id', 'question'],
            },
        },
        reason: { type: 'string' },
    },
    required: [
        'subjectId',
        'status',
        'optionId',
        'patchPath',
        'summary',
        'tradeoff',
        'confidence',
        'humanDecisions',
        'reason',
    ],
};

export const PATCH_BATCH_SCHEMA = {
    type: 'object',
    properties: {
        results: {
            type: 'array',
            items: PATCH_ITEM_SCHEMA,
        },
    },
    required: ['results'],
};

export const ALLOWED_VERIFY_ITEM_KEYS = new Set([
    'subjectId',
    'question',
    'navigation',
    'requirementIndexes',
    'isolate',
]);

export const ALLOWED_NAVIGATION_KEYS = new Set(['path', 'line', 'symbol']);

export function asObj(value: unknown, field: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${field} 必须是对象`);
    }
    return value as Record<string, unknown>;
}

export function asStrArray(value: unknown, field: string): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new Error(`${field} 必须是字符串数组`);
    }
    return (value as string[]).map((s) => s.trim()).filter(Boolean);
}

export function parseRequirementIndexes(
    raw: unknown,
    maxLen: number,
    field = 'requirementIndexes',
): number[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
        throw new Error(
            `${field} 必须是整数下标数组（对应 extraRequirements 索引，无额外要求传 []）`,
        );
    }
    const result: number[] = [];
    for (let i = 0; i < raw.length; i += 1) {
        const value = raw[i];
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
            throw new Error(
                `${field}[${String(i)}] 必须是非负整数下标（对应 extraRequirements 索引，禁止传入文本字符串）`,
            );
        }
        if (value < maxLen) result.push(value);
    }
    return result;
}

export interface NavigationPointer {
    path: string;
    line?: number;
    symbol?: string;
}

export function validateNavigationItem(raw: unknown, field: string): NavigationPointer {
    const obj = asObj(raw, field);
    const extraKeys = Object.keys(obj).filter((k) => !ALLOWED_NAVIGATION_KEYS.has(k));
    if (extraKeys.length > 0) {
        throw new Error(`${field} 包含禁止字段（防初审推理泄漏）：${extraKeys.join(', ')}`);
    }
    const file =
        typeof obj['path'] === 'string'
            ? obj['path'].trim().replaceAll('\\', '/').replace(/^\.\//, '')
            : '';
    if (!file || !validSourcePath(file)) {
        throw new Error(`${field}.path 非法：${file}`);
    }
    const line = obj['line'];
    if (line !== undefined && (typeof line !== 'number' || !Number.isInteger(line) || line < 1)) {
        throw new Error(`${field}.line 必须是正整数`);
    }
    const symbol = obj['symbol'];
    if (
        symbol !== undefined &&
        (typeof symbol !== 'string' ||
            symbol.trim().length === 0 ||
            symbol.trim().length > 120 ||
            /\r|\n/.test(symbol))
    ) {
        throw new Error(`${field}.symbol 必须是简短单行符号名`);
    }
    return {
        path: file,
        ...(typeof line === 'number' ? { line } : {}),
        ...(typeof symbol === 'string' ? { symbol: symbol.trim() } : {}),
    };
}

export function validateVerifyNavigation(
    raw: unknown,
    fallback: { path: string; line: number },
): NavigationPointer[] {
    if (raw === undefined) return [fallback];
    if (Array.isArray(raw)) {
        if (raw.length === 0 || raw.length > 12) {
            throw new Error('navigation 数组长度必须在 1–12 之间');
        }
        return raw.map((item, idx) => validateNavigationItem(item, `navigation[${String(idx)}]`));
    }
    return [validateNavigationItem(raw, 'navigation')];
}

export function buildActionHint(
    clock: AuditStageClock,
    stopReason?: BatchStopReason,
    skippedCount = 0,
): string | undefined {
    if (stopReason === 'slice_budget' && skippedCount > 0) {
        return `本轮单次调用时间片已满，已完成前序子批；剩余 ${String(skippedCount)} 项（见 skippedIds）请立即继续发起下一轮调用。`;
    }
    if (stopReason === 'history_quota' && skippedCount > 0) {
        return `阶段 0 历史核验达到时间配额上限，剩余 ${String(skippedCount)} 项已自动记为 unverified，请直接进入 auditScan 全仓初审。`;
    }
    if (stopReason === 'all_runners_unavailable') {
        return '全部可用执行器已熔断或不可用，请基于已完成成果直接调用 publishAuditArtifacts 收口发布并在 coverage 如实说明。';
    }
    if (
        stopReason === 'patch_cutoff' ||
        stopReason === 'deadline' ||
        stopReason === 'wrap_up' ||
        clock.shouldWrapUp
    ) {
        return `距离截止仅剩 ${String(clock.remainingMinutes)} 分钟，已进入收尾窗口：请停止新增扩展，立即整理已确认发现调用 publishAuditArtifacts 交付。`;
    }
    return undefined;
}

export class AuditStageState {
    readonly leads = new Map<string, LeadRecord>();
    readonly verified = new Map<string, VerifiedLead>();
    readonly verifiedExternal = new Map<string, VerifiedExternalReview>();
    readonly attemptedExternalVerifications = new Set<string>();
    readonly proposalsBySubject = new Map<string, RegisteredProposal[]>();
    readonly failedRunners = new Map<AuditExecutor, string>();
    readonly runnerFailureCounts = new Map<AuditExecutor, number>();
    readonly scanExecutors = new Set<AuditExecutor>();
    scanCount = 0;
    historyQueryCount = 0;
    historyReviewCompleted = false;
    historyReviewTruncated = false;
    historyReviewElapsedMs = 0;
    stageFailures = 0;
    taskSeq = 0;
    published = false;
    stopUnknownReason: string | null = null;
    dirtyWorkspaceReason: string | null = null;
    activeWork: string | null = null;
    private readonly stageStatuses = new Map<AuditCommandStage, CommandStageEntry['status']>();
    private readonly stageTouched = new Set<AuditCommandStage>();

    constructor(readonly options: AuditStageSessionOptions) {}

    get auditMode(): AuditMode {
        return normalizeAuditMode(this.options.auditMode);
    }

    get historyReviewBudgetMs(): number {
        if (this.options.historyReviewBudgetMs !== undefined) {
            return Math.max(1, this.options.historyReviewBudgetMs);
        }
        return Math.max(60_000, Math.round(AUDIT_TIMEOUT_MS * HISTORY_REVIEW_BUDGET_RATIO));
    }

    get headlessSliceSoftLimitMs(): number {
        return this.options.headlessSliceSoftLimitMs ?? HEADLESS_SLICE_SOFT_LIMIT_MS;
    }

    buildClock(): AuditStageClock {
        const nowMs = Date.now();
        const deadlineMs = Date.parse(this.options.deadlineAt);
        const remainingMs = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - nowMs) : 0;
        return {
            serverNow: new Date(nowMs).toISOString(),
            deadlineAt: this.options.deadlineAt,
            remainingMinutes: Math.round((remainingMs / 60_000) * 10) / 10,
            shouldWrapUp: remainingMs <= WRAP_UP_THRESHOLD_MS,
        };
    }

    /** 判定本轮已确认发现是否全部落入单执行器自审自核（AC-RUNNER-01 / I17）。 */
    isAllConfirmedIndependenceDegraded(subjectIds?: readonly string[]): boolean {
        const targets = subjectIds
            ? subjectIds
                  .map((id) => this.verified.get(id))
                  .filter((v): v is VerifiedLead => v?.verdict === 'confirmed')
            : [...this.verified.values()].filter((v) => v.verdict === 'confirmed');
        const fromLeads = targets.filter((v) => this.leads.has(v.subjectId));
        if (fromLeads.length === 0) return false;
        return fromLeads.every((v) => {
            if (typeof v.independenceDegraded === 'boolean') return v.independenceDegraded;
            const leadExec = this.leads.get(v.subjectId)?.scanExecutor;
            if (leadExec) return leadExec === v.executor;
            return this.scanExecutors.size > 0 && this.scanExecutors.has(v.executor);
        });
    }

    emitLog(message: string, meta?: Record<string, unknown>): void {
        this.options.onLog?.(`[stage] ${message}`);
        debugLog('audit-stage', message, { auditId: this.options.auditId, ...meta });
    }

    emitDebugLog(line: string): void {
        this.options.onDebugLog?.(line);
    }

    reportStage(
        stage: AuditCommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ): void {
        if (status === 'running' || status === 'completed' || status === 'failed') {
            this.stageTouched.add(stage);
        }
        this.stageStatuses.set(stage, status);
        this.options.onCommandStage?.(stage, status, detail);
    }

    completePrecedingStages(
        target: 'audit_scan' | 'audit_verify' | 'audit_patch' | 'audit_publish',
    ): void {
        const markDoneOrSkipped = (stage: AuditCommandStage, ran: boolean): void => {
            const current = this.stageStatuses.get(stage);
            if (current === 'completed' || current === 'skipped' || current === 'failed') return;
            this.reportStage(stage, ran ? 'completed' : 'skipped');
        };
        markDoneOrSkipped('audit_prepare', true);
        if (target === 'audit_scan') return;
        markDoneOrSkipped('audit_scan', this.stageTouched.has('audit_scan') || this.scanCount > 0);
        if (target === 'audit_verify') return;
        markDoneOrSkipped(
            'audit_verify',
            this.stageTouched.has('audit_verify') ||
                this.verified.size > 0 ||
                this.verifiedExternal.size > 0,
        );
        if (target === 'audit_patch') return;
        markDoneOrSkipped(
            'audit_patch',
            this.stageTouched.has('audit_patch') || this.proposalsBySubject.size > 0,
        );
    }

    static async loadFromDisk(stateFilePath: string): Promise<PersistedAuditStageState | null> {
        let raw: string;
        try {
            raw = await readFile(stateFilePath, 'utf8');
        } catch {
            return null;
        }
        try {
            const parsed = JSON.parse(raw) as Partial<PersistedAuditStageState>;
            if (parsed?.version !== 1 || typeof parsed.auditId !== 'string') return null;
            return parsed as PersistedAuditStageState;
        } catch {
            return null;
        }
    }

    static async clearOnDisk(stateFilePath: string | undefined): Promise<void> {
        if (!stateFilePath) return;
        await rm(stateFilePath, { force: true }).catch(() => undefined);
    }

    async persist(): Promise<void> {
        if (!this.options.stateFilePath) return;
        const proposals: PersistedAuditStageState['proposals'] = [];
        for (const list of this.proposalsBySubject.values()) {
            for (const item of list) {
                const { patchBytes, ...restProposal } = item.proposal;
                proposals.push({
                    subjectId: item.subjectId,
                    ...(item.findingId ? { findingId: item.findingId } : {}),
                    patchBytesBase64: patchBytes.toString('base64'),
                    proposal: restProposal,
                });
            }
        }
        const snapshot: PersistedAuditStageState = {
            version: 1,
            auditId: this.options.auditId,
            baseRevision: this.options.baseRevision,
            savedAt: new Date().toISOString(),
            auditMode: this.auditMode,
            scanCount: this.scanCount,
            historyQueryCount: this.historyQueryCount,
            historyReviewCompleted: this.historyReviewCompleted,
            historyReviewTruncated: this.historyReviewTruncated,
            historyReviewElapsedMs: this.historyReviewElapsedMs,
            stageFailures: this.stageFailures,
            taskSeq: this.taskSeq,
            leads: [...this.leads.values()],
            verified: [...this.verified.values()],
            verifiedExternal: [...this.verifiedExternal.values()],
            attemptedExternalVerifications: [...this.attemptedExternalVerifications.values()],
            proposals,
            failedRunners: [...this.failedRunners.entries()],
            runnerFailureCounts: [...this.runnerFailureCounts.entries()],
            scanExecutors: [...this.scanExecutors.values()],
            dirtyWorkspaceReason: this.dirtyWorkspaceReason,
            stopUnknownReason: this.stopUnknownReason,
            published: this.published,
        };
        try {
            await atomicWriteJson(this.options.stateFilePath, snapshot);
        } catch (error) {
            this.emitLog(
                `阶段持久态写盘失败（已保留内存态）：${error instanceof Error ? error.message : String(error)}`,
                { stateFilePath: this.options.stateFilePath },
            );
        }
    }

    async restoreFromDisk(): Promise<boolean> {
        if (!this.options.stateFilePath) return false;
        const saved = await AuditStageState.loadFromDisk(this.options.stateFilePath);
        if (
            !saved ||
            saved.auditId !== this.options.auditId ||
            saved.baseRevision !== this.options.baseRevision
        ) {
            return false;
        }
        this.scanCount = saved.scanCount;
        this.historyQueryCount = saved.historyQueryCount;
        this.historyReviewCompleted = Boolean(saved.historyReviewCompleted);
        this.historyReviewTruncated = Boolean(saved.historyReviewTruncated);
        this.historyReviewElapsedMs =
            typeof saved.historyReviewElapsedMs === 'number' &&
            Number.isFinite(saved.historyReviewElapsedMs) &&
            saved.historyReviewElapsedMs >= 0
                ? saved.historyReviewElapsedMs
                : 0;
        this.stageFailures = saved.stageFailures;
        this.taskSeq = saved.taskSeq;
        this.published = Boolean(saved.published);
        this.dirtyWorkspaceReason = saved.dirtyWorkspaceReason ?? null;
        this.stopUnknownReason = saved.stopUnknownReason ?? null;

        this.leads.clear();
        for (const lead of saved.leads ?? []) this.leads.set(lead.leadId, lead);
        this.verified.clear();
        for (const item of saved.verified ?? []) this.verified.set(item.subjectId, item);
        this.verifiedExternal.clear();
        for (const ext of saved.verifiedExternal ?? []) {
            this.verifiedExternal.set(ext.findingId, ext);
        }
        this.attemptedExternalVerifications.clear();
        for (const fid of saved.attemptedExternalVerifications ?? []) {
            this.attemptedExternalVerifications.add(fid);
        }
        this.proposalsBySubject.clear();
        for (const item of saved.proposals ?? []) {
            const list = this.proposalsBySubject.get(item.subjectId) ?? [];
            list.push({
                subjectId: item.subjectId,
                ...(item.findingId ? { findingId: item.findingId } : {}),
                proposal: {
                    ...item.proposal,
                    patchBytes: item.patchBytesBase64
                        ? Buffer.from(item.patchBytesBase64, 'base64')
                        : Buffer.from(item.proposal.patchText, 'utf8'),
                },
            });
            this.proposalsBySubject.set(item.subjectId, list);
        }
        this.failedRunners.clear();
        for (const [runner, reason] of saved.failedRunners ?? []) {
            this.failedRunners.set(runner, reason);
        }
        this.runnerFailureCounts.clear();
        for (const [runner, count] of saved.runnerFailureCounts ?? []) {
            this.runnerFailureCounts.set(runner, count);
        }
        this.scanExecutors.clear();
        for (const exec of saved.scanExecutors ?? []) this.scanExecutors.add(exec);
        return true;
    }
}
