/**
 * 分阶段审查状态机（scan → verify → patch → publish）：
 * - patch 阶段派发注入既有问题身份/optionIds/currentPatches/guard，并在登记前校验 optionId（畸形输出不占死 2 方案名额）；
 * - verify 阶段强制白名单校验任务入参，阻断初审推理、分级或修复建议透传；
 * - 外部专业执行器可用时优先调起，不可用时优雅降级为本 Harness 独立子代理（dsh-subagent）；
 * - I18：每个子阶段交接前强制还原所有非 .ai-review/ 业务改动、清空 .tmp/ 并核验工作区干净。
 */

import { lstat, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { normalizeAuditMode, type AuditMode } from '@dsh-review/protocol';
import { auditFiles } from './audit-files.js';
import { AuditArchive, scopeCovers, type AuditTrigger } from './audit-archive.js';
import {
    loadAuditHistory,
    parseAuditHistoryQueryParams,
    queryAuditHistoryEnvelope,
    type AuditHistoryQueryParams,
    type AuditHistorySnapshot,
} from './audit-history.js';
import { renderAuditTemplate, type AuditStage } from './audit-prompts.js';
import {
    cleanAuditRootFiles,
    compatibleAuditBase,
    createArtifactDirectory,
    oneLine,
    publishStageArtifacts,
    validSourcePath,
    withinScope,
    type StageSeal,
} from './audit-stage-artifacts.js';
import {
    AuditStopUnknown,
    executeAuditCli,
    normalizeExecutorName,
    probeStageExecutors,
    type AuditExecutor,
    type ExecuteAuditStage,
    type StageRunRequest,
} from './audit-stage-runner.js';
import { debugLog } from './debug-log.js';
import { AUDIT_TYPES, ISSUE_KINDS, REVIEW_PRIORITIES } from './frontmatter.js';
import { lintGateCommandsStatic } from './gate-command-lint.js';
import { FINDING_ID_PATTERN, OPTION_ID_PATTERN } from './invariants.js';
import { bannedOptionPatches, retiredOptionIds } from './issue-review.js';
import {
    buildIssuePublication,
    ensureModuleTitlePrefix,
    resolveIssueModule,
    type PublishedFindingInput,
    type PublishedPatchProposal,
    type ReviewedExternalFindingInput,
} from './issue-publication.js';
import { findDuplicateRejection } from './memory.js';
import { isAiReviewPath, parsePatch } from './patch.js';
import { loadReviewers, type ReviewersConfig } from './reviewers.js';
import { atomicWriteJson } from './settings.js';
import type { SharedCandidateSource } from './shared-facts.js';
import type { ReviewStore } from './store.js';
import type { VcsAdapter } from './vcs.js';
import type {
    AuditType,
    HumanDecision,
    IssueEvidence,
    IssueKind,
    ReviewPriority,
    StageFallbackPolicy,
} from './types.js';

interface LeadRecord {
    leadId: string;
    entry: string;
    path: string;
    line: number;
    precondition: string;
    expected: string;
    impact: string;
    priorityHint?: ReviewPriority;
}

export interface VerifiedArtifact {
    path: string;
    summary: string;
}

interface VerifiedLead {
    subjectId: string;
    verdict: 'confirmed' | 'refuted' | 'insufficient_evidence';
    reason: string;
    evidence: IssueEvidence[];
    artifacts?: VerifiedArtifact[];
    executor: AuditExecutor;
}

interface VerifiedExternalReview {
    findingId: string;
    verdict: 'confirmed' | 'resolved' | 'unverified';
    reason: string;
    evidence: IssueEvidence[];
    artifacts?: VerifiedArtifact[];
    executor: AuditExecutor;
}

interface RegisteredProposal {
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

export interface PersistedAuditStageState {
    version: 1;
    auditId: string;
    baseRevision: string;
    savedAt: string;
    scanCount: number;
    historyQueryCount: number;
    stageFailures: number;
    taskSeq: number;
    leads: LeadRecord[];
    verified: VerifiedLead[];
    verifiedExternal: VerifiedExternalReview[];
    proposals: Array<{
        subjectId: string;
        findingId?: string;
        patchBytesBase64?: string;
        proposal: Omit<PublishedPatchProposal, 'patchBytes'>;
    }>;
    failedRunners: Array<[AuditExecutor, string]>;
    scanExecutors: AuditExecutor[];
    auditMode?: AuditMode;
}

export const STAGE_MAX_TIMEOUT_MS: Readonly<Record<AuditStage, number>> = {
    scan: 40 * 60_000,
    verify: 16 * 60_000,
    patch: 20 * 60_000,
};

export const ECONOMY_BATCH_STAGE_TIMEOUT_MS: Readonly<Record<'verify' | 'patch', number>> = {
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

const WRAP_UP_THRESHOLD_MS = 25 * 60_000;
const PATCH_CUTOFF_MS = 8 * 60_000;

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
    onLog?: (line: string) => void;
    onSeal?: (manifest: StageSeal, issueIds: string[]) => Promise<void>;
    onStageStateChange?: (active: boolean) => Promise<void>;
}

const SCAN_SCHEMA = {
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

const ARTIFACT_LIST_SCHEMA = {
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

const VERIFY_SCHEMA = {
    type: 'object',
    properties: {
        verdict: { type: 'string', enum: ['confirmed', 'refuted', 'insufficient_evidence'] },
        reason: { type: 'string' },
        evidence: {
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
        },
        artifacts: ARTIFACT_LIST_SCHEMA,
    },
    required: ['verdict', 'reason', 'evidence'],
};

const VERIFY_BATCH_SCHEMA = {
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
                    evidence: VERIFY_SCHEMA.properties.evidence,
                    artifacts: ARTIFACT_LIST_SCHEMA,
                },
                required: ['subjectId', 'verdict', 'reason', 'evidence'],
            },
        },
    },
    required: ['results'],
};

const VERIFY_EXTERNAL_SCHEMA = {
    type: 'object',
    properties: {
        verdict: {
            type: 'string',
            enum: ['confirmed', 'resolved', 'refuted', 'insufficient_evidence'],
        },
        reason: { type: 'string' },
        evidence: {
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
        },
        artifacts: ARTIFACT_LIST_SCHEMA,
    },
    required: ['verdict', 'reason', 'evidence'],
};

const PATCH_SCHEMA = {
    type: 'object',
    properties: {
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

const PATCH_BATCH_SCHEMA = {
    type: 'object',
    properties: {
        results: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    subjectId: { type: 'string' },
                    ...PATCH_SCHEMA.properties,
                },
                required: ['subjectId', ...PATCH_SCHEMA.required],
            },
        },
    },
    required: ['results'],
};

interface PreparedPatchSpec {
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

function asObj(value: unknown, field: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error(`${field} 必须是对象`);
    return value as Record<string, unknown>;
}

function asStrArray(value: unknown, field: string): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new Error(`${field} 必须是字符串数组`);
    }
    return (value as string[]).map((s) => s.trim()).filter(Boolean);
}

const ALLOWED_VERIFY_TASK_KEYS = new Set([
    'subjectId',
    'scenario',
    'navigation',
    'expectationIndexes',
    'items',
]);
const ALLOWED_VERIFY_BATCH_ITEM_KEYS = new Set([
    'subjectId',
    'scenario',
    'navigation',
    'expectationIndexes',
]);
const ALLOWED_NAVIGATION_KEYS = new Set(['path', 'line', 'symbol']);

