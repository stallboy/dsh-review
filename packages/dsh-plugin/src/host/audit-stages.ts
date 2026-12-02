/**
 * 分阶段审查状态机（scan → verify → patch → publish）：
 * - patch 阶段派发注入既有问题身份/optionIds/currentPatches/guard，并在登记前校验 optionId（畸形输出不占死 2 方案名额）；
 * - verify 阶段强制白名单校验任务入参，阻断初审推理、分级或修复建议透传；
 * - 外部专业执行器可用时优先调起，不可用时优雅降级为本 Harness 独立子代理（dsh-subagent）；
 * - I18：每个子阶段交接前强制还原所有非 .ai-review/ 业务改动、清空 .tmp/ 并核验工作区干净。
 */

import { readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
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
} from './audit-stage-runner.js';
import { AUDIT_TYPES, ISSUE_KINDS, REVIEW_PRIORITIES } from './frontmatter.js';
import { FINDING_ID_PATTERN, OPTION_ID_PATTERN } from './invariants.js';
import { retiredOptionIds } from './issue-review.js';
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
import type { SharedCandidateSource } from './shared-facts.js';
import type { ReviewStore } from './store.js';
import type { VcsAdapter } from './vcs.js';
import type {
    AuditType,
    HumanDecision,
    IssueEvidence,
    IssueKind,
    ReviewPriority,
} from './types.js';

interface LeadRecord {
    leadId: string;
    entry: string;
    path: string;
    line: number;
    precondition: string;
    expected: string;
    impact: string;
}

interface VerifiedLead {
    subjectId: string;
    verdict: 'confirmed' | 'refuted' | 'insufficient_evidence';
    reason: string;
    evidence: IssueEvidence[];
    executor: AuditExecutor;
}

interface VerifiedExternalReview {
    findingId: string;
    verdict: 'confirmed' | 'resolved' | 'unverified';
    reason: string;
    evidence: IssueEvidence[];
    executor: AuditExecutor;
}

interface RegisteredProposal {
    subjectId: string;
    findingId?: string;
    proposal: PublishedPatchProposal;
}

