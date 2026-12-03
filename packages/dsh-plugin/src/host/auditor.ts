/**
 * 仓库审查目标校验与统一总调度执行器（SPEC §5.6 / §9.11）：
 * 手动与定时审查完全共用同一套总调度 + 阶段通道 + finalizeIssueAudit 流水线，不设独立历史复查旁路。
 */

import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { AuditMode } from '@dsh-review/protocol';
import { AuditArchive, type AuditTrigger } from './store/audit-archive.js';
import { parseAuditHistoryQueryParams } from './domain/audit-history.js';
import { AUDIT_TIMEOUT_MS, type AuditLeaseRecord } from './audit-lifecycle.js';
import { openAuditStageChannel } from './audit-stage-channel.js';
import { AuditStageSession } from './audit-stages.js';
import type { AuditStage } from './audit-prompts.js';
import type { AuditExecutor, ExecuteAuditStage, StageRunRequest } from './audit-stage-runner.js';
import type { StageSeal } from './audit-stage-artifacts.js';
import { finalizeIssueAudit } from './domain/issue-finalize.js';
import type { RepoRecoveryStore } from './store/recovery-store.js';
import { loadReviewers } from './domain/reviewers.js';
import { runAgent } from './runtime/runner.js';
import type { SharedCandidateSource } from './store/shared-facts.js';
import type { ReviewStore } from './store/index.js';
import type { VcsAdapter } from './vcs/index.js';
import { ApiError, type AppSettings, type AuditOutcome } from './domain/types.js';

export function normalizeAuditTarget(
    repoRoot: string,
    raw: string,
): { targetPath: string; absolutePath: string } {
    const root = path.resolve(repoRoot);
    const trimmed = raw
        .trim()
        .replaceAll('\\', '/')
        .replace(/^\.\/+/, '')
        .replace(/\/+$/, '');
    if (trimmed === '.' || trimmed === '') {
        return { targetPath: '', absolutePath: root };
    }
    if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/')) {
        throw new ApiError(400, 'bad_request', '审查目标必须是仓库内的相对路径');
    }
    const absolute = path.resolve(root, trimmed);
    const relative = path.relative(root, absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new ApiError(400, 'bad_request', '审查目标越界：必须位于当前仓库内');
    }
    const targetPath = relative.replaceAll('\\', '/');
    if (targetPath === '.ai-review' || targetPath.startsWith('.ai-review/')) {
        throw new ApiError(400, 'bad_request', '不能审查 .ai-review 数据目录本身');
    }
    return { targetPath, absolutePath: absolute };
}

export async function resolveAuditTarget(
    repoRoot: string,
    raw: string,
): Promise<{ targetPath: string; absolutePath: string }> {
    const target = normalizeAuditTarget(repoRoot, raw);
    try {
        await stat(target.absolutePath);
    } catch {
        throw new ApiError(400, 'bad_request', `审查目标不存在：${target.targetPath || '.'}`);
    }
    return target;
}

export interface HeadlessAuditDeps {
    store: ReviewStore;
    vcs: VcsAdapter;
    settings: AppSettings;
    owner: string;
    targetPath: string;
    note: string;
    trigger: AuditTrigger;
    auditMode?: AuditMode;
    lease: AuditLeaseRecord;
    log: (line: string) => void;
    candidateSource?: SharedCandidateSource;
    signal?: AbortSignal;
    resolveCredential?: (reference: string) => Promise<string | undefined>;
    stageExecutor?: ExecuteAuditStage;
    hostSubagent?: StageRunRequest['hostSubagent'];
    hasHostSubagent?: () => boolean;
    stateFilePath?: string;
    scheduledBaseMatches?: () => Promise<boolean>;
    onSeal?: (manifest: StageSeal, issueIds: string[]) => Promise<void>;
    onStageStateChange?: (active: boolean) => Promise<void>;
    recoveryStore?: RepoRecoveryStore;
    finalizeWithLock?: <T>(fn: () => Promise<T>) => Promise<T>;
    refreshCandidateSource?: () => Promise<SharedCandidateSource | undefined>;
}

export type ProductionAuditStageChannel = Awaited<ReturnType<typeof openAuditStageChannel>>;