function parseExpectationIndexes(
    raw: unknown,
    maxLen: number,
    field = 'verify.expectationIndexes',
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

function validateNavigationItem(
    raw: unknown,
    field: string,
): { path: string; line?: number; symbol?: string } {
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

function validateVerifyNavigation(raw: unknown, fallback: { path: string; line: number }): unknown {
    if (raw === undefined) return fallback;
    if (Array.isArray(raw)) {
        if (raw.length === 0 || raw.length > 12)
            throw new Error('verify.navigation 数组长度必须在 1–12 之间');
        return raw.map((item, idx) =>
            validateNavigationItem(item, `verify.navigation[${String(idx)}]`),
        );
    }
    return validateNavigationItem(raw, 'verify.navigation');
}

export class AuditStageSession {
    private readonly leads = new Map<string, LeadRecord>();
    private readonly verified = new Map<string, VerifiedLead>();
    private readonly verifiedExternal = new Map<string, VerifiedExternalReview>();
    /** 记录本轮已尝试独立 verify 的待核验外部完成项（human_takeover + verification=awaiting，含失败/证据不足，防止定时审查死锁 scan）。 */
    private readonly attemptedExternalVerifications = new Set<string>();
    private readonly proposalsBySubject = new Map<string, RegisteredProposal[]>();
    private readonly failedRunners = new Map<AuditExecutor, string>();
    private readonly runnerFailureCounts = new Map<AuditExecutor, number>();
    private readonly scanExecutors = new Set<AuditExecutor>();
    private scanCount = 0;
    private historyQueryCount = 0;
    private stageFailures = 0;
    private taskSeq = 0;
    private published = false;
    private stopUnknownReason: string | null = null;
    /** I18：子阶段交接还原失败或工作区残留脏态时的粘滞阻断原因，阻断后续阶段与发布。 */
    private dirtyWorkspaceReason: string | null = null;
    private activeWork: string | null = null;
    private historyCache: AuditHistorySnapshot | undefined;
    private reviewersCache: ReviewersConfig | undefined;

    constructor(private readonly options: AuditStageSessionOptions) {}

    private buildClock(): AuditStageClock {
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

    private emitStageLog(message: string, meta?: Record<string, unknown>): void {
        this.options.onLog?.(`[stage] ${message}`);
        debugLog('audit-stage', message, { auditId: this.options.auditId, ...meta });
    }

    static async loadPersistedState(
        stateFilePath: string,
    ): Promise<PersistedAuditStageState | null> {
        let raw: string;
        try {
            raw = await readFile(stateFilePath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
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

    static async clearPersistedState(stateFilePath: string | undefined): Promise<void> {
        if (!stateFilePath) return;
        await rm(stateFilePath, { force: true }).catch(() => undefined);
    }

    private get auditMode(): AuditMode {
        return normalizeAuditMode(this.options.auditMode);
    }

    private async persistState(): Promise<void> {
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
            stageFailures: this.stageFailures,
            taskSeq: this.taskSeq,
            leads: [...this.leads.values()],
            verified: [...this.verified.values()],
            verifiedExternal: [...this.verifiedExternal.values()],
            proposals,
            failedRunners: [...this.failedRunners.entries()],
            scanExecutors: [...this.scanExecutors.values()],
        };
        await atomicWriteJson(this.options.stateFilePath, snapshot).catch(() => undefined);
    }

    async restoreFromDisk(): Promise<boolean> {
        if (!this.options.stateFilePath) return false;
        const saved = await AuditStageSession.loadPersistedState(this.options.stateFilePath);
        if (
            !saved ||
            saved.auditId !== this.options.auditId ||
            saved.baseRevision !== this.options.baseRevision
        ) {
            return false;
        }
        this.scanCount = saved.scanCount;
        this.historyQueryCount = saved.historyQueryCount;
        this.stageFailures = saved.stageFailures;
        this.taskSeq = saved.taskSeq;
        this.leads.clear();
        for (const lead of saved.leads ?? []) this.leads.set(lead.leadId, lead);
        this.verified.clear();
        for (const item of saved.verified ?? []) this.verified.set(item.subjectId, item);
        this.verifiedExternal.clear();
        for (const ext of saved.verifiedExternal ?? [])
            this.verifiedExternal.set(ext.findingId, ext);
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
        for (const [runner, reason] of saved.failedRunners ?? [])
            this.failedRunners.set(runner, reason);
        this.scanExecutors.clear();
        for (const exec of saved.scanExecutors ?? []) this.scanExecutors.add(exec);
        return true;
    }

    /** 基于本机持久态构建重启收缩发布载荷（仅纳入已确认 finding 与外部完成项复核，未核验线索与跳过重复项如实写入 coverage）。 */
    async buildRecoveryPublication(): Promise<Record<string, unknown> | null> {
        const confirmed = [...this.verified.values()].filter((v) => v.verdict === 'confirmed');
        if (this.scanCount === 0 && this.verifiedExternal.size === 0) return null;
        const history = await this.getHistory();
        const reviewers = await this.getReviewers().catch(() => null);
        const skippedDuplicates: string[] = [];
        const findings: Array<Record<string, unknown>> = [];
        for (const record of confirmed) {
            const lead = this.leads.get(record.subjectId);
            const proposals = this.proposalsBySubject.get(record.subjectId) ?? [];
            const hasProposals = proposals.length > 0;
            const findingId = proposals[0]?.findingId;
            const auditType = proposals[0]?.proposal.auditType ?? 'bugfix';
            const title = oneLine(
                lead?.impact || lead?.entry || record.reason || `已核验问题 ${record.subjectId}`,
            ).slice(0, 120);
            const existingIssue = history.allCandidates.find(
                (item) =>
                    !item.parseError && item.meta.findingId === (findingId ?? record.subjectId),
            );
            if (!existingIssue && reviewers?.valid) {
                const candidateTargets = [
                    ...new Set([
                        ...record.evidence.map((e) => e.path),
                        ...proposals.flatMap((p) => parsePatch(p.proposal.patchText).paths),
                    ]),
                ];
                const resolvedMod = resolveIssueModule({ title, targetFiles: candidateTargets });
                const fullTitle = ensureModuleTitlePrefix(resolvedMod, title);
                const dup = findDuplicateRejection(
                    {
                        id: '',
                        meta: {
                            findingId: findingId ?? record.subjectId,
                            module: resolvedMod,
                            targetFiles: candidateTargets,
                            auditType,
                            title: fullTitle,
                        },
                    },
                    history.allCandidates,
                    reviewers.rejectionMemoryDays,
                );
                if (dup) {
                    skippedDuplicates.push(
                        `${record.subjectId}（命中负向记忆 ${dup.candidateId}）`,
                    );
                    continue;
                }
            }
            findings.push({
                subjectId: record.subjectId,
                ...(findingId ? { findingId } : {}),
                auditType,
                title,
                priority: lead?.priorityHint ?? 'P2',
                kind: hasProposals ? 'repair' : 'confirm',
                summary: record.reason,
                rootCause: record.reason,
                repairPlan: hasProposals
                    ? proposals[0]!.proposal.summary || record.reason
                    : `本轮审查因节点中断由持久化核验状态收缩交付；请根据复核证据处理：${record.reason}`,
            });
        }
        const reviewedFindings: Array<Record<string, unknown>> = [];
        const coveredExternal = new Set<string>();
        for (const ext of this.verifiedExternal.values()) {
            coveredExternal.add(ext.findingId);
            reviewedFindings.push({
                findingId: ext.findingId,
                status: ext.verdict,
                reason: ext.reason || '节点中断后沿用已完成的独立外部复核结果',
            });
        }
        if (this.options.trigger === 'scheduled') {
            for (const item of history.awaitingVerification) {
                if (coveredExternal.has(item.findingId)) continue;
                reviewedFindings.push({
                    findingId: item.findingId,
                    status: 'unverified',
                    reason: '节点中断后基于持久化状态自动收缩交付，本项尚未完成独立复核',
                });
            }
        }
        const unverifiedIds = [...this.leads.keys()].filter((id) => !this.verified.has(id));
        const coverage = [
            `本轮审查在节点重启后基于持久化阶段状态完成收缩发布（已完成 ${String(this.scanCount)} 次初审，独立核验 ${String(this.verified.size)}/${String(this.leads.size)} 条线索，确认 ${String(confirmed.length)} 条，外部复核 ${String(this.verifiedExternal.size)} 条）。`,
            ...(unverifiedIds.length > 0
                ? [`未完成独立复核的悬置线索（不得直接采信）：${unverifiedIds.join(', ')}`]
                : []),
            ...(skippedDuplicates.length > 0
                ? [`重启收缩发布跳过命中负向记忆的新发现：${skippedDuplicates.join('；')}`]
                : []),
        ];
        return {
            findings,
            reviewedFindings,
            coverage,
            requirements: [],
            history: ['重启后自动收缩交付，沿用本轮已核验阶段产物。'],
        };
    }

    get isPublished(): boolean {
        return this.published;
    }

    getScanCount(): number {
        return this.scanCount;
    }

    hasStageFailure(): boolean {
        return this.stageFailures > 0;
    }

    getStopUnknownReason(): string | null {
        return this.stopUnknownReason;
    }

    getDirtyWorkspaceReason(): string | null {
        return this.dirtyWorkspaceReason;
    }

    private async getHistory(): Promise<AuditHistorySnapshot> {
        if (!this.historyCache) {
            const reviewers = await this.getReviewers().catch(() => null);
            this.historyCache = await loadAuditHistory(
                this.options.store,
                this.options.source,
                this.options.scope,
                new Date(),
                reviewers?.rejectionMemoryDays,
            );
        }
        return this.historyCache;
    }

    private async getReviewers(): Promise<ReviewersConfig> {
        if (!this.reviewersCache) {
            this.reviewersCache = await loadReviewers(this.options.root, this.options.source);
        }
        return this.reviewersCache;
    }

    async buildOrchestratorPrompt(
        executionMode: 'session' | 'headless' | 'manual',
    ): Promise<string> {
        const [reviewers, history] = await Promise.all([this.getReviewers(), this.getHistory()]);
        const hostSubagentAvailable = this.options.hasHostSubagent
            ? this.options.hasHostSubagent()
            : Boolean(this.options.hostSubagent);
        const probe = probeStageExecutors(this.options.stageExecutors, this.options.dshCommand, {
            hasHostSubagent: hostSubagentAvailable,
            ...(this.options.stageFallbackPolicy
                ? { fallbackPolicy: this.options.stageFallbackPolicy }
                : {}),
        });
        const reportPath = `.ai-review/audits/${this.options.auditId}/audit.md`;
        const extraRequirements = this.options.note.trim()
            ? this.options.note
                  .split(/\r?\n/)
                  .map((l) => l.trim())
                  .filter(Boolean)
            : [];

        return renderAuditTemplate('orchestrator', {
            auditId: this.options.auditId,
            baseRevision: this.options.baseRevision,
            scope: this.options.scope || '.',
            vcsType: this.options.vcs.type,
            trigger: this.options.trigger,
            auditMode: this.auditMode,
            deadlineAt: this.options.deadlineAt,
            reportPath,
            executionMode,
            availableRunners: probe.availableRunners,
            stageFallbackPolicy: this.options.stageFallbackPolicy ?? 'on_failure',
            ownerRouting: {
                defaultOwner: reviewers.defaultOwner,
                ruleCount: reviewers.rules.length,
                automaticCandidates: true,
            },
            // AC-MEMORY-01 / SPEC §4.6：严禁向提示词预注入历史数组，仅提供计数、已知模块与窗口天数，由总调度经 queryAuditHistory 按需查阅。
            history: history.summary,
            focus: this.options.note.trim()
                ? [this.options.note.trim()]
                : ['正确性', '安全性', '稳定性', '可测试性', '性能', '精简'],
            extraRequirements,
        });
    }

    async queryHistory(rawQuery?: AuditHistoryQueryParams): Promise<unknown> {
        const params = parseAuditHistoryQueryParams(rawQuery);
        const history = await this.getHistory();
        this.historyQueryCount += 1;
        return {
            ...queryAuditHistoryEnvelope(
                history.allCandidates,
                this.options.scope,
                params,
                history.windowDays,
            ),
            clock: this.buildClock(),
        };
    }

    /** 在当前基线上独立核验代码证据（路径、行号与精确原文子串）。 */
    private async verifyEvidenceList(
        rawList: unknown,
    ): Promise<{ valid: IssueEvidence[]; errors: string[] }> {
        if (!Array.isArray(rawList)) return { valid: [], errors: ['evidence 必须是数组'] };
        const valid: IssueEvidence[] = [];
        const errors: string[] = [];

        for (let i = 0; i < rawList.length; i += 1) {
            const item = rawList[i];
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                errors.push(`evidence[${String(i)}] 必须是对象`);
                continue;
            }
            const rec = item as Record<string, unknown>;
            const file =
                typeof rec['path'] === 'string'
                    ? rec['path'].trim().replaceAll('\\', '/').replace(/^\.\//, '')
                    : '';
            const line =
                typeof rec['line'] === 'number' && Number.isInteger(rec['line']) ? rec['line'] : 0;
            const excerpt = typeof rec['excerpt'] === 'string' ? rec['excerpt'].trim() : '';
            const reason = typeof rec['reason'] === 'string' ? rec['reason'].trim() : '';

            if (!file || !validSourcePath(file)) {
                errors.push(`evidence[${String(i)}].path 非法：${file}`);
                continue;
            }
            if (line < 1 || !excerpt || !reason) {
                errors.push(`evidence[${String(i)}] 缺少合法 line / excerpt / reason`);
                continue;
            }
            const content = await this.options.vcs
                .readFileAt(this.options.baseRevision, file)
                .catch(() => null);
            if (content === null) {
                errors.push(
                    `evidence[${String(i)}] 在基线 ${this.options.baseRevision} 下不存在：${file}`,
                );
                continue;
            }
            const lines = content.replace(/\r\n/g, '\n').split('\n');
            const actualLine = lines[line - 1];
            if (actualLine === undefined || !actualLine.includes(excerpt)) {
                errors.push(
                    `evidence[${String(i)}] 行号 ${file}:${String(line)} 未包含声明原文 "${excerpt.slice(0, 60)}"`,
                );
                continue;
            }
            valid.push({ path: file, line, excerpt, reason });
        }

        return { valid, errors };
    }

    /** 校验归档在本轮 .ai-review/audits/<auditId>/evidence/ 下的复现产物引用（与基线源码 evidence[] 严格分离）。 */
    private async verifyArtifactList(
        rawList: unknown,
    ): Promise<{ valid: VerifiedArtifact[]; errors: string[] }> {
        if (rawList === undefined || rawList === null) return { valid: [], errors: [] };
        if (!Array.isArray(rawList)) return { valid: [], errors: ['artifacts 必须是数组'] };
        const valid: VerifiedArtifact[] = [];
        const errors: string[] = [];
        const expectedPrefix = `.ai-review/audits/${this.options.auditId}/evidence/`;
        const realRoot = await realpath(this.options.root);
        const evidenceRootAbs = path.resolve(realRoot, expectedPrefix);
        const realEvidenceRoot = await realpath(evidenceRootAbs).catch(() => null);
        const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

        for (let i = 0; i < rawList.length; i += 1) {
            const item = rawList[i];
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                errors.push(`artifacts[${String(i)}] 必须是对象`);
                continue;
            }
            const rec = item as Record<string, unknown>;
            const rel =
                typeof rec['path'] === 'string'
                    ? rec['path'].trim().replaceAll('\\', '/').replace(/^\.\//, '')
                    : '';
            const summary = typeof rec['summary'] === 'string' ? oneLine(rec['summary']) : '';
            if (!rel || !summary || !rel.startsWith(expectedPrefix) || /[\\:\r\n\0]/.test(rel)) {
                errors.push(
                    `artifacts[${String(i)}] 路径必须位于 ${expectedPrefix} 内且附带非空 summary`,
                );
                continue;
            }
            if (!realEvidenceRoot) {
                errors.push(`artifacts[${String(i)}] 对应归档目录尚未创建：${rel}`);
                continue;
            }
            const abs = path.resolve(realRoot, rel);
            const linfo = await lstat(abs).catch(() => null);
            if (!linfo || linfo.isSymbolicLink() || !linfo.isFile()) {
                errors.push(`artifacts[${String(i)}] 文件不存在或为非法符号链接：${rel}`);
                continue;
            }
            const realTarget = await realpath(abs).catch(() => null);
            const relToEv = realTarget
                ? path.relative(norm(realEvidenceRoot), norm(realTarget))
                : '';
            if (
                !realTarget ||
                !relToEv ||
                relToEv === '..' ||
                relToEv.startsWith(`..${path.sep}`) ||
                path.isAbsolute(relToEv)
            ) {
                errors.push(`artifacts[${String(i)}] 路径越界：${rel}`);
                continue;
            }
            const finfo = await stat(realTarget).catch(() => null);
            if (!finfo || finfo.size <= 0) {
                errors.push(`artifacts[${String(i)}] 归档文件为空：${rel}`);
                continue;
            }
            valid.push({ path: rel, summary });
        }
        return { valid, errors };
    }

    /** I18：子阶段交接前强制还原所有非 .ai-review/ 改动、清空 .ai-review/.tmp/、清理本轮审计根目录的非 evidence 残留文件并核验业务工作区干净；失败时置粘滞脏态阻断后续阶段与发布。 */
    private async cleanupAfterSubStage(): Promise<void> {
        try {
            await this.options.vcs.revertBusinessWorkspace();
            await rm(path.join(this.options.root, '.ai-review', '.tmp'), {
                recursive: true,
                force: true,
                maxRetries: 10,
                retryDelay: 50,
            });
            const removedRootFiles = await cleanAuditRootFiles(
                this.options.root,
                this.options.auditId,
            );
            if (removedRootFiles.length > 0) {
                this.emitStageLog(
                    `已清理子阶段写入本轮审计根目录的非 evidence 文件：${removedRootFiles.join(', ')}（有效取证材料请归档至 .ai-review/audits/${this.options.auditId}/evidence/）`,
                    { removedRootFiles },
                );
            }
            const clean = await this.options.vcs.ensureCleanWorkspace();
            if (!clean.clean) {
                throw new Error(
                    `子阶段交接还原后工作区仍存在非 .ai-review/ 残留：${clean.dirtyPaths.join(', ') || clean.message}`,
                );
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            if (!this.dirtyWorkspaceReason) {
                this.dirtyWorkspaceReason = `子阶段交接还原失败，工作区处于脏态，已阻断后续阶段与发布：${detail}`;
            }
            throw new Error(this.dirtyWorkspaceReason);
        }
    }

    async runStage(
        stage: AuditStage,
        requestedRunner: AuditExecutor,
        rawTask: unknown,
        signal: AbortSignal,
    ): Promise<unknown> {
        if (this.stopUnknownReason) {
            throw new AuditStopUnknown(this.stopUnknownReason);
        }
        if (this.dirtyWorkspaceReason) {
            throw new Error(this.dirtyWorkspaceReason);
        }
        if (this.published) throw new Error('本轮审查已发布，不能继续派发阶段任务');
        // 须在首个 await 前同步抢占独占权，防止并发阶段或发布交错还原共享工作区或提前清除 stageProcessActive。
        if (this.activeWork) {
            throw new Error(
                `本轮审查正在执行 ${this.activeWork}，同一审查会话必须严格串行执行阶段与发布`,
            );
        }
        this.activeWork = `stage:${stage}`;
        try {
            return await this.runStageExclusive(stage, requestedRunner, rawTask, signal);
        } finally {
            if (!this.stopUnknownReason) {
                this.activeWork = null;
            }
        }
    }

    private async runStageExclusive(
        stage: AuditStage,
        requestedRunner: AuditExecutor,
        rawTask: unknown,
        signal: AbortSignal,
    ): Promise<unknown> {
        if (
            !(await compatibleAuditBase(
                this.options.vcs,
                this.options.baseRevision,
                this.options.svnUrl,
            ))
        ) {
            throw new Error('审查基线已漂移，拒绝继续执行阶段任务');
        }

        const task = asObj(rawTask, 'task');
        const requestedNormalized = normalizeExecutorName(requestedRunner);
        const fallbackPolicy: StageFallbackPolicy =
            this.options.stageFallbackPolicy ?? 'on_failure';
        // AC-RUNNER-01：强制执行 stageExecutors 白名单与 stageFallbackPolicy 降级策略。
        const allowedExternal = new Set(
            this.options.stageExecutors
                .map(normalizeExecutorName)
                .filter((name) => name !== 'dsh-subagent'),
        );
        let runner: AuditExecutor = requestedNormalized;
        let whitelistDegradedFrom: AuditExecutor | undefined;
        let circuitShortCircuit: { reason: 'unavailable'; diagnostic: string } | null = null;
        if (fallbackPolicy === 'direct') {
            if (runner !== 'dsh-subagent') {
                whitelistDegradedFrom = runner;
                runner = 'dsh-subagent';
                this.options.onLog?.(
                    `[降级] 当前降级策略为 direct，跳过外部执行器 ${whitelistDegradedFrom} 直接改用本 Harness 独立子代理 dsh-subagent`,
                );
            }
        } else if (runner !== 'dsh-subagent' && !allowedExternal.has(runner)) {
            if (fallbackPolicy === 'never') {
                circuitShortCircuit = {
                    reason: 'unavailable',
                    diagnostic: `请求的外部执行器 ${runner} 未在 stageExecutors 白名单中，且当前降级策略为 never（禁止降级）`,
                };
            } else {
                whitelistDegradedFrom = runner;
                runner = 'dsh-subagent';
                this.options.onLog?.(
                    `[降级] 请求的外部执行器 ${whitelistDegradedFrom} 未在 stageExecutors 白名单中，自动改用本 Harness 独立子代理 dsh-subagent`,
                );
            }
        } else if (runner !== 'dsh-subagent' && this.failedRunners.has(runner)) {
            const prevReason = this.failedRunners.get(runner)!;
            if (fallbackPolicy === 'never') {
                circuitShortCircuit = {
                    reason: 'unavailable',
                    diagnostic: `外部执行器 ${runner} 本轮已熔断（${prevReason}），且当前降级策略为 never（禁止降级）`,
                };
            } else {
                whitelistDegradedFrom = runner;
                runner = 'dsh-subagent';
                this.options.onLog?.(
                    `[降级] 外部执行器 ${whitelistDegradedFrom} 本轮已熔断（${prevReason}），跳过重试直接改用 dsh-subagent`,
                );
            }
        }

        const rawRemainingMs = Date.parse(this.options.deadlineAt) - Date.now();
        if (rawRemainingMs <= 0) {
            return {
                ok: false,
                stage,
                taskId: `${stage}-${String(this.taskSeq + 1)}`,
                reason: 'timeout',
                diagnostic: '本轮审查总时间预算（3 小时）已耗尽，请立即整理已有成果调用 publishAuditArtifacts 收口发布',
                circuitOpenRunners: [...this.failedRunners.keys()],
                clock: this.buildClock(),
            };
        }
        const remainingMs = Math.max(10_000, rawRemainingMs);
        const execute = this.options.executor ?? executeAuditCli;

        const recordRunnerOutcome = (
            outcome: Awaited<ReturnType<ExecuteAuditStage>>,
            usedRunner: AuditExecutor,
        ): void => {
            if (outcome.ok && !outcome.degradedFrom && usedRunner !== 'dsh-subagent') {
                this.runnerFailureCounts.delete(usedRunner);
                return;
            }
            if (!outcome.ok && usedRunner !== 'dsh-subagent') {
                if (outcome.reason === 'unavailable' || outcome.reason === 'auth') {
                    this.failedRunners.set(usedRunner, outcome.diagnostic || outcome.reason);
                } else if (outcome.reason === 'failed' || outcome.reason === 'invalid_output') {
                    const count = (this.runnerFailureCounts.get(usedRunner) ?? 0) + 1;
                    this.runnerFailureCounts.set(usedRunner, count);
                    if (count >= 2) {
                        this.failedRunners.set(usedRunner, outcome.diagnostic || outcome.reason);
                    }
                }
                return;
            }
            if (
                outcome.ok &&
                outcome.degradedFrom &&
                outcome.degradedFrom !== 'dsh-subagent' &&
                !whitelistDegradedFrom
            ) {
                const reason = outcome.degradedReason;
                if (reason === 'unavailable' || reason === 'auth') {
                    this.failedRunners.set(
                        outcome.degradedFrom,
                        `外部执行器不可用或鉴权失败（${reason}），已降级至 dsh-subagent`,
                    );
                } else if (reason === 'failed' || reason === 'invalid_output') {
                    const count = (this.runnerFailureCounts.get(outcome.degradedFrom) ?? 0) + 1;
                    this.runnerFailureCounts.set(outcome.degradedFrom, count);
                    if (count >= 2) {
                        this.failedRunners.set(
                            outcome.degradedFrom,
                            '外部执行器连续失败或输出非法并已降级至 dsh-subagent',
                        );
                    }
                }
            }
        };

        const runWithHandoffCleanup = async (
            taskId: string,
            prompt: string,
            schema: Record<string, unknown>,
            artifactDir?: string,
            timeoutOverrideMs?: number,
        ) => {
            const effectiveTimeoutMs = Math.min(
                remainingMs,
                timeoutOverrideMs ?? STAGE_MAX_TIMEOUT_MS[stage],
            );
            if (circuitShortCircuit) {
                this.emitStageLog(`${taskId} 被熔断/策略拦截：${circuitShortCircuit.diagnostic}`, {
                    stage,
                    taskId,
                    runner: requestedNormalized,
                    fallbackPolicy,
                });
                return {
                    ok: false as const,
                    reason: circuitShortCircuit.reason,
                    diagnostic: circuitShortCircuit.diagnostic,
                    executorUsed: requestedNormalized,
                };
            }
            const startedAt = Date.now();
            this.emitStageLog(
                `开始执行 ${taskId}（mode=${this.auditMode}, runner=${runner}${whitelistDegradedFrom ? `, degradedFrom=${whitelistDegradedFrom}` : ''}, timeout=${String(Math.round(effectiveTimeoutMs / 60_000))}m）`,
                { stage, taskId, auditMode: this.auditMode, runner, timeoutMs: effectiveTimeoutMs },
            );
            let stopUnknown = false;
            let cleanupAttempted = false;
            let skipCatchCleanup = false;
            const hostSubagentAvailable = this.options.hasHostSubagent
                ? this.options.hasHostSubagent()
                : Boolean(this.options.hostSubagent);
            await this.options.onStageStateChange?.(true);
            try {
                const outcome = await execute({
                    stage,
                    runner,
                    cwd: this.options.root,
                    ...(artifactDir ? { artifactDir } : {}),
                    prompt,
                    schema,
                    timeoutMs: effectiveTimeoutMs,
                    signal,
                    ...(this.options.dshCommand ? { dshCommand: this.options.dshCommand } : {}),
                    fallbackPolicy,
                    ...(hostSubagentAvailable && this.options.hostSubagent
                        ? { hostSubagent: this.options.hostSubagent }
                        : {}),
                    ...(this.options.onLog ? { onLog: this.options.onLog } : {}),
                    beforeFallback: async () => {
                        if (
                            !(await compatibleAuditBase(
                                this.options.vcs,
                                this.options.baseRevision,
                                this.options.svnUrl,
                            ))
                        ) {
                            // 基线已漂移时须保留现场并中止降级，不得在 catch 中绕过校验强行还原。
                            skipCatchCleanup = true;
                            throw new Error(
                                '外部执行器失败后审查基线已漂移，中止降级至 dsh-subagent',
                            );
                        }
                        try {
                            await this.cleanupAfterSubStage();
                            if (stage === 'patch' && artifactDir) {
                                const entries = await readdir(artifactDir).catch(() => []);
                                for (const name of entries) {
                                    await rm(path.join(artifactDir, name), {
                                        recursive: true,
                                        force: true,
                                    });
                                }
                            }
                        } catch (error) {
                            skipCatchCleanup = true;
                            throw error;
                        }
                    },
                });
                cleanupAttempted = true;
                await this.cleanupAfterSubStage();
                recordRunnerOutcome(outcome, runner);
                const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
                this.emitStageLog(
                    `完成 ${taskId}（ok=${String(outcome.ok)}, executor=${outcome.executorUsed ?? runner}, ${String(elapsedSec)}s${!outcome.ok ? `, reason=${outcome.reason}` : ''}）`,
                    {
                        stage,
                        taskId,
                        ok: outcome.ok,
                        executorUsed: outcome.executorUsed ?? runner,
                        elapsedSec,
                    },
                );
                if (whitelistDegradedFrom && !outcome.degradedFrom) {
                    return { ...outcome, degradedFrom: whitelistDegradedFrom };
                }
                return outcome;
            } catch (error) {
                if (error instanceof AuditStopUnknown) {
                    // 进程树未确认停止时置会话级粘滞态：严禁还原业务工作区，阻断后续阶段与发布，并保持 stageProcessActive。
                    stopUnknown = true;
                    this.stopUnknownReason = error.message;
                    throw error;
                }
                if (!cleanupAttempted && !skipCatchCleanup) {
                    // I18：异常分支还原失败不得吞错，由 cleanupAfterSubStage 置粘滞脏态阻断后续阶段与发布。
                    try {
                        await this.cleanupAfterSubStage();
                    } catch (cleanupError) {
                        const origDetail = error instanceof Error ? error.message : String(error);
                        const cleanDetail =
                            cleanupError instanceof Error
                                ? cleanupError.message
                                : String(cleanupError);
                        throw new Error(`${cleanDetail}（原阶段错误：${origDetail}）`);
                    }
                }
                throw error;
            } finally {
                if (!stopUnknown && !this.stopUnknownReason) {
                    await this.options.onStageStateChange?.(false).catch(() => undefined);
                }
            }
        };

        if (stage === 'scan') {
            // AC-CENTRAL-SCHEDULE-06 / SPEC §9.11：定时审查存在待跟进历史项时，须先查历史并对范围内 (human_takeover, awaiting) 项派发独立 verify，再进入全仓 scan。
            if (this.options.trigger === 'scheduled') {
                const history = await this.getHistory();
                const { open, duePaused, awaitingVerification } = history.summary.counts;
                const hasFollowUpHistory = open > 0 || duePaused > 0 || awaitingVerification > 0;
                if (hasFollowUpHistory && this.historyQueryCount === 0) {
                    throw new Error(
                        `定时审查范围存在待跟进历史项（开放 ${String(open)}、到期暂停 ${String(duePaused)}、待核验外部完成 ${String(awaitingVerification)}），派发全仓 scan 前必须先调用 queryAuditHistory 查阅并覆盖历史待跟进项`,
                    );
                }
                if (history.awaitingVerification.length > 0) {
                    const pendingAwaiting = history.awaitingVerification
                        .map((item) => item.findingId)
                        .filter((fid) => !this.attemptedExternalVerifications.has(fid));
                    if (pendingAwaiting.length > 0) {
                        throw new Error(
                            `定时审查派发全仓 scan 前必须先对本轮范围内的待核验外部完成项（human_takeover / awaiting）派发独立 verify：尚未核验 ${pendingAwaiting.join(', ')}`,
                        );
                    }
                }
            }

            const rawTaskScope = asStrArray(
                task['taskScope'] ?? [this.options.scope || '.'],
                'taskScope',
            );
            const taskScope = rawTaskScope.map((p) => {
                const normalized = p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
                return normalized || '.';
            });
            for (const p of taskScope) {
                if (p !== '.' && (!validSourcePath(p) || !withinScope(this.options.scope, p))) {
                    throw new Error(`scan.taskScope 超出本轮范围或路径非法：${p}`);
                }
            }
            const scenarios = asStrArray(task['scenarios'] ?? [], 'scenarios');
            const questions = asStrArray(task['questions'] ?? [], 'questions');
            const constraints = asStrArray(task['constraints'] ?? [], 'constraints');
            const taskId = `${stage}-${String(++this.taskSeq)}`;
            const prompt = await renderAuditTemplate('scan', {
                auditId: this.options.auditId,
                baseRevision: this.options.baseRevision,
                scope: this.options.scope || '.',
                vcsType: this.options.vcs.type,
                taskId,
                taskScope,
                scenarios,
                questions,
                constraints,
            });

            const outcome = await runWithHandoffCleanup(taskId, prompt, SCAN_SCHEMA);
            if (!outcome.ok) {
                this.stageFailures += 1;
                await this.persistState();
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: outcome.reason,
                    diagnostic: outcome.diagnostic,
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            }

            const data = asObj(outcome.output, 'scan.output');
            const rawLeads = Array.isArray(data['leads']) ? data['leads'] : [];
            const registered: LeadRecord[] = [];
            for (const item of rawLeads) {
                if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
                const r = item as Record<string, unknown>;
                const leadId = typeof r['leadId'] === 'string' ? r['leadId'].trim() : '';
                const file =
                    typeof r['path'] === 'string'
                        ? r['path'].trim().replaceAll('\\', '/').replace(/^\.\//, '')
                        : '';
                const line =
                    typeof r['line'] === 'number' && Number.isInteger(r['line']) ? r['line'] : 0;
                if (
                    !leadId ||
                    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(leadId) ||
                    !validSourcePath(file) ||
                    line < 1
                )
                    continue;
                const rawHint =
                    typeof r['priorityHint'] === 'string' ? r['priorityHint'].trim() : '';
                const priorityHint = REVIEW_PRIORITIES.includes(rawHint as ReviewPriority)
                    ? (rawHint as ReviewPriority)
                    : undefined;
                const lead: LeadRecord = {
                    leadId,
                    entry: oneLine(String(r['entry'] ?? '')),
                    path: file,
                    line,
                    precondition: oneLine(String(r['precondition'] ?? '')),
                    expected: oneLine(String(r['expected'] ?? '')),
                    impact: oneLine(String(r['impact'] ?? '')),
                    ...(priorityHint ? { priorityHint } : {}),
                };
                this.leads.set(leadId, lead);
                registered.push(lead);
            }
            const usedExecutor = outcome.executorUsed ?? runner;
            this.scanExecutors.add(usedExecutor);
            this.scanCount += 1;
            await this.persistState();
            return {
                ok: true,
                stage,
                taskId,
                executorUsed: usedExecutor,
                ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
                leads: registered,
                coverage: Array.isArray(data['coverage']) ? data['coverage'] : [],
                limits: Array.isArray(data['limits']) ? data['limits'] : [],
                circuitOpenRunners: [...this.failedRunners.keys()],
                clock: this.buildClock(),
            };
        }

        if (stage === 'verify') {
            // 防初审推理/分级/修复建议泄漏给独立复核阶段，仅放行白名单定位键
            const forbiddenKeys = Object.keys(task).filter((k) => !ALLOWED_VERIFY_TASK_KEYS.has(k));
            if (forbiddenKeys.length > 0) {
                throw new Error(
                    `verify.task 包含禁止透传的字段（防初审推理泄漏）：${forbiddenKeys.join(', ')}`,
                );
            }
            const extraReqs = this.options.note.trim()
                ? this.options.note
                      .split(/\r?\n/)
                      .map((l) => l.trim())
                      .filter(Boolean)
                : [];

            // 支持批量独立核验（verify.items）：重度模式上限 3 条（同模块弱线索），经济模式上限 20 条（整批委托异构执行器）
            if (task['items'] !== undefined) {
                const maxVerifyBatch = VERIFY_BATCH_LIMIT[this.auditMode];
                if (
                    !Array.isArray(task['items']) ||
                    task['items'].length === 0 ||
                    task['items'].length > maxVerifyBatch
                ) {
                    throw new Error(
                        `verify.items 必须是长度为 1–${String(maxVerifyBatch)} 的对象数组（当前模式：${this.auditMode}）`,
                    );
                }
                if (task['subjectId'] !== undefined) {
                    throw new Error('verify.items 与 verify.subjectId 不能同时指定');
                }
                const seenBatchIds = new Set<string>();
                const batchItems = (task['items'] as unknown[]).map((rawItem, idx) => {
                    const itemObj = asObj(rawItem, `verify.items[${String(idx)}]`);
                    const itemForbidden = Object.keys(itemObj).filter(
                        (k) => !ALLOWED_VERIFY_BATCH_ITEM_KEYS.has(k),
                    );
                    if (itemForbidden.length > 0) {
                        throw new Error(
                            `verify.items[${String(idx)}] 包含禁止透传的字段（防初审推理泄漏）：${itemForbidden.join(', ')}`,
                        );
                    }
                    const sid =
                        typeof itemObj['subjectId'] === 'string' ? itemObj['subjectId'].trim() : '';
                    const lead = this.leads.get(sid);
                    if (!lead) {
                        throw new Error(
                            `verify.items[${String(idx)}].subjectId 必须是已登记的初审线索（批量核验不支持待核验外部完成项）：${sid}`,
                        );
                    }
                    if (seenBatchIds.has(sid)) {
                        throw new Error(`verify.items 包含重复的 subjectId：${sid}`);
                    }
                    seenBatchIds.add(sid);
                    const scenario =
                        typeof itemObj['scenario'] === 'string'
                            ? itemObj['scenario'].trim()
                            : 'reachable_behavior';
                    if (!scenario || scenario.length > 120 || /\r|\n/.test(scenario)) {
                        throw new Error(
                            `verify.items[${String(idx)}].scenario 必须是简短单行中性场景标识（不超过 120 字符）`,
                        );
                    }
                    const fallbackNav = { path: lead.path, line: lead.line };
                    const navigation = validateVerifyNavigation(itemObj['navigation'], fallbackNav);
                    const indexes = parseExpectationIndexes(
                        itemObj['expectationIndexes'],
                        extraReqs.length,
                        `verify.items[${String(idx)}].expectationIndexes`,
                    );
                    return {
                        subjectId: sid,
                        scenario,
                        fallbackNav,
                        navigation,
                        indexes,
                    };
                });

                const taskId = `${stage}-${String(++this.taskSeq)}`;
                const flattenedNav = batchItems.flatMap((it) =>
                    Array.isArray(it.navigation) ? it.navigation : [it.navigation],
                );
                const expectedBehavior = batchItems.map((it) => {
                    const extraText =
                        it.indexes.length > 0
                            ? `；额外业务约束：${it.indexes.map((i) => extraReqs[i]!).join(' / ')}`
                            : '';
                    return `[${it.subjectId}] 场景 ${it.scenario}（定位 ${it.fallbackNav.path}:${String(it.fallbackNav.line)}）：独立核查是否成立，并在 results[] 中返回对应 subjectId 的 verdict、reason、evidence（仅基线业务源码）与可选 artifacts${extraText}`;
                });
                const prompt = await renderAuditTemplate('verify', {
                    auditId: this.options.auditId,
                    baseRevision: this.options.baseRevision,
                    scope: this.options.scope || '.',
                    vcsType: this.options.vcs.type,
                    taskId,
                    subjectId: batchItems.map((it) => it.subjectId).join(','),
                    question: `请在单次独立复核中逐条核查以下 ${String(batchItems.length)} 条线索并按 results[] 返回结论：${batchItems.map((it) => `${it.subjectId}(${it.fallbackNav.path}:${String(it.fallbackNav.line)} ${it.scenario})`).join('；')}`,
                    navigation: flattenedNav,
                    expectedBehavior,
                });

                const outcome = await runWithHandoffCleanup(
                    taskId,
                    prompt,
                    VERIFY_BATCH_SCHEMA,
                    undefined,
                    this.auditMode === 'economy'
                        ? ECONOMY_BATCH_STAGE_TIMEOUT_MS.verify
                        : STAGE_MAX_TIMEOUT_MS.verify,
                );
                if (!outcome.ok) {
                    this.stageFailures += 1;
                    await this.persistState();
                    return {
                        ok: false,
                        stage,
                        taskId,
                        batch: true,
                        reason: outcome.reason,
                        diagnostic: outcome.diagnostic,
                        circuitOpenRunners: [...this.failedRunners.keys()],
                        clock: this.buildClock(),
                    };
                }

                const data = asObj(outcome.output, 'verify.batch.output');
                const rawResults = Array.isArray(data['results']) ? data['results'] : [];
                const bySubject = new Map<string, Record<string, unknown>>();
                for (const rawRes of rawResults) {
                    if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) continue;
                    const rec = rawRes as Record<string, unknown>;
                    const sid = typeof rec['subjectId'] === 'string' ? rec['subjectId'].trim() : '';
                    if (sid) bySubject.set(sid, rec);
                }
                const usedExecutor = outcome.executorUsed ?? runner;
                const independenceDegraded =
                    this.scanExecutors.size > 0 && this.scanExecutors.has(usedExecutor);
                const results = [];
                for (const item of batchItems) {
                    const rec = bySubject.get(item.subjectId);
                    if (!rec) {
                        const fallbackRecord: VerifiedLead = {
                            subjectId: item.subjectId,
                            verdict: 'insufficient_evidence',
                            reason: '批量复核输出未包含该线索结论',
                            evidence: [],
                            executor: usedExecutor,
                        };
                        this.verified.set(item.subjectId, fallbackRecord);
                        results.push({
                            subjectId: item.subjectId,
                            verdict: fallbackRecord.verdict,
                            reason: fallbackRecord.reason,
                            evidence: [],
                            evidenceErrors: ['批量复核结果缺失该 subjectId'],
                            artifacts: [],
                            artifactErrors: [],
                        });
                        continue;
                    }
                    const rawVerdict = rec['verdict'];
                    const reason = oneLine(String(rec['reason'] ?? ''));
                    const [checked, checkedArtifacts] = await Promise.all([
                        this.verifyEvidenceList(rec['evidence']),
                        this.verifyArtifactList(rec['artifacts']),
                    ]);
                    let finalVerdict: VerifiedLead['verdict'] =
                        rawVerdict === 'confirmed' ||
                        rawVerdict === 'refuted' ||
                        rawVerdict === 'insufficient_evidence'
                            ? rawVerdict
                            : 'insufficient_evidence';
                    if (finalVerdict === 'confirmed') {
                        if (
                            checked.valid.length === 0 ||
                            !scopeCovers(
                                this.options.scope,
                                checked.valid.map((e) => e.path),
                            )
                        ) {
                            finalVerdict = 'insufficient_evidence';
                        }
                    }
                    const record: VerifiedLead = {
                        subjectId: item.subjectId,
                        verdict: finalVerdict,
                        reason:
                            checked.errors.length > 0
                                ? `${reason}（证据校验提示：${checked.errors.join('；')}）`
                                : reason,
                        evidence: checked.valid,
                        ...(checkedArtifacts.valid.length > 0
                            ? { artifacts: checkedArtifacts.valid }
                            : {}),
                        executor: usedExecutor,
                    };
                    this.verified.set(item.subjectId, record);
                    results.push({
                        subjectId: item.subjectId,
                        verdict: record.verdict,
                        reason: record.reason,
                        evidence: record.evidence,
                        evidenceErrors: checked.errors,
                        artifacts: checkedArtifacts.valid,
                        artifactErrors: checkedArtifacts.errors,
                    });
                }
                await this.persistState();
                return {
                    ok: true,
                    stage,
                    taskId,
                    batch: true,
                    results,
                    executorUsed: usedExecutor,
                    ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
                    independenceDegraded,
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            }

            const subjectId = typeof task['subjectId'] === 'string' ? task['subjectId'].trim() : '';
            const lead = this.leads.get(subjectId);
            const history = lead ? null : await this.getHistory();
            const awaitingCandidate =
                !lead && history
                    ? (history.byFindingId.get(subjectId) ?? history.byDirId.get(subjectId))
                    : undefined;
            const isAwaitingExternal = Boolean(
                awaitingCandidate &&
                    awaitingCandidate.meta.status === 'human_takeover' &&
                    awaitingCandidate.meta.verification === 'awaiting',
            );
            if (!lead && !isAwaitingExternal) {
                throw new Error(
                    `verify.subjectId 未在初审阶段登记且非待核验（human_takeover / awaiting）历史问题：${subjectId}`,
                );
            }

            const fallbackNav = lead
                ? { path: lead.path, line: lead.line }
                : {
                      path:
                          awaitingCandidate!.meta.observations.at(-1)?.evidence[0]?.path ??
                          awaitingCandidate!.meta.targetFiles[0]!,
                      line: awaitingCandidate!.meta.observations.at(-1)?.evidence[0]?.line ?? 1,
                  };

            const scenario =
                typeof task['scenario'] === 'string'
                    ? task['scenario'].trim()
                    : 'reachable_behavior';
            if (!scenario || scenario.length > 120 || /\r|\n/.test(scenario)) {
                throw new Error('verify.scenario 必须是简短单行中性场景标识（不超过 120 字符）');
            }
            const navigation = validateVerifyNavigation(task['navigation'], fallbackNav);
            const indexes = parseExpectationIndexes(
                task['expectationIndexes'],
                extraReqs.length,
                'verify.expectationIndexes',
            );
            const taskId = `${stage}-${String(++this.taskSeq)}`;
            const expectedBehavior = isAwaitingExternal
                ? [
                      `请针对场景 ${scenario} 独立核查：在 ${fallbackNav.path}:${String(fallbackNav.line)} 附近，原待核验问题是否已由当前基线代码真正修复（resolved）或仍然成立（confirmed），并给出可回读代码证据。`,
                      ...indexes.map((i) => `额外业务约束：${extraReqs[i]!}`),
                  ]
                : [
                      `请针对场景 ${scenario} 独立核查：在 ${fallbackNav.path}:${String(fallbackNav.line)} 附近是否存在可触发的缺陷或冗余行为。`,
                      ...indexes.map((i) => `额外业务约束：${extraReqs[i]!}`),
                  ];

            const prompt = await renderAuditTemplate('verify', {
                auditId: this.options.auditId,
                baseRevision: this.options.baseRevision,
                scope: this.options.scope || '.',
                vcsType: this.options.vcs.type,
                taskId,
                subjectId,
                question: isAwaitingExternal
                    ? `独立核验 ${fallbackNav.path}:${String(fallbackNav.line)}（场景：${scenario}）在当前基线上是否已解决或仍然存在，并附真实代码证据。`
                    : `核查 ${fallbackNav.path}:${String(fallbackNav.line)}（场景：${scenario}）是否成立，以及实际触发前提与后果。`,
                navigation,
                expectedBehavior,
            });

            let outcome;
            try {
                outcome = await runWithHandoffCleanup(
                    taskId,
                    prompt,
                    isAwaitingExternal ? VERIFY_EXTERNAL_SCHEMA : VERIFY_SCHEMA,
                );
            } catch (error) {
                if (error instanceof AuditStopUnknown) {
                    throw error;
                }
                if (isAwaitingExternal && !signal.aborted) {
                    // 外部完成项独立复核遇到普通异常也计入已尝试，防止定时审查死锁后续全仓 scan（若基线漂移后续 scan 仍会拦截）。
                    this.attemptedExternalVerifications.add(awaitingCandidate!.meta.findingId);
                    this.stageFailures += 1;
                }
                throw error;
            }
            if (isAwaitingExternal && (outcome.ok || outcome.reason !== 'aborted')) {
                // 即使执行器返回失败或证据不足也计入已尝试，避免单条外部核验故障死锁后续全仓 scan。
                this.attemptedExternalVerifications.add(awaitingCandidate!.meta.findingId);
            }
            if (!outcome.ok) {
                this.stageFailures += 1;
                await this.persistState();
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: outcome.reason,
                    diagnostic: outcome.diagnostic,
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            }

            const data = asObj(outcome.output, 'verify.output');
            const rawVerdict = data['verdict'];
            const reason = oneLine(String(data['reason'] ?? ''));
            const [checked, checkedArtifacts] = await Promise.all([
                this.verifyEvidenceList(data['evidence']),
                this.verifyArtifactList(data['artifacts']),
            ]);
            const usedExecutor = outcome.executorUsed ?? runner;
            const independenceDegraded =
                this.scanExecutors.size > 0 && this.scanExecutors.has(usedExecutor);

            if (isAwaitingExternal) {
                if (
                    rawVerdict !== 'confirmed' &&
                    rawVerdict !== 'resolved' &&
                    rawVerdict !== 'refuted' &&
                    rawVerdict !== 'insufficient_evidence'
                ) {
                    return {
                        ok: false,
                        stage,
                        taskId,
                        reason: 'invalid_output',
                        diagnostic: 'verify verdict 非法',
                        circuitOpenRunners: [...this.failedRunners.keys()],
                        clock: this.buildClock(),
                    };
                }
                const evidenceInScope =
                    checked.valid.length > 0 &&
                    scopeCovers(
                        this.options.scope,
                        checked.valid.map((e) => e.path),
                    );
                const mappedVerdict: VerifiedExternalReview['verdict'] =
                    rawVerdict === 'resolved' || rawVerdict === 'refuted'
                        ? evidenceInScope
                            ? 'resolved'
                            : 'unverified'
                        : rawVerdict === 'confirmed'
                          ? evidenceInScope
                              ? 'confirmed'
                              : 'unverified'
                          : 'unverified';
                const extRecord: VerifiedExternalReview = {
                    findingId: awaitingCandidate!.meta.findingId,
                    verdict: mappedVerdict,
                    reason:
                        checked.errors.length > 0
                            ? `${reason}（证据校验提示：${checked.errors.join('；')}）`
                            : reason,
                    evidence: checked.valid,
                    ...(checkedArtifacts.valid.length > 0
                        ? { artifacts: checkedArtifacts.valid }
                        : {}),
                    executor: usedExecutor,
                };
                this.verifiedExternal.set(extRecord.findingId, extRecord);
                if (mappedVerdict === 'confirmed') {
                    this.verified.set(subjectId, {
                        subjectId,
                        verdict: 'confirmed',
                        reason: extRecord.reason,
                        evidence: extRecord.evidence,
                        ...(extRecord.artifacts ? { artifacts: extRecord.artifacts } : {}),
                        executor: extRecord.executor,
                    });
                }
                await this.persistState();
                return {
                    ok: true,
                    stage,
                    taskId,
                    subjectId,
                    findingId: extRecord.findingId,
                    verdict: extRecord.verdict,
                    reason: extRecord.reason,
                    evidence: extRecord.evidence,
                    evidenceErrors: checked.errors,
                    artifacts: checkedArtifacts.valid,
                    artifactErrors: checkedArtifacts.errors,
                    executorUsed: usedExecutor,
                    ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
                    independenceDegraded,
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            }

            if (
                rawVerdict !== 'confirmed' &&
                rawVerdict !== 'refuted' &&
                rawVerdict !== 'insufficient_evidence'
            ) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: 'invalid_output',
                    diagnostic: 'verify verdict 非法',
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            }

            // 证据门控：confirmed 必须具备经 Host 在固定基线核验通过的真实证据且落在 scope 内
            let finalVerdict: VerifiedLead['verdict'] = rawVerdict;
            if (rawVerdict === 'confirmed') {
                if (checked.valid.length === 0) {
                    finalVerdict = 'insufficient_evidence';
                } else if (
                    !scopeCovers(
                        this.options.scope,
                        checked.valid.map((e) => e.path),
                    )
                ) {
                    finalVerdict = 'insufficient_evidence';
                    checked.errors.push(
                        `核验通过的证据路径超出本轮审查范围 "${this.options.scope || '.'}"，已降级为 insufficient_evidence`,
                    );
                }
            }

            const record: VerifiedLead = {
                subjectId,
                verdict: finalVerdict,
                reason:
                    checked.errors.length > 0
                        ? `${reason}（证据校验提示：${checked.errors.join('；')}）`
                        : reason,
                evidence: checked.valid,
                ...(checkedArtifacts.valid.length > 0 ? { artifacts: checkedArtifacts.valid } : {}),
                executor: usedExecutor,
            };
            this.verified.set(subjectId, record);
            await this.persistState();

            return {
                ok: true,
                stage,
                taskId,
                subjectId,
                verdict: record.verdict,
                reason: record.reason,
                evidence: record.evidence,
                evidenceErrors: checked.errors,
                artifacts: checkedArtifacts.valid,
                artifactErrors: checkedArtifacts.errors,
                executorUsed: usedExecutor,
                ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
                independenceDegraded,
                circuitOpenRunners: [...this.failedRunners.keys()],
                clock: this.buildClock(),
            };
        }

        // stage === 'patch'
        if (remainingMs < PATCH_CUTOFF_MS && this.scanCount > 0) {
            return {
                ok: false,
                stage,
                reason: 'timeout',
                diagnostic:
                    '距离审查截止时间已不足 8 分钟，触发死线收缩策略：不再开启新 patch 子阶段，请立即调用 publishAuditArtifacts 交付已确认发现',
                circuitOpenRunners: [...this.failedRunners.keys()],
                clock: this.buildClock(),
            };
        }

        const history = await this.getHistory();

        // 经济模式支持批量生成补丁与批量只读预检（patch.items，单批上限 10 条，单条失败不作废其余合格补丁）
        if (task['items'] !== undefined) {
            if (this.auditMode !== 'economy') {
                throw new Error(
                    '重度模式（deep）不支持 patch.items 批量派发，请逐条派发 patch，或改用经济模式（economy）',
                );
            }
            const maxPatchBatch = PATCH_BATCH_LIMIT[this.auditMode];
            if (
                !Array.isArray(task['items']) ||
                task['items'].length === 0 ||
                task['items'].length > maxPatchBatch
            ) {
                throw new Error(`patch.items 必须是长度为 1–${String(maxPatchBatch)} 的对象数组`);
            }
            if (task['subjectId'] !== undefined) {
                throw new Error('patch.items 与 patch.subjectId 不能同时指定');
            }
            const seenBatchSubjects = new Set<string>();
            const specs: PreparedPatchSpec[] = [];
            for (let idx = 0; idx < task['items'].length; idx += 1) {
                const rawItem = asObj(task['items'][idx], `patch.items[${String(idx)}]`);
                const spec = await this.preparePatchSpec(
                    rawItem,
                    history,
                    `patch.items[${String(idx)}]`,
                );
                if (seenBatchSubjects.has(spec.subjectId)) {
                    throw new Error(`patch.items 包含重复的 subjectId：${spec.subjectId}`);
                }
                seenBatchSubjects.add(spec.subjectId);
                specs.push(spec);
            }

            const taskId = `${stage}-${String(++this.taskSeq)}`;
            const artifactRel = `.ai-review/audits/${this.options.auditId}/stage-${taskId}`;
            const artifactAbs = await createArtifactDirectory(this.options.root, artifactRel);
            let preserveForStopUnknown = false;
            try {
                const reviewers = await this.getReviewers();
                const mergedAllowedPaths = [...new Set(specs.flatMap((s) => s.allowedPaths))];
                const mergedGateCommands = [...new Set(specs.flatMap((s) => s.gateCommands))];
                const mergedAcceptance = specs.flatMap((s) =>
                    s.acceptance.map((a) => `[${s.subjectId}] ${a}`),
                );
                const mergedEvidence = specs.flatMap((s) => s.verified.evidence);

                const prompt = await renderAuditTemplate('patch', {
                    auditId: this.options.auditId,
                    baseRevision: this.options.baseRevision,
                    scope: this.options.scope || '.',
                    vcsType: this.options.vcs.type,
                    taskId,
                    subjectId: specs.map((s) => s.subjectId).join(','),
                    confirmedFact: `经济模式批量补丁生成（共 ${String(specs.length)} 条已确认问题）：请在同一产物目录 ${artifactRel} 中为每条问题各自生成独立完整统一 diff 文件（严禁把多个问题的改动混入同一补丁文件），并按 results[] 逐条返回结果；每条补丁仅可触及各自 item.allowedPaths 范围内的文件。`,
                    evidence: mergedEvidence,
                    auditType: specs[0]!.auditType,
                    allowedPaths: mergedAllowedPaths,
                    acceptance: mergedAcceptance,
                    gateCommands: mergedGateCommands,
                    ownerRouting: { defaultOwner: reviewers.defaultOwner },
                    candidate: {
                        batch: true,
                        artifactDir: artifactAbs,
                        artifactRelDir: artifactRel,
                        items: specs.map((s, idx) => {
                            const suggestedOptionId =
                                s.suggestedOptionId ?? `opt-${String(idx + 1)}`;
                            return {
                                subjectId: s.subjectId,
                                auditType: s.auditType,
                                confirmedFact: s.verified.reason,
                                evidence: s.verified.evidence,
                                allowedPaths: s.allowedPaths,
                                ...(s.newPaths.length > 0 ? { newPaths: s.newPaths } : {}),
                                acceptance: s.acceptance,
                                gateCommands: s.gateCommands,
                                ...(s.approach ? { approach: s.approach } : {}),
                                ...(s.suggestedOptionId
                                    ? { suggestedOptionId: s.suggestedOptionId }
                                    : {}),
                                suggestedPatchFile: `${artifactRel}/${String(idx + 1)}-${s.subjectId.replace(/[^a-z0-9._-]/gi, '_')}-${suggestedOptionId}.patch`,
                                existingIssue: this.formatExistingIssueContext(s),
                            };
                        }),
                    },
                    existingIssue: null,
                });

                const outcome = await runWithHandoffCleanup(
                    taskId,
                    prompt,
                    PATCH_BATCH_SCHEMA,
                    artifactAbs,
                    ECONOMY_BATCH_STAGE_TIMEOUT_MS.patch,
                );
                if (!outcome.ok) {
                    this.stageFailures += 1;
                    await this.persistState();
                    return {
                        ok: false,
                        stage,
                        taskId,
                        batch: true,
                        reason: outcome.reason,
                        diagnostic: outcome.diagnostic,
                        circuitOpenRunners: [...this.failedRunners.keys()],
                        clock: this.buildClock(),
                    };
                }

                const data = asObj(outcome.output, 'patch.batch.output');
                const rawResults = Array.isArray(data['results']) ? data['results'] : [];
                const bySubject = new Map<string, Record<string, unknown>>();
                for (const rawRes of rawResults) {
                    if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) continue;
                    const rec = rawRes as Record<string, unknown>;
                    const sid = typeof rec['subjectId'] === 'string' ? rec['subjectId'].trim() : '';
                    if (sid) bySubject.set(sid, rec);
                }

                const realRoot = await realpath(this.options.root);
                const realArtifactAbs = await realpath(artifactAbs);
                const results = [];
                let registeredTotal = 0;
                let blockedTotal = 0;
                let failedTotal = 0;

                for (const spec of specs) {
                    const rec = bySubject.get(spec.subjectId);
                    if (!rec) {
                        failedTotal += 1;
                        results.push({
                            subjectId: spec.subjectId,
                            ok: false,
                            reason: 'invalid_output',
                            diagnostic: '批量补丁输出缺失该 subjectId 的条目',
                        });
                        continue;
                    }
                    const itemResult = await this.validateAndRegisterPatchOutput(spec, rec, {
                        realRoot,
                        realArtifactAbs,
                    });
                    if (!itemResult.ok) {
                        failedTotal += 1;
                        results.push({
                            subjectId: spec.subjectId,
                            ...itemResult,
                        });
                    } else if (itemResult.status === 'blocked') {
                        blockedTotal += 1;
                        results.push({
                            subjectId: spec.subjectId,
                            ...itemResult,
                        });
                    } else {
                        registeredTotal += 1;
                        results.push({
                            subjectId: spec.subjectId,
                            ...itemResult,
                        });
                    }
                }

                await this.persistState();
                return {
                    ok: true,
                    stage,
                    taskId,
                    batch: true,
                    results,
                    registeredTotal,
                    blockedTotal,
                    failedTotal,
                    executorUsed: outcome.executorUsed ?? runner,
                    ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            } catch (error) {
                if (error instanceof AuditStopUnknown) {
                    preserveForStopUnknown = true;
                }
                throw error;
            } finally {
                if (!preserveForStopUnknown && !this.stopUnknownReason) {
                    await rm(artifactAbs, {
                        recursive: true,
                        force: true,
                        maxRetries: 10,
                        retryDelay: 50,
                    }).catch(() => undefined);
                }
            }
        }

        const spec = await this.preparePatchSpec(task, history, 'patch');
        const taskId = `${stage}-${String(++this.taskSeq)}`;
        const artifactRel = `.ai-review/audits/${this.options.auditId}/stage-${taskId}`;
        const artifactAbs = await createArtifactDirectory(this.options.root, artifactRel);
        let preserveForStopUnknown = false;
        try {
            const reviewers = await this.getReviewers();

            const prompt = await renderAuditTemplate('patch', {
                auditId: this.options.auditId,
                baseRevision: this.options.baseRevision,
                scope: this.options.scope || '.',
                vcsType: this.options.vcs.type,
                taskId,
                subjectId: spec.subjectId,
                confirmedFact: spec.verified.reason,
                evidence: spec.verified.evidence,
                auditType: spec.auditType,
                allowedPaths: spec.allowedPaths,
                acceptance: spec.acceptance,
                gateCommands: spec.gateCommands,
                ownerRouting: { defaultOwner: reviewers.defaultOwner },
                candidate: {
                    artifactDir: artifactAbs,
                    artifactRelDir: artifactRel,
                    ...(spec.newPaths.length > 0 ? { newPaths: spec.newPaths } : {}),
                    ...(spec.approach ? { approach: spec.approach } : {}),
                    ...(spec.suggestedOptionId
                        ? { suggestedOptionId: spec.suggestedOptionId }
                        : {}),
                },
                existingIssue: this.formatExistingIssueContext(spec),
            });

            const outcome = await runWithHandoffCleanup(taskId, prompt, PATCH_SCHEMA, artifactAbs);
            if (!outcome.ok) {
                this.stageFailures += 1;
                await this.persistState();
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: outcome.reason,
                    diagnostic: outcome.diagnostic,
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            }

            const data = asObj(outcome.output, 'patch.output');
            const realRoot = await realpath(this.options.root);
            const realArtifactAbs = await realpath(artifactAbs);
            const itemResult = await this.validateAndRegisterPatchOutput(spec, data, {
                realRoot,
                realArtifactAbs,
            });
            if (!itemResult.ok) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: itemResult.reason,
                    diagnostic: itemResult.diagnostic,
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            }
            if (itemResult.status === 'blocked') {
                return {
                    ok: true,
                    stage,
                    taskId,
                    status: 'blocked',
                    reason: itemResult.reason,
                    tradeoff: itemResult.tradeoff,
                    executorUsed: outcome.executorUsed ?? runner,
                    circuitOpenRunners: [...this.failedRunners.keys()],
                    clock: this.buildClock(),
                };
            }

            await this.persistState();
            return {
                ok: true,
                stage,
                taskId,
                status: 'ready',
                optionId: itemResult.optionId,
                registeredCount: itemResult.registeredCount,
                patchStats: itemResult.patchStats,
                executorUsed: outcome.executorUsed ?? runner,
                ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
                circuitOpenRunners: [...this.failedRunners.keys()],
                clock: this.buildClock(),
            };
        } catch (error) {
            if (error instanceof AuditStopUnknown) {
                preserveForStopUnknown = true;
            }
            throw error;
        } finally {
            // I18：无论 patch 阶段正常返回或抛异常均清理临时目录 stage-<taskId>；仅 AuditStopUnknown 保留现场勿删。
            if (!preserveForStopUnknown && !this.stopUnknownReason) {
                await rm(artifactAbs, {
                    recursive: true,
                    force: true,
                    maxRetries: 10,
                    retryDelay: 50,
                }).catch(() => undefined);
            }
        }
    }

    /** 核查 patch.allowedPaths 在审查基线上的真实存在性，拦截全量臆测路径并向子代理显式标注尚不存在的新建路径。 */
    private async inspectPatchAllowedPaths(
        allowedPaths: readonly string[],
        fieldPrefix: string,
    ): Promise<{ existingPaths: string[]; newPaths: string[] }> {
        const checks = await Promise.all(
            allowedPaths.map(async (p) => {
                const text = await this.options.vcs
                    .readFileAt(this.options.baseRevision, p)
                    .catch(() => null);
                return { path: p, exists: text !== null };
            }),
        );
        const existingPaths = checks.filter((c) => c.exists).map((c) => c.path);
        const newPaths = checks.filter((c) => !c.exists).map((c) => c.path);
        if (existingPaths.length === 0) {
            throw new Error(
                `${fieldPrefix}.allowedPaths 中没有任何文件存在于审查基线 ${this.options.baseRevision}（${allowedPaths.join(', ')}），请先核实仓库真实源码与测试路径后再派发`,
            );
        }
        return { existingPaths, newPaths };
    }

    private async preparePatchSpec(
        rawTask: Record<string, unknown>,
        history: AuditHistorySnapshot,
        fieldPrefix: string,
    ): Promise<PreparedPatchSpec> {
        const subjectId =
            typeof rawTask['subjectId'] === 'string' ? rawTask['subjectId'].trim() : '';
        const verified = this.verified.get(subjectId);
        if (!verified || verified.verdict !== 'confirmed') {
            throw new Error(
                `${fieldPrefix}.subjectId 必须先经独立复核确认（confirmed）：${subjectId}`,
            );
        }
        const auditType =
            typeof rawTask['auditType'] === 'string'
                ? (rawTask['auditType'].trim() as AuditType)
                : 'bugfix';
        if (!AUDIT_TYPES.includes(auditType)) {
            throw new Error(`${fieldPrefix}.auditType 非法：${auditType}`);
        }
        const allowedPaths = asStrArray(rawTask['allowedPaths'], `${fieldPrefix}.allowedPaths`);
        if (
            allowedPaths.length === 0 ||
            allowedPaths.some((p) => !validSourcePath(p) || !withinScope(this.options.scope, p))
        ) {
            throw new Error(`${fieldPrefix}.allowedPaths 必须是非空且位于审查范围内的合法业务路径`);
        }
        const { existingPaths, newPaths } = await this.inspectPatchAllowedPaths(
            allowedPaths,
            fieldPrefix,
        );
        const gateCommands = asStrArray(rawTask['gateCommands'], `${fieldPrefix}.gateCommands`);
        if (gateCommands.length === 0) {
            throw new Error(`${fieldPrefix}.gateCommands 必须至少包含一条非空门禁命令`);
        }
        const gateLintIssues = await lintGateCommandsStatic(
            this.options.root,
            gateCommands,
            allowedPaths,
        );
        if (gateLintIssues.length > 0) {
            throw new Error(
                `${fieldPrefix}.gateCommands 静态预检未通过（请核对仓库根目录及子包真实构建/测试脚本后重试）：${gateLintIssues.map((i) => i.message).join('；')}`,
            );
        }
        const acceptance = asStrArray(rawTask['acceptance'] ?? [], `${fieldPrefix}.acceptance`);
        const requestedFindingId =
            typeof rawTask['findingId'] === 'string' && rawTask['findingId'].trim()
                ? rawTask['findingId'].trim()
                : undefined;
        if (requestedFindingId && !FINDING_ID_PATTERN.test(requestedFindingId)) {
            throw new Error(`${fieldPrefix}.findingId 格式非法：${requestedFindingId}`);
        }
        const existing = requestedFindingId
            ? history.byFindingId.get(requestedFindingId)
            : undefined;
        const retiredSet = existing
            ? new Set<string>([
                  ...retiredOptionIds(existing.meta),
                  ...(existing.meta.status === 'closed'
                      ? existing.meta.options.map((o) => o.id)
                      : []),
                  ...existing.meta.approvalHistory.map((h) => h.optionId),
              ])
            : new Set<string>();
        const existingProposals = this.proposalsBySubject.get(subjectId) ?? [];
        if (existingProposals.length >= 2) {
            throw new Error(`问题 ${subjectId} 本轮已登记 2 个有效补丁方案，已达上限`);
        }
        const approach =
            typeof rawTask['approach'] === 'string' && rawTask['approach'].trim()
                ? rawTask['approach'].trim()
                : undefined;
        const suggestedOptionId =
            typeof rawTask['optionId'] === 'string' && rawTask['optionId'].trim()
                ? rawTask['optionId'].trim()
                : undefined;
        return {
            subjectId,
            verified,
            auditType,
            allowedPaths,
            existingPaths,
            newPaths,
            gateCommands,
            acceptance,
            ...(requestedFindingId ? { requestedFindingId } : {}),
            existing,
            retiredSet,
            ...(approach ? { approach } : {}),
            ...(suggestedOptionId ? { suggestedOptionId } : {}),
        };
    }

    private formatExistingIssueContext(spec: PreparedPatchSpec): Record<string, unknown> | null {
        if (!spec.existing) return null;
        return {
            id: spec.existing.id,
            findingId: spec.existing.meta.findingId,
            status: spec.existing.meta.status,
            pause: spec.existing.meta.pause,
            verification: spec.existing.meta.verification,
            guard: {
                expectedRevision: spec.existing.meta.recordRevision,
                expectedOwner: spec.existing.meta.owner,
                expectedUpdatedAt: spec.existing.meta.updatedAt,
            },
            optionIds: spec.existing.meta.options.map((o) => o.id),
            currentPatches: Object.fromEntries(
                spec.existing.meta.options.map((o) => [o.id, o.currentPatch]),
            ),
            retiredOptionIds: [...spec.retiredSet],
            bannedOptionPatches: [...bannedOptionPatches(spec.existing.meta)],
            recentFailedAttempts: spec.existing.meta.repairAttempts
                .filter((a) => a.result === 'verification_failed')
                .slice(-3)
                .map((a) => ({
                    optionId: a.optionId,
                    patchId: a.patchId,
                    at: a.at,
                    evidence: a.evidence.slice(0, 300),
                })),
        };
    }

    /** 对单条补丁输出执行强校验、只读基线应用预检（I18）并登记到本轮提案表；不直接抛异常以支持批量部分成功。 */
    private async validateAndRegisterPatchOutput(
        spec: PreparedPatchSpec,
        data: Record<string, unknown>,
        ctx: {
            realRoot: string;
            realArtifactAbs: string;
        },
    ): Promise<
        | { ok: true; status: 'blocked'; reason: string; tradeoff: string }
        | {
              ok: true;
              status: 'ready';
              optionId: string;
              registeredCount: number;
              patchStats: ReturnType<typeof parsePatch>['stats'];
          }
        | { ok: false; reason: 'invalid_output'; diagnostic: string }
    > {
        if (data['status'] === 'blocked') {
            return {
                ok: true,
                status: 'blocked',
                reason: oneLine(String(data['reason'] ?? '无法生成安全补丁')),
                tradeoff: oneLine(String(data['tradeoff'] ?? '')),
            };
        }

        const existingProposals = this.proposalsBySubject.get(spec.subjectId) ?? [];
        const optionId = typeof data['optionId'] === 'string' ? data['optionId'].trim() : '';
        if (!optionId || !OPTION_ID_PATTERN.test(optionId)) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `patch 返回的 optionId 缺失或格式非法（须匹配 ^[a-z0-9][a-z0-9-]{0,63}$）：${optionId || '(空)'}；未占用方案名额，可修正重交`,
            };
        }
        if (spec.retiredSet.has(optionId)) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `optionId（${optionId}）已在该问题的历史周期中退役，不得复用；未占用方案名额，请换用新 optionId 重交`,
            };
        }
        if (existingProposals.some((p) => p.proposal.optionId === optionId)) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `同轮已登记过 optionId=${optionId} 的方案，互斥备选须使用不同 optionId；未占用额外名额`,
            };
        }
        if (spec.existing && spec.existing.meta.status !== 'closed') {
            const mergedOptionIds = new Set([
                ...spec.existing.meta.options.map((o) => o.id),
                ...existingProposals.map((p) => p.proposal.optionId),
                optionId,
            ]);
            if (mergedOptionIds.size > 2) {
                return {
                    ok: false,
                    reason: 'invalid_output',
                    diagnostic: `跨轮更新问题 ${spec.existing.meta.findingId} 时，已有方案与新增方案总数超过 2 个上限（当前已有：${spec.existing.meta.options.map((o) => o.id).join(', ')}）`,
                };
            }
        }

        const normalizeCmp = (p: string): string =>
            process.platform === 'win32' ? p.toLowerCase() : p;
        const isInsideDir = (baseDir: string, candidate: string): boolean => {
            const rel = path.relative(normalizeCmp(baseDir), normalizeCmp(candidate));
            return (
                Boolean(rel) &&
                rel !== '..' &&
                !rel.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(rel)
            );
        };
        const patchPathRaw = typeof data['patchPath'] === 'string' ? data['patchPath'].trim() : '';
        let patchAbs = patchPathRaw ? path.resolve(ctx.realRoot, patchPathRaw) : '';
        if (patchPathRaw && path.isAbsolute(patchPathRaw)) {
            const configuredRoot = path.resolve(this.options.root);
            if (isInsideDir(configuredRoot, patchAbs)) {
                const relFromConfiguredRoot = path.relative(configuredRoot, patchAbs);
                patchAbs = path.resolve(ctx.realRoot, relFromConfiguredRoot);
            }
        }
        const realPatchAbs = patchAbs ? await realpath(patchAbs).catch(() => null) : null;
        if (!patchPathRaw || !realPatchAbs || !isInsideDir(ctx.realArtifactAbs, realPatchAbs)) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `patchPath 必须位于本阶段产物目录内：${patchPathRaw}`,
            };
        }

        const patchPathRel = path.relative(ctx.realRoot, realPatchAbs).split(path.sep).join('/');
        const patchRead = await auditFiles(this.options.root, {
            op: 'read',
            paths: [patchPathRel],
        }).catch(() => null);
        const patchBytes = patchRead?.bytes ?? null;
        if (!patchBytes || patchBytes.length === 0) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: '补丁文件不存在或为空',
            };
        }
        const patchText = patchBytes.toString('utf8');
        const parsedPatch = parsePatch(patchText);
        if (parsedPatch.unsafeModes.length > 0) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `补丁包含禁止的文件模式（${parsedPatch.unsafeModes.join(', ')}），禁止符号链接或子模块变更`,
            };
        }
        const allowedSet = new Set(spec.allowedPaths);
        if (
            parsedPatch.paths.length === 0 ||
            parsedPatch.paths.some(
                (p) => !validSourcePath(p) || isAiReviewPath(p) || !allowedSet.has(p),
            )
        ) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `补丁触及了允许范围之外或禁止路径（补丁路径：${parsedPatch.paths.join(', ') || '(空)'}；允许路径：${spec.allowedPaths.join(', ')}）`,
            };
        }

        // I18：仅做不改写业务文件的只读应用预检，严禁应用补丁或跑修复门禁！
        const precheck = await this.options.vcs.checkPatch(patchAbs);
        if (!precheck.ok) {
            return {
                ok: false,
                reason: 'invalid_output',
                diagnostic: `补丁在基线 ${this.options.baseRevision} 只读应用预检失败：${precheck.message}；未占用名额，可修正重交`,
            };
        }

        const rawConf =
            typeof data['confidence'] === 'number' && Number.isFinite(data['confidence'])
                ? data['confidence']
                : 80;
        const confidence = Number.isInteger(rawConf)
            ? Math.max(0, Math.min(1, rawConf / 100))
            : Math.max(0, Math.min(1, rawConf));
        const humanDecisions: HumanDecision[] = Array.isArray(data['humanDecisions'])
            ? (data['humanDecisions'] as unknown[])
                  .filter((d): d is Record<string, unknown> =>
                      Boolean(d && typeof d === 'object' && !Array.isArray(d)),
                  )
                  .map((d, idx) => ({
                      id:
                          typeof d['id'] === 'string' && d['id'].trim()
                              ? d['id'].trim()
                              : `h${String(idx + 1)}`,
                      question: oneLine(String(d['question'] ?? '')),
                      ...(typeof d['note'] === 'string' && d['note'].trim()
                          ? { note: oneLine(d['note']) }
                          : {}),
                  }))
                  .filter((d) => d.question.length > 0)
            : [];

        const proposal: PublishedPatchProposal = {
            optionId,
            title: oneLine(String(data['title'] ?? data['summary'] ?? optionId)) || optionId,
            tradeoff:
                oneLine(String(data['tradeoff'] ?? data['reason'] ?? '见方案说明')) || '见方案说明',
            confidence,
            auditType: spec.auditType,
            gateChecks: spec.gateCommands,
            humanDecisions,
            patchText,
            patchBytes,
            summary: oneLine(String(data['summary'] ?? '')),
        };

        const list = this.proposalsBySubject.get(spec.subjectId) ?? [];
        list.push({
            subjectId: spec.subjectId,
            ...(spec.requestedFindingId ? { findingId: spec.requestedFindingId } : {}),
            proposal,
        });
        this.proposalsBySubject.set(spec.subjectId, list);

        return {
            ok: true,
            status: 'ready',
            optionId,
            registeredCount: list.length,
            patchStats: parsedPatch.stats,
        };
    }

    async publish(rawPublication: unknown, _signal: AbortSignal): Promise<unknown> {
        if (this.stopUnknownReason) {
            throw new AuditStopUnknown(this.stopUnknownReason);
        }
        if (this.dirtyWorkspaceReason) {
            throw new Error(this.dirtyWorkspaceReason);
        }
        if (this.published) throw new Error('本轮审查已发布，不能重复发布');
        if (this.activeWork) {
            throw new Error(
                `本轮审查正在执行 ${this.activeWork}，同一审查会话必须严格串行执行阶段与发布`,
            );
        }
        if (this.scanCount === 0 && this.verifiedExternal.size === 0) {
            throw new Error('发布前至少需要完成一次初审（scan）');
        }
        this.activeWork = 'publish';
        try {
            return await this.publishExclusive(rawPublication, _signal);
        } catch (error) {
            if (error instanceof AuditStopUnknown) {
                this.stopUnknownReason = error.message;
            }
            throw error;
        } finally {
            if (!this.stopUnknownReason) {
                this.activeWork = null;
            }
        }
    }

    private async publishExclusive(
        rawPublication: unknown,
        _signal: AbortSignal,
    ): Promise<unknown> {
        const pub = asObj(rawPublication, 'publication');
        const rawFindings = Array.isArray(pub['findings']) ? pub['findings'] : [];
        const coverageLines = asStrArray(pub['coverage'] ?? [], 'coverage');
        const requirementLines = asStrArray(pub['requirements'] ?? [], 'requirements');
        const historyLines = asStrArray(pub['history'] ?? [], 'history');

        const [history, reviewers] = await Promise.all([this.getHistory(), this.getReviewers()]);

        // SPEC §5.6 硬门禁 1：scope 内存在历史记录却从未调用 queryAuditHistory 时拒绝发布（可重试错误）。
        if (history.historyCount > 0 && this.historyQueryCount === 0) {
            throw new Error(
                `本轮审查范围存在 ${String(history.historyCount)} 条历史记录（含开放/待核验/拒绝记忆），发布前必须先调用 queryAuditHistory 查阅历史决策后再重新提交发布`,
            );
        }

        const existingDirIds = new Set(
            await this.options.store.listCandidateIds(this.options.source),
        );
        const findings: PublishedFindingInput[] = [];

        for (const rawItem of rawFindings) {
            const item = asObj(rawItem, 'findings[]');
            const subjectId = typeof item['subjectId'] === 'string' ? item['subjectId'].trim() : '';
            const verified = this.verified.get(subjectId);
            if (!verified || verified.verdict !== 'confirmed') {
                throw new Error(`发布发现 ${subjectId} 未通过独立复核 confirmed`);
            }

            const rawKind = typeof item['kind'] === 'string' ? item['kind'].trim() : '';
            const issueKind: IssueKind =
                rawKind === 'A' || rawKind === 'repair' ? 'repair' : 'confirm';
            if (!ISSUE_KINDS.includes(issueKind)) throw new Error(`非法分类：${rawKind}`);

            const priority = (
                typeof item['priority'] === 'string' ? item['priority'].trim() : 'P2'
            ) as ReviewPriority;
            if (!REVIEW_PRIORITIES.includes(priority)) throw new Error(`非法优先级：${priority}`);

            const rawFindingId =
                typeof item['findingId'] === 'string' && item['findingId'].trim()
                    ? item['findingId'].trim()
                    : subjectId
                          .toLowerCase()
                          .replace(/[^a-z0-9-]+/g, '-')
                          .replace(/^-+|-+$/g, '');
            if (!FINDING_ID_PATTERN.test(rawFindingId)) {
                throw new Error(`findingId 格式非法：${rawFindingId}`);
            }

            const existingIssue = history.byFindingId.get(rawFindingId);
            const registeredProposals = (this.proposalsBySubject.get(subjectId) ?? []).map(
                (r) => r.proposal,
            );
            const effectiveKind: IssueKind =
                issueKind === 'repair' && registeredProposals.length === 0 ? 'confirm' : issueKind;
            const dependsOnRaw =
                typeof item['dependsOn'] === 'string' && item['dependsOn'].trim()
                    ? item['dependsOn'].trim()
                    : null;
            const unresolvedDependsOn =
                dependsOnRaw && !history.closedFindingIds.has(dependsOnRaw) ? dependsOnRaw : null;

            // 若前置依赖尚未关闭，即使产出了提案也不允许作为 repair 发布，降级保留为带 depends_on 的 confirm 文字方案
            let finalKind: IssueKind = effectiveKind;
            let finalProposals = effectiveKind === 'repair' ? registeredProposals : [];
            if (unresolvedDependsOn) {
                finalKind = 'confirm';
                finalProposals = [];
            }
            // SPEC §4.1：既有 rejected 问题追加新证据观察时冻结既有方案/补丁，不附加新补丁
            if (existingIssue?.meta.status === 'rejected') {
                finalProposals = [];
            }

            const auditType = (
                typeof item['auditType'] === 'string' &&
                AUDIT_TYPES.includes(item['auditType'].trim() as AuditType)
                    ? item['auditType'].trim()
                    : (finalProposals[0]?.auditType ?? 'bugfix')
            ) as AuditType;
            const rawTitle = oneLine(String(item['title'] ?? rawFindingId));
            const explicitModule =
                typeof item['module'] === 'string' && item['module'].trim()
                    ? item['module'].trim()
                    : undefined;

            // SPEC §4.6 / AC-MEMORY-01 硬门禁 2：对全部新发现前置执行负向记忆同指纹查重，阻断窗口内重复提报（含 confirm/deferred）。
            if (!existingIssue) {
                const candidateTargets = [
                    ...new Set([
                        ...verified.evidence.map((e) => e.path),
                        ...finalProposals.flatMap((p) => parsePatch(p.patchText).paths),
                    ]),
                ];
                const resolvedMod = resolveIssueModule({
                    ...(explicitModule ? { module: explicitModule } : {}),
                    title: rawTitle,
                    targetFiles: candidateTargets,
                });
                const fullTitle = ensureModuleTitlePrefix(resolvedMod, rawTitle);
                const dup = findDuplicateRejection(
                    {
                        id: '',
                        meta: {
                            findingId: rawFindingId,
                            module: resolvedMod,
                            targetFiles: candidateTargets,
                            auditType,
                            title: fullTitle,
                        },
                    },
                    history.allCandidates,
                    reviewers.rejectionMemoryDays,
                );
                if (dup) {
                    throw new Error(
                        `新发现 ${rawFindingId} 命中负向记忆窗口内同指纹拒绝记录，拒绝重复发布：原记录 ${dup.candidateId}（findingId=${dup.findingId}，rejectedAt=${dup.rejectedAt}，category=${dup.category}，reason=${dup.reason}）`,
                    );
                }
            }

            const baseRepairPlan = String(item['repairPlan'] ?? item['decision'] ?? '').trim();
            const artifactNote =
                verified.artifacts && verified.artifacts.length > 0
                    ? `归档取证产物：${verified.artifacts.map((a) => `${a.path}（${a.summary}）`).join('；')}`
                    : '';
            const repairPlan = artifactNote
                ? baseRepairPlan
                    ? `${baseRepairPlan}\n\n${artifactNote}`
                    : artifactNote
                : baseRepairPlan;

            findings.push({
                findingId: rawFindingId,
                title: rawTitle,
                ...(explicitModule ? { module: explicitModule } : {}),
                auditType,
                issueKind: finalKind,
                dependsOn: finalKind === 'confirm' ? unresolvedDependsOn : null,
                priority,
                reason: verified.reason,
                problemSummary: oneLine(String(item['summary'] ?? verified.reason)),
                rootCause: oneLine(String(item['rootCause'] ?? verified.reason)),
                repairPlan,
                tags: Array.isArray(item['tags']) ? asStrArray(item['tags'], 'tags') : [],
                evidence: verified.evidence,
                proposals: finalProposals,
            });
        }

        // 校验外部人工完成项复核结论（reviewedFindings）：I20 要求 resolved / confirmed 必须经独立 verify 阶段核验通过。
        const reviewedExternal: ReviewedExternalFindingInput[] = [];
        if (Array.isArray(pub['reviewedFindings'])) {
            for (const rawRev of pub['reviewedFindings']) {
                const rev = asObj(rawRev, 'reviewedFindings[]');
                const rawRef =
                    typeof rev['findingId'] === 'string' && rev['findingId'].trim()
                        ? rev['findingId'].trim()
                        : typeof rev['id'] === 'string'
                          ? rev['id'].trim()
                          : '';
                const matchedExisting =
                    history.byFindingId.get(rawRef) ?? history.byDirId.get(rawRef);
                const findingId = matchedExisting?.meta.findingId ?? rawRef;
                const status = rev['status'];
                const requestedVerdict: ReviewedExternalFindingInput['verdict'] =
                    status === 'resolved'
                        ? 'resolved'
                        : status === 'confirmed'
                          ? 'confirmed'
                          : 'unverified';
                const verifiedExt = this.verifiedExternal.get(findingId);
                const verifiedLead =
                    this.verified.get(findingId) ??
                    (matchedExisting ? this.verified.get(matchedExisting.id) : undefined);

                if (requestedVerdict === 'resolved' || requestedVerdict === 'confirmed') {
                    if (verifiedExt && verifiedExt.verdict === requestedVerdict) {
                        reviewedExternal.push({
                            findingId,
                            verdict: verifiedExt.verdict,
                            reason: oneLine(String(rev['reason'] ?? verifiedExt.reason)),
                            evidence: verifiedExt.evidence,
                        });
                        continue;
                    }
                    if (
                        requestedVerdict === 'confirmed' &&
                        verifiedLead &&
                        verifiedLead.verdict === 'confirmed'
                    ) {
                        reviewedExternal.push({
                            findingId,
                            verdict: 'confirmed',
                            reason: oneLine(String(rev['reason'] ?? verifiedLead.reason)),
                            evidence: verifiedLead.evidence,
                        });
                        continue;
                    }
                    throw new Error(
                        `外部完成项 ${findingId} 声明结论 ${requestedVerdict} 但尚未通过独立 verify 阶段核验，请先调用 runAuditStage(stage="verify", subjectId="${findingId}") 独立核验`,
                    );
                }

                if (this.options.trigger === 'scheduled') {
                    if (status !== 'unverified') {
                        throw new Error(
                            `定时审查中外部完成项 ${findingId} 的 reviewedFindings.status 非法：${String(status ?? '(空)')}（须为 resolved / confirmed / unverified）`,
                        );
                    }
                    const rawReason =
                        typeof rev['reason'] === 'string' ? oneLine(rev['reason']) : '';
                    if (!rawReason) {
                        throw new Error(
                            `定时审查中外部完成项 ${findingId} 标记为 unverified 时必须附具体未核验理由（reason）`,
                        );
                    }
                }

                const rawEv = rev['evidence']
                    ? Array.isArray(rev['evidence'])
                        ? rev['evidence']
                        : [rev['evidence']]
                    : [];
                const checked = await this.verifyEvidenceList(rawEv);
                reviewedExternal.push({
                    findingId,
                    verdict: 'unverified',
                    reason: oneLine(String(rev['reason'] ?? '外部完成项暂未完成独立核验')),
                    evidence: checked.valid,
                });
            }
        }

        // AC-CENTRAL-SCHEDULE-06 / SPEC §9.11：定时审查发布前须核验全部范围内待核验外部完成项（human_takeover + verification=awaiting）与开放/到期暂停项均已留痕交代。
        if (this.options.trigger === 'scheduled') {
            if (history.awaitingVerification.length > 0) {
                const coveredIds = new Set(reviewedExternal.map((item) => item.findingId));
                const missing = history.awaitingVerification
                    .map((item) => item.findingId)
                    .filter((fid) => !coveredIds.has(fid));
                if (missing.length > 0) {
                    throw new Error(
                        `定时审查发布前必须在 reviewedFindings 中交代全部本轮范围内的待核验外部完成项（resolved / confirmed 须经独立 verify，或显式 unverified 附理由）：缺失 ${missing.join(', ')}`,
                    );
                }
            }
            if (
                (history.summary.counts.open > 0 || history.summary.counts.duePaused > 0) &&
                historyLines.length === 0
            ) {
                throw new Error(
                    `定时审查范围存在开放或到期暂停历史项（开放 ${String(history.summary.counts.open)}、到期暂停 ${String(history.summary.counts.duePaused)}），发布前必须在 history 中交代跟进结果或未覆盖理由`,
                );
            }
        }

        const archive = new AuditArchive(this.options.root);
        const existingAudits = await archive.list(this.options.source);
        const previousAudit =
            existingAudits.find((a) => !a.parseError && a.auditId !== this.options.auditId)
                ?.auditId ?? null;

        const unverifiedIds = [...this.leads.keys()].filter((id) => !this.verified.has(id));
        const modeLabel =
            this.auditMode === 'deep'
                ? '审查模式：重度模式（deep，逐条独立复核与逐条补丁）'
                : '审查模式：经济模式（economy，批量独立复核与批量补丁预检）';
        const finalCoverageLines = coverageLines.some((line) => line.includes('审查模式：'))
            ? [...coverageLines]
            : [modeLabel, ...coverageLines];
        if (
            unverifiedIds.length > 0 &&
            !finalCoverageLines.some((line) => line.includes('未完成独立复核'))
        ) {
            finalCoverageLines.push(
                `未完成独立复核的悬置线索（未采信为正式问题）：${unverifiedIds.join(', ')}`,
            );
        }

        const built = await buildIssuePublication(this.options.root, {
            auditId: this.options.auditId,
            baseRevision: this.options.baseRevision,
            scope: this.options.scope || '.',
            trigger: this.options.trigger,
            previousAudit,
            reviewers,
            existingByFindingId: history.byFindingId,
            existingDirIds,
            ...(this.options.source ? { source: this.options.source } : {}),
            findings,
            reviewedExternal,
            coverageLines: finalCoverageLines,
            requirementLines,
            historyLines,
        });

        await publishStageArtifacts(
            this.options.root,
            built.reportPath,
            built.reportText,
            built.candidates,
            async (manifest) => {
                await this.options.onSeal?.(manifest, built.auditMeta.issues);
            },
        );

        this.published = true;
        await AuditStageSession.clearPersistedState(this.options.stateFilePath);
        this.emitStageLog(
            `已发布本轮审查产物（${String(built.auditMeta.issues.length)} 条问题，报告 ${built.reportPath}）`,
            { issues: built.auditMeta.issues.length, reportPath: built.reportPath },
        );
        return {
            ok: true,
            reportPath: built.reportPath,
            issues: built.auditMeta.issues,
            overview: built.overview,
            clock: this.buildClock(),
        };
    }
}