export interface AuditStageSessionOptions {
    auditId: string;
    root: string;
    scope: string;
    baseRevision: string;
    svnUrl?: string;
    trigger: AuditTrigger;
    owner: string;
    note: string;
    deadlineAt: string;
    vcs: VcsAdapter;
    store: ReviewStore;
    source?: SharedCandidateSource;
    stageExecutors: readonly string[];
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
                },
                required: ['leadId', 'entry', 'path', 'line', 'precondition', 'expected', 'impact'],
            },
        },
        coverage: { type: 'array', items: { type: 'string' } },
        limits: { type: 'array', items: { type: 'string' } },
    },
    required: ['leads', 'coverage', 'limits'],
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
    },
    required: ['verdict', 'reason', 'evidence'],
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
]);
const ALLOWED_NAVIGATION_KEYS = new Set(['path', 'line', 'symbol']);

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
    /** 记录本轮已尝试独立 verify 的 awaiting_verification 项（含失败/证据不足，防止定时审查死锁 scan）。 */
    private readonly attemptedExternalVerifications = new Set<string>();
    private readonly proposalsBySubject = new Map<string, RegisteredProposal[]>();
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
        const probe = probeStageExecutors(this.options.stageExecutors, this.options.dshCommand);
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
            deadlineAt: this.options.deadlineAt,
            reportPath,
            executionMode,
            availableRunners: probe.availableRunners,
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

    async queryHistory(rawQuery?: AuditHistoryQueryParams | string): Promise<unknown> {
        const params = parseAuditHistoryQueryParams(rawQuery);
        const history = await this.getHistory();
        this.historyQueryCount += 1;
        return queryAuditHistoryEnvelope(
            history.allCandidates,
            this.options.scope,
            params,
            history.windowDays,
        );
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

    /** I18：子阶段交接前强制还原所有非 .ai-review/ 改动、清空 .ai-review/.tmp/ 并核验业务工作区干净；失败时置粘滞脏态阻断后续阶段与发布。 */
    private async cleanupAfterSubStage(): Promise<void> {
        try {
            await this.options.vcs.revertBusinessWorkspace();
            await rm(path.join(this.options.root, '.ai-review', '.tmp'), {
                recursive: true,
                force: true,
                maxRetries: 10,
                retryDelay: 50,
            });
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
        // AC-RUNNER-01：强制执行 stageExecutors 白名单；配置为 [] 时严禁唤起外部 CLI，直接改用 dsh-subagent。
        const allowedExternal = new Set(
            this.options.stageExecutors
                .map(normalizeExecutorName)
                .filter((name) => name !== 'dsh-subagent'),
        );
        let runner: AuditExecutor = requestedNormalized;
        let whitelistDegradedFrom: AuditExecutor | undefined;
        if (runner !== 'dsh-subagent' && !allowedExternal.has(runner)) {
            whitelistDegradedFrom = runner;
            runner = 'dsh-subagent';
            this.options.onLog?.(
                `[降级] 请求的外部执行器 ${whitelistDegradedFrom} 未在 stageExecutors 白名单中，自动改用本 Harness 独立子代理 dsh-subagent`,
            );
        }
        const taskId = `${stage}-${String(++this.taskSeq)}`;
        const remainingMs = Math.max(10_000, Date.parse(this.options.deadlineAt) - Date.now());
        const execute = this.options.executor ?? executeAuditCli;

        const runWithHandoffCleanup = async (
            prompt: string,
            schema: Record<string, unknown>,
            artifactDir?: string,
        ) => {
            let stopUnknown = false;
            let cleanupAttempted = false;
            let skipCatchCleanup = false;
            await this.options.onStageStateChange?.(true);
            try {
                const outcome = await execute({
                    stage,
                    runner,
                    cwd: this.options.root,
                    ...(artifactDir ? { artifactDir } : {}),
                    prompt,
                    schema,
                    timeoutMs: Math.min(remainingMs, 60 * 60_000),
                    signal,
                    ...(this.options.dshCommand ? { dshCommand: this.options.dshCommand } : {}),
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
            // AC-CENTRAL-SCHEDULE-06 / SPEC §9.11：定时审查存在待跟进历史项时，须先查历史并对范围内 awaiting_verification 项派发独立 verify，再进入全仓 scan。
            if (this.options.trigger === 'scheduled') {
                const history = await this.getHistory();
                const { open, dueDeferred, awaitingVerification } = history.summary.counts;
                const hasFollowUpHistory = open > 0 || dueDeferred > 0 || awaitingVerification > 0;
                if (hasFollowUpHistory && this.historyQueryCount === 0) {
                    throw new Error(
                        `定时审查范围存在待跟进历史项（开放 ${String(open)}、到期延期 ${String(dueDeferred)}、待核验外部完成 ${String(awaitingVerification)}），派发全仓 scan 前必须先调用 queryAuditHistory 查阅并覆盖历史待跟进项`,
                    );
                }
                if (history.awaitingVerification.length > 0) {
                    const pendingAwaiting = history.awaitingVerification
                        .map((item) => item.findingId)
                        .filter((fid) => !this.attemptedExternalVerifications.has(fid));
                    if (pendingAwaiting.length > 0) {
                        throw new Error(
                            `定时审查派发全仓 scan 前必须先对本轮范围内的待核验外部完成项（awaiting_verification）派发独立 verify：尚未核验 ${pendingAwaiting.join(', ')}`,
                        );
                    }
                }
            }

            const taskScope = asStrArray(
                task['taskScope'] ?? [this.options.scope || '.'],
                'taskScope',
            );
            for (const p of taskScope) {
                if (p !== '.' && (!validSourcePath(p) || !withinScope(this.options.scope, p))) {
                    throw new Error(`scan.taskScope 超出本轮范围或路径非法：${p}`);
                }
            }
            const prompt = await renderAuditTemplate('scan', {
                auditId: this.options.auditId,
                baseRevision: this.options.baseRevision,
                scope: this.options.scope || '.',
                vcsType: this.options.vcs.type,
                taskId,
                taskScope,
                scenarios: asStrArray(task['scenarios'] ?? [], 'scenarios'),
                questions: asStrArray(task['questions'] ?? [], 'questions'),
                constraints: asStrArray(task['constraints'] ?? [], 'constraints'),
            });

            const outcome = await runWithHandoffCleanup(prompt, SCAN_SCHEMA);
            if (!outcome.ok) {
                this.stageFailures += 1;
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: outcome.reason,
                    diagnostic: outcome.diagnostic,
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
                    typeof r['path'] === 'string' ? r['path'].trim().replaceAll('\\', '/') : '';
                const line =
                    typeof r['line'] === 'number' && Number.isInteger(r['line']) ? r['line'] : 0;
                if (
                    !leadId ||
                    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(leadId) ||
                    !validSourcePath(file) ||
                    line < 1
                )
                    continue;
                const lead: LeadRecord = {
                    leadId,
                    entry: oneLine(String(r['entry'] ?? '')),
                    path: file,
                    line,
                    precondition: oneLine(String(r['precondition'] ?? '')),
                    expected: oneLine(String(r['expected'] ?? '')),
                    impact: oneLine(String(r['impact'] ?? '')),
                };
                this.leads.set(leadId, lead);
                registered.push(lead);
            }
            this.scanCount += 1;
            return {
                ok: true,
                stage,
                taskId,
                executorUsed: outcome.executorUsed ?? runner,
                ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
                leads: registered,
                coverage: Array.isArray(data['coverage']) ? data['coverage'] : [],
                limits: Array.isArray(data['limits']) ? data['limits'] : [],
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
            const subjectId = typeof task['subjectId'] === 'string' ? task['subjectId'].trim() : '';
            const lead = this.leads.get(subjectId);
            const history = lead ? null : await this.getHistory();
            const awaitingCandidate =
                !lead && history
                    ? (history.byFindingId.get(subjectId) ?? history.byDirId.get(subjectId))
                    : undefined;
            const isAwaitingExternal = Boolean(
                awaitingCandidate && awaitingCandidate.meta.status === 'awaiting_verification',
            );
            if (!lead && !isAwaitingExternal) {
                throw new Error(
                    `verify.subjectId 未在初审阶段登记且非待核验（awaiting_verification）历史问题：${subjectId}`,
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
            const extraReqs = this.options.note.trim()
                ? this.options.note
                      .split(/\r?\n/)
                      .map((l) => l.trim())
                      .filter(Boolean)
                : [];
            const indexes = Array.isArray(task['expectationIndexes'])
                ? (task['expectationIndexes'] as unknown[]).filter(
                      (n): n is number =>
                          typeof n === 'number' &&
                          Number.isInteger(n) &&
                          n >= 0 &&
                          n < extraReqs.length,
                  )
                : [];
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
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: outcome.reason,
                    diagnostic: outcome.diagnostic,
                };
            }

            const data = asObj(outcome.output, 'verify.output');
            const rawVerdict = data['verdict'];
            const reason = oneLine(String(data['reason'] ?? ''));
            const checked = await this.verifyEvidenceList(data['evidence']);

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
                    executor: outcome.executorUsed ?? runner,
                };
                this.verifiedExternal.set(extRecord.findingId, extRecord);
                if (mappedVerdict === 'confirmed') {
                    this.verified.set(subjectId, {
                        subjectId,
                        verdict: 'confirmed',
                        reason: extRecord.reason,
                        evidence: extRecord.evidence,
                        executor: extRecord.executor,
                    });
                }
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
                    executorUsed: outcome.executorUsed ?? runner,
                    ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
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
                };
            }

            // 证据门控：confirmed 必须具备经 Host 在固定基线核验通过的真实证据且落在 scope 内
            let finalVerdict: VerifiedLead['verdict'] = rawVerdict;
            if (rawVerdict === 'confirmed') {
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
                subjectId,
                verdict: finalVerdict,
                reason:
                    checked.errors.length > 0
                        ? `${reason}（证据校验提示：${checked.errors.join('；')}）`
                        : reason,
                evidence: checked.valid,
                executor: outcome.executorUsed ?? runner,
            };
            this.verified.set(subjectId, record);

            return {
                ok: true,
                stage,
                taskId,
                subjectId,
                verdict: record.verdict,
                reason: record.reason,
                evidence: record.evidence,
                evidenceErrors: checked.errors,
                executorUsed: outcome.executorUsed ?? runner,
                ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
            };
        }

        // stage === 'patch'
        const subjectId = typeof task['subjectId'] === 'string' ? task['subjectId'].trim() : '';
        const verified = this.verified.get(subjectId);
        if (!verified || verified.verdict !== 'confirmed') {
            throw new Error(`patch.subjectId 必须先经独立复核确认（confirmed）：${subjectId}`);
        }

        const auditType =
            typeof task['auditType'] === 'string'
                ? (task['auditType'].trim() as AuditType)
                : 'bugfix';
        if (!AUDIT_TYPES.includes(auditType)) throw new Error(`patch.auditType 非法：${auditType}`);

        const allowedPaths = asStrArray(task['allowedPaths'], 'allowedPaths');
        if (
            allowedPaths.length === 0 ||
            allowedPaths.some((p) => !validSourcePath(p) || !withinScope(this.options.scope, p))
        ) {
            throw new Error('patch.allowedPaths 必须是非空且位于审查范围内的合法业务路径');
        }

        const gateCommands = asStrArray(task['gateCommands'], 'gateCommands');
        if (gateCommands.length === 0) {
            throw new Error('patch.gateCommands 必须至少包含一条非空门禁命令');
        }

        const acceptance = asStrArray(task['acceptance'] ?? [], 'acceptance');
        const requestedFindingId =
            typeof task['findingId'] === 'string' && task['findingId'].trim()
                ? task['findingId'].trim()
                : undefined;
        if (requestedFindingId && !FINDING_ID_PATTERN.test(requestedFindingId)) {
            throw new Error(`patch.findingId 格式非法：${requestedFindingId}`);
        }

        // 查询既有问题并把 findingId / optionIds / currentPatches / retiredOptionIds / guard 注入派发上下文
        const history = await this.getHistory();
        const existing = requestedFindingId
            ? history.byFindingId.get(requestedFindingId)
            : undefined;
        const retiredSet = existing
            ? new Set<string>([
                  ...retiredOptionIds(existing.meta),
                  ...(existing.meta.status === 'approved' || existing.meta.status === 'resolved'
                      ? existing.meta.options.map((o) => o.id)
                      : []),
                  ...existing.meta.approvalHistory.map((h) => h.optionId),
              ])
            : new Set<string>();

        const existingProposals = this.proposalsBySubject.get(subjectId) ?? [];
        if (existingProposals.length >= 2) {
            throw new Error(`问题 ${subjectId} 本轮已登记 2 个有效补丁方案，已达上限`);
        }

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
                subjectId,
                confirmedFact: verified.reason,
                evidence: verified.evidence,
                auditType,
                allowedPaths,
                acceptance,
                gateCommands,
                ownerRouting: { defaultOwner: reviewers.defaultOwner },
                candidate: {
                    artifactDir: artifactAbs,
                    artifactRelDir: artifactRel,
                    ...(typeof task['approach'] === 'string' && task['approach'].trim()
                        ? { approach: task['approach'].trim() }
                        : {}),
                    ...(typeof task['optionId'] === 'string' && task['optionId'].trim()
                        ? { suggestedOptionId: task['optionId'].trim() }
                        : {}),
                },
                existingIssue: existing
                    ? {
                          id: existing.id,
                          findingId: existing.meta.findingId,
                          status: existing.meta.status,
                          guard: {
                              expectedRevision: existing.meta.recordRevision,
                              expectedOwner: existing.meta.owner,
                              expectedUpdatedAt: existing.meta.updatedAt,
                          },
                          optionIds: existing.meta.options.map((o) => o.id),
                          currentPatches: Object.fromEntries(
                              existing.meta.options.map((o) => [o.id, o.currentPatch]),
                          ),
                          retiredOptionIds: [...retiredSet],
                      }
                    : null,
            });

            const outcome = await runWithHandoffCleanup(prompt, PATCH_SCHEMA, artifactAbs);
            if (!outcome.ok) {
                this.stageFailures += 1;
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: outcome.reason,
                    diagnostic: outcome.diagnostic,
                };
            }

            const data = asObj(outcome.output, 'patch.output');
            if (data['status'] === 'blocked') {
                return {
                    ok: true,
                    stage,
                    taskId,
                    status: 'blocked',
                    reason: oneLine(String(data['reason'] ?? '无法生成安全补丁')),
                    tradeoff: oneLine(String(data['tradeoff'] ?? '')),
                    executorUsed: outcome.executorUsed ?? runner,
                };
            }

            // 登记前即强校验 optionId、归属与 2 方案名额上限；畸形产物直接拒绝且不占死名额
            const optionId = typeof data['optionId'] === 'string' ? data['optionId'].trim() : '';
            if (!optionId || !OPTION_ID_PATTERN.test(optionId)) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: 'invalid_output',
                    diagnostic: `patch 返回的 optionId 缺失或格式非法（须匹配 ^[a-z0-9][a-z0-9-]{0,63}$）：${optionId || '(空)'}；未占用方案名额，可修正重交`,
                };
            }
            if (retiredSet.has(optionId)) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: 'invalid_output',
                    diagnostic: `optionId（${optionId}）已在该问题的历史周期中退役，不得复用；未占用方案名额，请换用新 optionId 重交`,
                };
            }
            if (existingProposals.some((p) => p.proposal.optionId === optionId)) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: 'invalid_output',
                    diagnostic: `同轮已登记过 optionId=${optionId} 的方案，互斥备选须使用不同 optionId；未占用额外名额`,
                };
            }
            if (
                existing &&
                !(existing.meta.status === 'approved' || existing.meta.status === 'resolved')
            ) {
                const mergedOptionIds = new Set([
                    ...existing.meta.options.map((o) => o.id),
                    ...existingProposals.map((p) => p.proposal.optionId),
                    optionId,
                ]);
                if (mergedOptionIds.size > 2) {
                    return {
                        ok: false,
                        stage,
                        taskId,
                        reason: 'invalid_output',
                        diagnostic: `跨轮更新问题 ${existing.meta.findingId} 时，已有方案与新增方案总数超过 2 个上限（当前已有：${existing.meta.options.map((o) => o.id).join(', ')}）`,
                    };
                }
            }

            const realRoot = await realpath(this.options.root);
            const realArtifactAbs = await realpath(artifactAbs);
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
            const patchPathRaw =
                typeof data['patchPath'] === 'string' ? data['patchPath'].trim() : '';
            let patchAbs = patchPathRaw ? path.resolve(realRoot, patchPathRaw) : '';
            if (patchPathRaw && path.isAbsolute(patchPathRaw)) {
                const configuredRoot = path.resolve(this.options.root);
                if (isInsideDir(configuredRoot, patchAbs)) {
                    const relFromConfiguredRoot = path.relative(configuredRoot, patchAbs);
                    patchAbs = path.resolve(realRoot, relFromConfiguredRoot);
                }
            }
            const realPatchAbs = patchAbs ? await realpath(patchAbs).catch(() => null) : null;
            if (!patchPathRaw || !realPatchAbs || !isInsideDir(realArtifactAbs, realPatchAbs)) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: 'invalid_output',
                    diagnostic: `patchPath 必须位于本阶段产物目录内：${patchPathRaw}`,
                };
            }

            const patchPathRel = path.relative(realRoot, realPatchAbs).split(path.sep).join('/');
            const patchRead = await auditFiles(this.options.root, {
                op: 'read',
                paths: [patchPathRel],
            }).catch(() => null);
            const patchBytes = patchRead?.bytes ?? null;
            if (!patchBytes || patchBytes.length === 0) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: 'invalid_output',
                    diagnostic: '补丁文件不存在或为空',
                };
            }
            const patchText = patchBytes.toString('utf8');
            const parsedPatch = parsePatch(patchText);
            if (parsedPatch.unsafeModes.length > 0) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: 'invalid_output',
                    diagnostic: `补丁包含禁止的文件模式（${parsedPatch.unsafeModes.join(', ')}），禁止符号链接或子模块变更`,
                };
            }
            const allowedSet = new Set(allowedPaths);
            if (
                parsedPatch.paths.length === 0 ||
                parsedPatch.paths.some(
                    (p) => !validSourcePath(p) || isAiReviewPath(p) || !allowedSet.has(p),
                )
            ) {
                return {
                    ok: false,
                    stage,
                    taskId,
                    reason: 'invalid_output',
                    diagnostic: '补丁触及了允许范围之外或禁止路径',
                };
            }

            // I18：仅做不改写业务文件的只读应用预检，严禁应用补丁或跑修复门禁！
            const precheck = await this.options.vcs.checkPatch(patchAbs);
            if (!precheck.ok) {
                return {
                    ok: false,
                    stage,
                    taskId,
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
                    oneLine(String(data['tradeoff'] ?? data['reason'] ?? '见方案说明')) ||
                    '见方案说明',
                confidence,
                auditType,
                gateChecks: gateCommands,
                humanDecisions,
                patchText,
                patchBytes,
                summary: oneLine(String(data['summary'] ?? '')),
            };

            const list = this.proposalsBySubject.get(subjectId) ?? [];
            list.push({
                subjectId,
                ...(requestedFindingId ? { findingId: requestedFindingId } : {}),
                proposal,
            });
            this.proposalsBySubject.set(subjectId, list);

            return {
                ok: true,
                stage,
                taskId,
                status: 'ready',
                optionId,
                registeredCount: list.length,
                patchStats: parsedPatch.stats,
                executorUsed: outcome.executorUsed ?? runner,
                ...(outcome.degradedFrom ? { degradedFrom: outcome.degradedFrom } : {}),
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
                rawKind === 'A' || rawKind === 'repair'
                    ? 'repair'
                    : rawKind === 'Deferred' || rawKind === 'deferred'
                      ? 'deferred'
                      : 'confirm';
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

            // 若前置依赖尚未关闭，即使产出了提案也不允许作为 repair 发布，降级保留为 deferred 文字方案
            let finalKind = effectiveKind;
            let finalProposals = effectiveKind === 'repair' ? registeredProposals : [];
            if (dependsOnRaw && !history.closedFindingIds.has(dependsOnRaw)) {
                finalKind = 'deferred';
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

            findings.push({
                findingId: rawFindingId,
                title: rawTitle,
                ...(explicitModule ? { module: explicitModule } : {}),
                auditType,
                issueKind: finalKind,
                dependsOn: finalKind === 'deferred' ? dependsOnRaw : null,
                priority,
                reason: verified.reason,
                problemSummary: oneLine(String(item['summary'] ?? verified.reason)),
                rootCause: oneLine(String(item['rootCause'] ?? verified.reason)),
                repairPlan: String(item['repairPlan'] ?? item['decision'] ?? '').trim(),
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
                        : status === 'pending' || status === 'confirmed'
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
                            `定时审查中外部完成项 ${findingId} 的 reviewedFindings.status 非法：${String(status ?? '(空)')}（须为 resolved / confirmed / pending / unverified）`,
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

        // AC-CENTRAL-SCHEDULE-06 / SPEC §9.11：定时审查发布前须核验全部范围内 awaiting_verification 项与开放/到期 defer 项均已留痕交代。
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
                (history.summary.counts.open > 0 || history.summary.counts.dueDeferred > 0) &&
                historyLines.length === 0
            ) {
                throw new Error(
                    `定时审查范围存在开放或到期延期历史项（开放 ${String(history.summary.counts.open)}、到期延期 ${String(history.summary.counts.dueDeferred)}），发布前必须在 history 中交代跟进结果或未覆盖理由`,
                );
            }
        }

        const archive = new AuditArchive(this.options.root);
        const existingAudits = await archive.list(this.options.source);
        const previousAudit =
            existingAudits.find((a) => !a.parseError && a.auditId !== this.options.auditId)
                ?.auditId ?? null;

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
            coverageLines,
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
        return {
            ok: true,
            reportPath: built.reportPath,
            issues: built.auditMeta.issues,
            overview: built.overview,
        };
    }
}