function parseStageJsonParam(value: unknown, field: string, maxBytes: number): unknown {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed || trimmed.length > maxBytes) {
            throw new Error(`阶段工具参数 ${field} 必须是非空 JSON 对象或不超过上限的 JSON 字符串`);
        }
        try {
            return JSON.parse(trimmed);
        } catch (error) {
            throw new Error(
                `阶段工具参数 ${field} JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    return value;
}

/**
 * 生产环境统一阶段回环通道装配（AC-SELF-TEST-01 / AC-HARNESS-READ）：
 * 由 headless 总调度、手动审查阶段入口与节点审查流程自检共同调用，单一归属路由 runAuditStage / queryAuditHistory / publishAuditArtifacts，彻底消除私有通道分叉。
 */
export async function openProductionAuditStageChannel(
    session: AuditStageSession,
    options?: { beforeDispatch?: () => void | Promise<void> },
): Promise<ProductionAuditStageChannel> {
    return openAuditStageChannel(async (input, reqSignal) => {
        await options?.beforeDispatch?.();
        const op = input['operation'];
        if (op === 'runAuditStage') {
            return session.runStage(
                input['stage'] as AuditStage,
                (input['runner'] as AuditExecutor | undefined) ?? 'dsh-subagent',
                parseStageJsonParam(input['task'], 'task', 128 * 1024),
                reqSignal,
            );
        }
        if (op === 'publishAuditArtifacts') {
            return session.publish(
                parseStageJsonParam(input['publication'], 'publication', 512 * 1024),
                reqSignal,
            );
        }
        if (op === 'queryAuditHistory') {
            const { operation: _op, ...queryFields } = input;
            return session.queryHistory(parseAuditHistoryQueryParams(queryFields));
        }
        throw new Error(`未知阶段操作：${String(op ?? '')}`);
    });
}

export async function runHeadlessPhasedAudit(deps: HeadlessAuditDeps): Promise<AuditOutcome> {
    const { store, vcs, settings, lease, log } = deps;
    const root = store.repoRoot;
    const target = await resolveAuditTarget(root, deps.targetPath);
    const reviewers = await loadReviewers(root, deps.candidateSource);
    if (reviewers.exists && !reviewers.valid) {
        throw new ApiError(
            412,
            'not_configured',
            `.ai-review/reviewers.yml 配置无效，无法启动审查：${reviewers.errors.join('；')}`,
            { reviewersInvalid: true, errors: reviewers.errors },
        );
    }

    const base = lease.baseRevision;
    const startedAt = Date.now();
    const deadlineAt = new Date(startedAt + AUDIT_TIMEOUT_MS).toISOString();

    let stageSeal: StageSeal | undefined;
    let publishedIssueIds: string[] | undefined;

    const session = new AuditStageSession({
        auditId: lease.auditId,
        root,
        scope: target.targetPath || '.',
        baseRevision: base,
        ...(lease.svnUrl ? { svnUrl: lease.svnUrl } : {}),
        trigger: deps.trigger,
        ...((deps.auditMode ?? lease.auditMode)
            ? { auditMode: deps.auditMode ?? lease.auditMode }
            : {}),
        owner: deps.owner,
        note: deps.note,
        deadlineAt,
        vcs,
        store,
        ...(deps.candidateSource ? { source: deps.candidateSource } : {}),
        stageExecutors: settings.stageExecutors,
        stageFallbackPolicy: settings.stageFallbackPolicy,
        ...(settings.dshCommand ? { dshCommand: settings.dshCommand } : {}),
        ...(deps.stageExecutor ? { executor: deps.stageExecutor } : {}),
        ...(deps.hostSubagent ? { hostSubagent: deps.hostSubagent } : {}),
        ...(deps.hasHostSubagent ? { hasHostSubagent: deps.hasHostSubagent } : {}),
        ...(deps.stateFilePath ? { stateFilePath: deps.stateFilePath } : {}),
        onLog: log,
        onSeal: async (manifest, issueIds) => {
            stageSeal = manifest;
            publishedIssueIds = issueIds;
            await deps.onSeal?.(manifest, issueIds);
        },
        ...(deps.onStageStateChange ? { onStageStateChange: deps.onStageStateChange } : {}),
    });

    const orchestratorPrompt = await session.buildOrchestratorPrompt(
        settings.runner === 'manual' ? 'manual' : 'headless',
    );

    if (settings.runner === 'manual') {
        return {
            manual: true,
            status: 'MANUAL_REQUIRED',
            auditId: lease.auditId,
            prompt: orchestratorPrompt,
            created: [],
            issues: [],
            report: null,
            commitRevision: null,
            baseRevision: base,
            targetPath: target.targetPath,
            warnings: [],
            message:
                '手动模式：已生成总调度审查提示词并建立租约，完成后请调用 /audit/finalize 收尾。',
        };
    }

    // 打开本轮专属一次性生产回环阶段通道（结束立即撤销凭据）
    const channel = await openProductionAuditStageChannel(session);

    const fullPrompt = [orchestratorPrompt, '', channel.instructions].join('\n');

    let runResult: Awaited<ReturnType<typeof runAgent>>;
    try {
        runResult = await runAgent({
            kind: settings.runner === 'dsh' ? 'dsh' : 'external',
            settings,
            cwd: root,
            prompt: fullPrompt,
            log: (line) => log(channel.redact(line)),
            timeoutMs: Math.max(10_000, AUDIT_TIMEOUT_MS - (Date.now() - startedAt)),
            label: deps.trigger === 'scheduled' ? '定时分阶段审查' : '仓库分阶段审查',
            ...(deps.signal ? { signal: deps.signal } : {}),
            ...(deps.resolveCredential ? { resolveCredential: deps.resolveCredential } : {}),
        });
    } finally {
        channel.close();
    }

    // SPEC §5.3 / I18：总调度或任一子阶段无法确认后代进程树已停止时，严禁还原或收尾提交，立即保留现场进 RECOVERY_REQUIRED。
    const stageStopUnknown =
        session.getStopUnknownReason() ??
        (lease.stageProcessActive
            ? '子阶段执行器退出后未能确认后代进程树已完全停止，已保留现场待人工核验'
            : null);
    if (runResult.processTreeStopped === false || stageStopUnknown) {
        const detail =
            stageStopUnknown ??
            '总调度执行器退出后未能确认后代进程树已完全停止，已保留现场待人工核验';
        await deps.recoveryStore
            ?.markRecoveryRequired(root, {
                kind: 'audit',
                reason: 'RESTORE_INCOMPLETE',
                detail,
            })
            .catch(() => undefined);
        return {
            manual: false,
            status: 'RECOVERY_REQUIRED',
            reason: 'RESTORE_INCOMPLETE',
            detail,
            auditId: lease.auditId,
            created: [],
            issues: [],
            report: null,
            commitRevision: null,
            baseRevision: base,
            targetPath: target.targetPath,
            warnings: [detail],
            message: detail,
            ...(runResult.outputTail ? { outputTail: channel.redact(runResult.outputTail) } : {}),
        };
    }

    if (deps.signal?.aborted || runResult.aborted) {
        // I18 / AC-RECOVERY-01：Headless 取消时不得静默吞掉还原异常，必须核验工作区洁净，还原不完整时持久化 RECOVERY_REQUIRED。
        let revertError: string | null = null;
        try {
            await vcs.revertBusinessWorkspace();
        } catch (error) {
            revertError = error instanceof Error ? error.message : String(error);
        }
        let cleanError: string | null = null;
        let clean: Awaited<ReturnType<VcsAdapter['ensureCleanWorkspace']>> | null = null;
        try {
            clean = await vcs.ensureCleanWorkspace();
        } catch (error) {
            cleanError = error instanceof Error ? error.message : String(error);
        }
        if (revertError !== null || !clean?.clean) {
            const parts: string[] = [];
            if (revertError) parts.push(`还原异常：${revertError}`);
            if (cleanError) parts.push(`洁净校验异常：${cleanError}`);
            else if (clean && !clean.clean) {
                parts.push(
                    `残留未还原路径：${clean.dirtyPaths.join(', ') || clean.message || '工作区不干净'}`,
                );
            }
            const detail = `仓库审查取消后业务工作区未能还原干净（${parts.join('；')}）`;
            await deps.recoveryStore
                ?.markRecoveryRequired(root, {
                    kind: 'audit',
                    reason: 'RESTORE_INCOMPLETE',
                    detail,
                })
                .catch(() => undefined);
            return {
                manual: false,
                status: 'RECOVERY_REQUIRED',
                reason: 'RESTORE_INCOMPLETE',
                detail,
                auditId: lease.auditId,
                created: [],
                issues: [],
                report: null,
                commitRevision: null,
                baseRevision: base,
                targetPath: target.targetPath,
                warnings: [detail],
                message: detail,
                ...(runResult.outputTail
                    ? { outputTail: channel.redact(runResult.outputTail) }
                    : {}),
            };
        }
        return {
            manual: false,
            status: 'ABORTED',
            auditId: lease.auditId,
            created: [],
            issues: [],
            report: null,
            commitRevision: null,
            baseRevision: base,
            targetPath: target.targetPath,
            warnings: ['仓库审查已取消，未执行收尾提交'],
            message: '仓库审查已取消',
        };
    }

    const runError = runResult.ok ? null : (runResult.errorMessage ?? '总调度执行器异常结束');
    const runFinalize = async () => {
        const freshSource = deps.refreshCandidateSource
            ? await deps.refreshCandidateSource()
            : deps.candidateSource;
        return finalizeIssueAudit(
            {
                store,
                vcs,
                log,
                ...(freshSource ? { candidateSource: freshSource } : {}),
                ...(deps.signal ? { signal: deps.signal } : {}),
                ...(deps.scheduledBaseMatches
                    ? { scheduledBaseMatches: deps.scheduledBaseMatches }
                    : {}),
                ...(deps.recoveryStore ? { recoveryStore: deps.recoveryStore } : {}),
            },
            {
                auditId: lease.auditId,
                baseRevision: base,
                targetPath: target.targetPath,
                trigger: deps.trigger,
                owner: deps.owner,
                ...(lease.svnUrl ? { svnUrl: lease.svnUrl } : {}),
                beforeIds: new Set(lease.candidateIdsBefore),
                ...(publishedIssueIds ? { publishedIssueIds } : {}),
                ...(stageSeal ? { stageSeal } : {}),
                runError,
            },
        );
    };
    const finalized = deps.finalizeWithLock
        ? await deps.finalizeWithLock(runFinalize)
        : await runFinalize();

    return {
        manual: false,
        status: finalized.status,
        auditId: lease.auditId,
        created: finalized.created,
        issues: finalized.issues,
        report: { path: finalized.reportPath, text: finalized.body, issues: finalized.issues },
        commitRevision: finalized.commitRevision,
        baseRevision: base,
        targetPath: target.targetPath,
        warnings: finalized.warnings,
        dataValidation: finalized.dataValidation,
        ...(finalized.reason ? { reason: finalized.reason } : {}),
        ...(finalized.detail ? { detail: finalized.detail } : {}),
        message: finalized.message,
        ...(runResult.outputTail ? { outputTail: channel.redact(runResult.outputTail) } : {}),
    };
}

export async function previewAuditPrompt(input: {
    store: ReviewStore;
    vcs: VcsAdapter;
    settings: AppSettings;
    owner: string;
    targetPath: string;
    note: string;
    mode: 'session' | 'headless';
    auditMode?: AuditMode;
    source?: SharedCandidateSource;
}): Promise<{ auditId: string; reportPath: string; baseRevision: string; prompt: string }> {
    const target = await resolveAuditTarget(input.store.repoRoot, input.targetPath);
    const base = await input.vcs.getCurrentBase();
    if (!base) throw new ApiError(412, 'not_configured', '当前仓库没有可用的基线提交');
    const archive = new AuditArchive(input.store.repoRoot);
    const auditId = await archive.nextAuditId(target.targetPath);
    const session = new AuditStageSession({
        auditId,
        root: input.store.repoRoot,
        scope: target.targetPath || '.',
        baseRevision: base,
        trigger: 'manual',
        ...(input.auditMode ? { auditMode: input.auditMode } : {}),
        owner: input.owner,
        note: input.note,
        deadlineAt: new Date(Date.now() + AUDIT_TIMEOUT_MS).toISOString(),
        vcs: input.vcs,
        store: input.store,
        ...(input.source ? { source: input.source } : {}),
        stageExecutors: input.settings.stageExecutors,
        stageFallbackPolicy: input.settings.stageFallbackPolicy,
        ...(input.settings.dshCommand ? { dshCommand: input.settings.dshCommand } : {}),
    });
    const orchestratorPrompt = await session.buildOrchestratorPrompt(input.mode);
    return {
        auditId,
        reportPath: `.ai-review/audits/${auditId}/audit.md`,
        baseRevision: base,
        prompt: `${orchestratorPrompt}\n\n## 历史决策查阅说明（纯预览模式）\n当前为无在线工具通道的纯预览模式，请自行只读检查 \`.ai-review/\` 或调用只读 \`GET /findings\` 核对历史问题与既往拒绝理由。\n`,
    };
}
