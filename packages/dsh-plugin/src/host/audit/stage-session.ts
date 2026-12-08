/**
 * 五阶段审查状态机薄门面协调器（history_review → scan → verify → patch → publish）：
 * 组合 `stage-state`、`stage-evidence`、`stage-executors` 与 `stage-publish`，对外提供强类型阶段方法。
 */

import {
    loadAuditHistory,
    parseAuditHistoryQueryParams,
    queryAuditHistoryEnvelope,
    type AuditHistoryQueryParams,
    type AuditHistorySnapshot,
} from '../domain/audit-history.js';
import { loadReviewers, type ReviewersConfig } from '../domain/reviewers.js';
import { renderAuditTemplate, type AuditStage } from './prompts.js';
import { dispatchAuditStage } from './stage-executors.js';
import { buildRecoveryPublicationPayload, publishAuditPayload } from './stage-publish.js';
import { AuditStopUnknown, type AuditExecutor } from './stage-runner.js';
import {
    AuditStageState,
    ECONOMY_BATCH_STAGE_TIMEOUT_MS,
    HEADLESS_SLICE_SOFT_LIMIT_MS,
    HISTORY_REVIEW_BUDGET_RATIO,
    PATCH_BATCH_LIMIT,
    STAGE_MAX_TIMEOUT_MS,
    VERIFY_BATCH_LIMIT,
    VERIFY_QUESTION_MAX_CHARS,
    type AuditStageClock,
    type AuditStageObservation,
    type AuditStageSessionOptions,
    type BatchStopReason,
    type PersistedAuditStageState,
    type VerifiedArtifact,
} from './stage-state.js';

export {
    ECONOMY_BATCH_STAGE_TIMEOUT_MS,
    HEADLESS_SLICE_SOFT_LIMIT_MS,
    HISTORY_REVIEW_BUDGET_RATIO,
    PATCH_BATCH_LIMIT,
    STAGE_MAX_TIMEOUT_MS,
    VERIFY_BATCH_LIMIT,
    VERIFY_QUESTION_MAX_CHARS,
    type AuditStageClock,
    type AuditStageObservation,
    type AuditStageSessionOptions,
    type BatchStopReason,
    type PersistedAuditStageState,
    type VerifiedArtifact,
};

export class AuditStageSession {
    private readonly state: AuditStageState;
    private historyCache: AuditHistorySnapshot | undefined;
    private reviewersCache: ReviewersConfig | undefined;

    constructor(private readonly options: AuditStageSessionOptions) {
        this.state = new AuditStageState(options);
    }

    static loadPersistedState(stateFilePath: string): Promise<PersistedAuditStageState | null> {
        return AuditStageState.loadFromDisk(stateFilePath);
    }

    static clearPersistedState(stateFilePath: string | undefined): Promise<void> {
        return AuditStageState.clearOnDisk(stateFilePath);
    }

    restoreFromDisk(): Promise<boolean> {
        return this.state.restoreFromDisk();
    }

    buildRecoveryPublication(): Promise<Record<string, unknown> | null> {
        return buildRecoveryPublicationPayload(
            this.state,
            () => this.getHistory(),
            () => this.getReviewers(),
        );
    }

    get isPublished(): boolean {
        return this.state.published;
    }

    getScanCount(): number {
        return this.state.scanCount;
    }

    hasStageFailure(): boolean {
        return this.state.stageFailures > 0;
    }

    getStopUnknownReason(): string | null {
        return this.state.stopUnknownReason;
    }

    getDirtyWorkspaceReason(): string | null {
        return this.state.dirtyWorkspaceReason;
    }

    getFailedRunners(): Map<AuditExecutor, string> {
        return new Map(this.state.failedRunners);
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
        const history = await this.getHistory();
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
            ownerRouting: {
                defaultOwner: this.options.owner,
                automaticCandidates: true,
            },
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
        const isFirstQuery = this.state.historyQueryCount === 0;
        this.state.historyQueryCount += 1;
        if (isFirstQuery) {
            const { open, awaitingVerification, rejected } = history.summary.counts;
            const detail = `已查阅历史记录（开放 ${String(open)} / 待核验 ${String(awaitingVerification)} / 拒绝记忆 ${String(rejected)}）`;
            this.state.emitLog(detail, { open, awaitingVerification, rejected });
            this.state.reportStage('audit_prepare', 'running', detail);
        }
        await this.state.persist();
        return {
            ...queryAuditHistoryEnvelope(
                history.allCandidates,
                this.options.scope,
                params,
                history.windowDays,
            ),
            brokenRecords: history.brokenRecords,
            clock: this.state.buildClock(),
        };
    }

