/**
 * 仓库审查目标校验与统一总调度执行器（AC-CENTRAL-SCHEDULE-06 / I18）：
 * - 手动与定时审查完全共用同一套总调度 + 阶段通道 + finalizeIssueAudit 流水线；
 * - 复用 `stage-tools.ts` 的 `parseStageJsonPayload` 与 `store/recovery-store.ts` 的 `revertAndVerifyBusinessWorkspace`。
 */

import { stat } from 'node:fs/promises';
import path from 'node:path';
import type {
    AuditMode,
    AuditStage as AuditCommandStage,
    CommandStageEntry,
} from '@dsh-review/protocol';
import { parseAuditHistoryQueryParams } from '../domain/audit-history.js';
import { finalizeIssueAudit } from '../domain/issue-finalize.js';
import { loadReviewers } from '../domain/reviewers.js';
import { ApiError, type AppSettings, type AuditOutcome } from '../domain/types.js';
import { runAgent } from '../runtime/runner.js';
import { AuditArchive, type AuditTrigger } from '../store/audit-archive.js';
import type { ReviewStore } from '../store/index.js';
import {
    revertAndVerifyBusinessWorkspace,
    type RepoRecoveryStore,
} from '../store/recovery-store.js';
import type { SharedCandidateSource } from '../store/shared-facts.js';
import type { VcsAdapter } from '../vcs/index.js';
import { AUDIT_TIMEOUT_MS, type AuditLeaseRecord } from './lifecycle.js';
import type { StageSeal } from '../store/stage-artifacts.js';
import { openAuditStageChannel } from './stage-channel.js';
import type { AuditExecutor, ExecuteAuditStage, StageRunRequest } from './stage-runner.js';
import { AuditStageSession } from './stage-session.js';
import { parseStageJsonPayload } from './stage-tools.js';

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
    debugLog?: (line: string) => void;
    onStage?: (
        stage: AuditCommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ) => void;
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
    onFailedRunners?: (failed: Map<AuditExecutor, string>) => void;
    recoveryStore?: RepoRecoveryStore;
    finalizeWithLock?: <T>(fn: () => Promise<T>) => Promise<T>;
    refreshCandidateSource?: () => Promise<SharedCandidateSource | undefined>;
}

export type ProductionAuditStageChannel = Awaited<ReturnType<typeof openAuditStageChannel>>;

/**
 * 生产环境统一五阶段回环通道装配（AC-SELF-TEST-01 / AC-HARNESS-READ / I17）：
 * 由 headless 总调度、手动审查阶段入口与节点审查流程自检共同调用。
 */
export async function openProductionAuditStageChannel(
    session: AuditStageSession,
    options?: { beforeDispatch?: () => void | Promise<void> },
): Promise<ProductionAuditStageChannel> {
    return openAuditStageChannel(async (input, reqSignal) => {
        await options?.beforeDispatch?.();
        const op = input['operation'];
        const extractRunnerAndBody = () => {
            const { operation: _op, runner, ...rest } = input;
            const explicitRunner =
                typeof runner === 'string' && runner.trim()
                    ? (runner.trim() as AuditExecutor)
                    : undefined;
            const payload =
                rest['task'] !== undefined
                    ? parseStageJsonPayload(rest['task'], 'task', 128 * 1024)
                    : parseStageJsonPayload(rest, 'task', 128 * 1024);
            return { explicitRunner, payload };
        };
        if (op === 'auditHistoryReview') {
            const { explicitRunner, payload } = extractRunnerAndBody();
            return session.runHistoryReview(payload, reqSignal, explicitRunner);
        }
        if (op === 'auditScan') {
            const { explicitRunner, payload } = extractRunnerAndBody();
            return session.runScan(payload, reqSignal, explicitRunner);
        }
        if (op === 'auditVerify') {
            const { explicitRunner, payload } = extractRunnerAndBody();
            return session.runVerify(payload, reqSignal, explicitRunner);
        }
        if (op === 'auditPatch') {
            const { explicitRunner, payload } = extractRunnerAndBody();
            return session.runPatch(payload, reqSignal, explicitRunner);
        }
        if (op === 'publishAuditArtifacts') {
            return session.publish(
                parseStageJsonPayload(input['publication'], 'publication', 512 * 1024),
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
        isHeadlessChannel: true,
        onLog: log,
        ...(deps.debugLog ? { onDebugLog: deps.debugLog } : {}),
        ...(deps.onStage ? { onCommandStage: deps.onStage } : {}),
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
            ...(deps.debugLog ? { debugLog: (line) => deps.debugLog?.(channel.redact(line)) } : {}),
            timeoutMs: Math.max(10_000, AUDIT_TIMEOUT_MS - (Date.now() - startedAt)),
            label: deps.trigger === 'scheduled' ? '定时分阶段审查' : '仓库分阶段审查',
            ...(deps.signal ? { signal: deps.signal } : {}),
            ...(deps.resolveCredential ? { resolveCredential: deps.resolveCredential } : {}),
        });
    } finally {
        channel.close();
    }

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
        const restored = await revertAndVerifyBusinessWorkspace({
            vcs,
            ...(deps.recoveryStore ? { recoveryStore: deps.recoveryStore } : {}),
            root,
            kind: 'audit',
            contextLabel: '仓库审查取消',
        });
        if (!restored.ok) {
            return {
                manual: false,
                status: 'RECOVERY_REQUIRED',
                reason: 'RESTORE_INCOMPLETE',
                detail: restored.detail,
                auditId: lease.auditId,
                created: [],
                issues: [],
                report: null,
                commitRevision: null,
                baseRevision: base,
                targetPath: target.targetPath,
                warnings: [restored.detail],
                message: restored.detail,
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
                ...(lease.autoFix ? { autoFix: true } : {}),
                runError,
            },
        );
    };
    const finalized = deps.finalizeWithLock
        ? await deps.finalizeWithLock(runFinalize)
        : await runFinalize();
    deps.onFailedRunners?.(session.getFailedRunners());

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
        prompt: `${orchestratorPrompt}\n\n## 纯预览模式说明\n当前为无在线五阶段工具通道的纯提示词预览，不可直接调用 \`auditHistoryReview / auditScan / auditVerify / auditPatch / publishAuditArtifacts\`；请通过正式桌面会话或 Headless 审查任务执行，或自行只读检查 \`.ai-review/\` / \`GET /findings\`。\n`,
    };
}