    runHistoryReview(
        rawTask: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        return this.executeStage('history_review', rawTask, signal, explicitRunner);
    }

    runScan(
        rawTask: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        return this.executeStage('scan', rawTask, signal, explicitRunner);
    }

    runVerify(
        rawTask: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        return this.executeStage('verify', rawTask, signal, explicitRunner);
    }

    runPatch(
        rawTask: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        return this.executeStage('patch', rawTask, signal, explicitRunner);
    }

    private async executeStage(
        stage: AuditStage,
        rawTask: unknown,
        signal: AbortSignal,
        explicitRunner?: AuditExecutor,
    ): Promise<unknown> {
        if (this.state.stopUnknownReason) {
            throw new AuditStopUnknown(this.state.stopUnknownReason);
        }
        if (this.state.dirtyWorkspaceReason) {
            throw new Error(this.state.dirtyWorkspaceReason);
        }
        if (this.state.published) throw new Error('本轮审查已发布，不能继续派发阶段任务');
        if (explicitRunner && !this.options.allowExplicitRunner) {
            throw new Error(
                '业务审查阶段禁止手动指定 runner，由 Host 按配置与独立性策略自动路由',
            );
        }
        if (this.state.activeWork) {
            throw new Error(
                `本轮审查正在执行 ${this.state.activeWork}，同一审查会话必须严格串行执行阶段与发布`,
            );
        }
        this.state.activeWork = `stage:${stage}`;
        try {
            const res = await dispatchAuditStage({
                state: this.state,
                stage,
                rawTask,
                signal,
                getHistory: () => this.getHistory(),
                ...(explicitRunner ? { explicitRunner } : {}),
            });
            if (res && typeof res === 'object' && !Array.isArray(res)) {
                const rec = res as Record<string, unknown>;
                const observedRunner =
                    explicitRunner ??
                    (typeof rec['executorUsed'] === 'string'
                        ? (rec['executorUsed'] as AuditExecutor)
                        : 'dsh-subagent');
                this.options.onStageResult?.({
                    stage,
                    requestedRunner: observedRunner,
                    result: rec,
                });
            }
            return res;
        } catch (error) {
            if (error instanceof AuditStopUnknown || this.state.stopUnknownReason) {
                this.options.onStopUnknown?.(
                    this.state.stopUnknownReason ??
                        (error instanceof Error ? error.message : String(error)),
                );
            }
            throw error;
        } finally {
            if (!this.state.stopUnknownReason) {
                this.state.activeWork = null;
            }
        }
    }

    async publish(rawPublication: unknown, _signal: AbortSignal): Promise<unknown> {
        return this.runPublish(rawPublication, false);
    }

    /** 节点重启后基于本机持久态的显式收缩发布入口。 */
    async publishRecovery(rawPublication: unknown, _signal: AbortSignal): Promise<unknown> {
        return this.runPublish(rawPublication, true);
    }

    private async runPublish(rawPublication: unknown, isRecovery: boolean): Promise<unknown> {
        if (this.state.stopUnknownReason) {
            throw new AuditStopUnknown(this.state.stopUnknownReason);
        }
        if (this.state.dirtyWorkspaceReason) {
            throw new Error(this.state.dirtyWorkspaceReason);
        }
        if (this.state.published) throw new Error('本轮审查已发布，不能重复发布');
        if (this.state.activeWork) {
            throw new Error(
                `本轮审查正在执行 ${this.state.activeWork}，同一审查会话必须严格串行执行阶段与发布`,
            );
        }
        if (this.state.scanCount === 0 && this.state.verifiedExternal.size === 0) {
            throw new Error('发布前至少需要完成一次初审（auditScan）或阶段 0 外部核验');
        }
        this.state.activeWork = 'publish';
        try {
            return await publishAuditPayload({
                state: this.state,
                rawPublication,
                isRecovery,
                getHistory: () => this.getHistory(),
                getReviewers: () => this.getReviewers(),
            });
        } catch (error) {
            if (error instanceof AuditStopUnknown) {
                this.state.stopUnknownReason = error.message;
                await this.state.persist();
            }
            throw error;
        } finally {
            if (!this.state.stopUnknownReason) {
                this.state.activeWork = null;
            }
        }
    }
}
