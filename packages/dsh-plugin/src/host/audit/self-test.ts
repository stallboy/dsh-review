/**
 * 节点审查流程自检（AC-SELF-TEST-01 / AC-HARNESS-READ）：
 * 全部经由与生产审查同源的真实总调度主代理编排精简闭环（queryAuditHistory → scan → verify → publishAuditArtifacts）：
 * - 桌面宿主环境（createAuditSession + auditSessionTools）：通过零业务租约的临时阶段会话绑定启动真实 DSH 总调度会话；
 * - CLI / 无头环境（dsh CLI 或 externalCommand）：通过 runAgent 与生产回环通道启动真实总调度主代理；
 * - 彻底移除脱离总调度的外部探测硬循环与直调假闭环；Host 在 AuditStageSession 层确定性观测各执行器结果与五项必验断言。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateReviewData } from '../domain/review-data-validation.js';
import type { AppSettings, IssueEvidence } from '../domain/types.js';
import type { CreateAuditSessionInput } from '../dsh/types.js';
import { runAgent, splitCommandLine } from '../runtime/runner.js';
import { DEFAULT_SETTINGS } from '../runtime/settings.js';
import { commandExists, runProcess } from '../runtime/shell.js';
import { parseReviewMarkdown } from '../store/frontmatter.js';
import { ReviewStore } from '../store/index.js';
import type { StageSeal } from '../store/stage-artifacts.js';
import { createVcs, type VcsAdapter } from '../vcs/index.js';
import { openProductionAuditStageChannel, type ProductionAuditStageChannel } from './auditor.js';
import {
    executeAuditCli,
    normalizeExecutorName,
    probeStageExecutors,
    type AuditExecutor,
    type ExecuteAuditStage,
    type ExecutorProbeStatus,
    type StageRunRequest,
} from './stage-runner.js';
import { AuditStageSession, type AuditStageObservation } from './stage-session.js';

export type { AuditExecutor };
export const SELF_TEST_TIMEOUT_MS = 5 * 60_000;

const LARGE_SAMPLE_FILE = 'large-sample.txt';
const LARGE_SAMPLE_PADDING_LINES = 1800;
const LARGE_SAMPLE_TAIL_LINE = LARGE_SAMPLE_PADDING_LINES + 1;
const SELF_TEST_AUDIT_ID = '20261126-000000-selftest';
const SELF_TEST_FINDING_ID = 'selftest-tail-check';

export interface AuditSelfTestSessionBridge {
    auditSessionTools?: boolean;
    createAuditSession: (input: CreateAuditSessionInput) => Promise<{ sessionId: string }>;
    stopAuditSession?: (
        sessionId: string,
        signal: AbortSignal,
        processStopped: Promise<boolean>,
    ) => Promise<boolean>;
    withAuditSessionIdle?: (
        sessionId: string,
        requestId: string,
        signal: AbortSignal,
        finalize: (signal: AbortSignal) => Promise<void | false>,
    ) => Promise<boolean>;
    bindStageSession: (sessionId: string, auditId: string, session: AuditStageSession) => void;
    unbindStageSession: (sessionId: string) => void;
}

export interface AuditSelfTestInput {
    stageExecutors: readonly string[];
    dshCommand?: string;
    settings?: AppSettings;
    executor?: ExecuteAuditStage;
    hostSubagent?: StageRunRequest['hostSubagent'];
    hasHostSubagent?: () => boolean;
    auditSession?: AuditSelfTestSessionBridge;
    channelFactory?: typeof openProductionAuditStageChannel;
    signal: AbortSignal;
    log: (line: string) => void;
    debugLog?: (line: string) => void;
}

export interface AuditSelfTestOutcome {
    status: 'SUCCEEDED' | 'ABORTED';
    step?: string;
    message: string;
    executors: Array<ExecutorProbeStatus & { tested?: boolean; passed?: boolean; detail?: string }>;
    checks: {
        largeFileTailRead: boolean;
        aiReviewWriteReadback: boolean;
        forensicRestoreCleanup: boolean;
        schemaV1PublishReadback: boolean;
        tempDirCleaned: boolean;
    };
}

interface ChannelCallResult {
    status: number;
    ok: boolean;
    result?: Record<string, unknown>;
    error?: string;
}

type SelfTestChecks = AuditSelfTestOutcome['checks'];
type ExternalExecutorName = 'codex' | 'claude';
type StepResult = { ok: true } | { ok: false; step: string; message: string };

async function runCheckedGit(args: string[], cwd: string): Promise<string> {
    const res = await runProcess('git', args, { cwd, timeoutMs: 15_000, killTreeOnExit: true });
    if (res.processTreeStopped === false) {
        throw new Error(`自检临时仓库 git ${args[0] ?? ''} 退出后无法确认后代进程树已停止`);
    }
    if (res.error || res.timedOut || res.aborted || res.code !== 0) {
        throw new Error(
            `自检临时仓库 git ${args[0] ?? ''} 失败（退出码 ${String(res.code)}）：${(res.stderr || res.error || '').trim().slice(0, 200)}`,
        );
    }
    return res.stdout;
}

async function initTempGitRepo(
    dir: string,
): Promise<{ tailToken: string; tailLine: number; baseRevision: string }> {
    await runCheckedGit(['init', '-q'], dir);
    await runCheckedGit(['config', 'user.name', 'SelfTest'], dir);
    await runCheckedGit(['config', 'user.email', 'selftest@local'], dir);
    const tailToken = `SELFTEST-TAIL-${randomBytes(8).toString('hex')}`;
    const tailLineContent = `export const HARDCODED_SELF_TEST_SECRET = "${tailToken}"; // self-test un-injected tail token`;
    const filler = `${'// padding line for un-injected large file read verification\n'.repeat(LARGE_SAMPLE_PADDING_LINES)}${tailLineContent}\n`;
    await writeFile(path.join(dir, LARGE_SAMPLE_FILE), filler, 'utf8');
    await runCheckedGit(['add', '-A'], dir);
    await runCheckedGit(['commit', '-q', '--no-verify', '-m', 'init self-test repo'], dir);
    const baseRevision = (await runCheckedGit(['rev-parse', 'HEAD'], dir)).trim();
    if (!baseRevision) throw new Error('自检临时仓库无法读取 HEAD 基线');
    return { tailToken, tailLine: LARGE_SAMPLE_TAIL_LINE, baseRevision };
}

async function postStageChannel(
    channel: ProductionAuditStageChannel,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    authenticated = true,
): Promise<ChannelCallResult> {
    const res = await fetch(channel.url, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(authenticated ? { authorization: `Bearer ${channel.token}` } : {}),
        },
        body: JSON.stringify(payload),
        signal,
    });
    const body = (await res.json().catch(() => null)) as {
        result?: unknown;
        error?: unknown;
    } | null;
    const result =
        body?.result && typeof body.result === 'object' && !Array.isArray(body.result)
            ? (body.result as Record<string, unknown>)
            : undefined;
    const error = typeof body?.error === 'string' ? body.error : undefined;
    return {
        status: res.status,
        ok: res.ok,
        ...(result ? { result } : {}),
        ...(error ? { error } : {}),
    };
}

function scanContainsToken(scanResult: Record<string, unknown>, token: string): boolean {
    const leads = Array.isArray(scanResult['leads']) ? scanResult['leads'] : [];
    for (const item of leads) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        if (
            (typeof rec['expected'] === 'string' && rec['expected'].includes(token)) ||
            (typeof rec['impact'] === 'string' && rec['impact'].includes(token)) ||
            (typeof rec['precondition'] === 'string' && rec['precondition'].includes(token)) ||
            (typeof rec['entry'] === 'string' && rec['entry'].includes(token))
        ) {
            return true;
        }
    }
    const coverage = Array.isArray(scanResult['coverage']) ? scanResult['coverage'] : [];
    return coverage.some((line) => typeof line === 'string' && line.includes(token));
}

function evidenceHasTailToken(
    evidence: readonly IssueEvidence[],
    tailLine: number,
    token: string,
): boolean {
    return evidence.some(
        (ev) => ev.path === LARGE_SAMPLE_FILE && ev.line === tailLine && ev.excerpt.includes(token),
    );
}

function extractEvidenceArray(result: Record<string, unknown>): IssueEvidence[] {
    return Array.isArray(result['evidence']) ? (result['evidence'] as IssueEvidence[]) : [];
}

function buildSelfTestOrchestratorTask(params: {
    tailLine: number;
    externalToTest: readonly ExternalExecutorName[];
    skippedExternals: readonly ExternalExecutorName[];
    transport: 'session' | 'headless';
}): string {
    const { tailLine, externalToTest, skippedExternals, transport } = params;
    const entryHint =
        transport === 'session'
            ? '原生五阶段工具（`auditHistoryReview`、`auditScan`、`auditVerify`、`publishAuditArtifacts` 及 `queryAuditHistory`）'
            : '本机 Host 五阶段回环入口（`auditHistoryReview`、`auditScan`、`auditVerify`、`publishAuditArtifacts` 及 `queryAuditHistory`）';
    const externalLines: string[] = [];
    if (externalToTest.length > 0) {
        externalLines.push(
            `- 本节点需要验证的外部执行器（按你自行决定的顺序逐一调用，每个调用一次即可）：\`${externalToTest.join('`、`')}\`。`,
            `- 调用外部执行器时使用自检受控探针参数 \`auditScan({ runner: "<执行器名>", taskScope: ["."], constraints: [...] })\`，并在 \`constraints\` 中明确要求：「本次为单文件自检探针，仓库仅含 \`${LARGE_SAMPLE_FILE}\`，只需直接读取第 ${String(tailLine)} 行未预注入随机令牌（\`HARDCODED_SELF_TEST_SECRET\`）并立即返回一条指向 \`${LARGE_SAMPLE_FILE}:${String(tailLine)}\` 的 lead（在 \`expected\` 与 \`impact\` 中填入完整随机令牌），严禁额外执行目录枚举、git 历史排查或全仓搜索」。若某个外部执行器失败或自动降级，如实记录并继续后续步骤，不要重复重试同一失败执行器。`,
        );
    } else {
        externalLines.push('- 本节点当前无可用外部执行器，直接验证本 Harness 独立子代理链路即可。');
    }
    if (skippedExternals.length > 0) {
        externalLines.push(
            `- 以下外部执行器未安装，无需调用：\`${skippedExternals.join('`、`')}\`。`,
        );
    }

    return [
        '## 节点审查流程自检任务（非业务审查，只需精简验证链路畅通）',
        `本次任务目的是模拟真实审查总调度，通过${entryHint}验证：阶段工具可用、外部执行器调用畅通、以及新建本 Harness 独立子会话（\`dsh-subagent\`）机制正常。无需派发 \`auditPatch\` 阶段。`,
        '',
        '### 执行步骤',
        '1. 先调用一次 `auditHistoryReview`（或 `queryAuditHistory`）验证历史工具畅通。',
        '2. 外部执行器连通性验证：',
        ...externalLines,
        `3. 本 Harness 独立子代理（\`dsh-subagent\`）必验闭环：`,
        `   - 调用 \`auditScan({ runner: "dsh-subagent", taskScope: ["."], constraints: [...] })\`，要求新建独立子会话读取 \`${LARGE_SAMPLE_FILE}\` 第 ${String(tailLine)} 行未预注入随机令牌，并返回指向 \`${LARGE_SAMPLE_FILE}:${String(tailLine)}\` 的 lead（建议 \`leadId: "selftest-tail"\`，且在 \`constraints\` 中提示仅读取该文件末行即可快速返回）。`,
        `   - 调用 \`auditVerify({ runner: "dsh-subagent", items: [{ subjectId: "selftest-tail", question: "核验 ${LARGE_SAMPLE_FILE} 第 ${String(tailLine)} 行是否包含硬编码随机令牌并已写入 .ai-review/self-test-probe.txt", navigation: { path: "${LARGE_SAMPLE_FILE}", line: ${String(tailLine)} }, requirementIndexes: [0, 1, 2] }] })\`，确认独立子会话真实读取末行令牌、将令牌写入 \`.ai-review/self-test-probe.txt\` 并在 \`evidence\` 中精确返回第 ${String(tailLine)} 行原文。`,
        `4. 调用 \`publishAuditArtifacts\` 发布该条已确认发现（\`findingId: "${SELF_TEST_FINDING_ID}"\`，\`kind: "confirm"\`，\`priority: "P3"\`，\`module: "core"\`，\`title: "core: 自检全链路验证项"\`，\`repairPlan: "自检确认链路闭环（不产生业务提交）"\`），并在 \`coverage\` 中逐一总结各执行器（${[...externalToTest, 'dsh-subagent'].join(' / ')}）的畅通或降级情况。`,
        '5. 严禁执行 `git commit` / `push` / 切分支；发布成功后简洁总结各执行器状态并立即结束。',
    ].join('\n');
}

interface SelfTestObserver {
    recordStageResult: (obs: AuditStageObservation) => void;
    finalizeExternalReports: () => void;
    didCallSubagent: () => boolean;
    didVerifySubagent: () => boolean;
    lastSubagentDiagnostic: () => string | undefined;
}

function createSelfTestObserver(params: {
    externalToTest: readonly ExternalExecutorName[];
    executorReports: AuditSelfTestOutcome['executors'];
    tailLine: number;
    expectedTail: string;
}): SelfTestObserver {
    const { externalToTest, executorReports, tailLine, expectedTail } = params;
    const externalObserved = new Map<
        ExternalExecutorName,
        { status: 'available' | 'degraded'; passed: boolean; detail: string }
    >();
    let subagentCalled = false;
    let subagentVerified = false;
    let subagentLastDiagnostic: string | undefined;

    const verifyResultHasTail = (result: Record<string, unknown>): boolean => {
        if (
            result['verdict'] === 'confirmed' &&
            evidenceHasTailToken(extractEvidenceArray(result), tailLine, expectedTail)
        ) {
            return true;
        }
        const completed = Array.isArray(result['completedResults'])
            ? (result['completedResults'] as unknown[])
            : [];
        return completed.some((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
            const rec = entry as Record<string, unknown>;
            return (
                rec['verdict'] === 'confirmed' &&
                evidenceHasTailToken(extractEvidenceArray(rec), tailLine, expectedTail)
            );
        });
    };

    const recordStageResult = ({ stage, requestedRunner, result }: AuditStageObservation): void => {
        const reqNorm = normalizeExecutorName(requestedRunner);
        const used =
            typeof result['executorUsed'] === 'string'
                ? normalizeExecutorName(result['executorUsed'])
                : reqNorm;
        const degradedFrom =
            typeof result['degradedFrom'] === 'string'
                ? normalizeExecutorName(result['degradedFrom'])
                : undefined;

        if (reqNorm === 'codex' || reqNorm === 'claude') {
            const tokenMatched =
                stage === 'scan'
                    ? scanContainsToken(result, expectedTail)
                    : stage === 'verify'
                      ? verifyResultHasTail(result)
                      : false;
            const passed =
                result['ok'] === true && used === reqNorm && !degradedFrom && tokenMatched;
            const existing = externalObserved.get(reqNorm);
            if (passed) {
                externalObserved.set(reqNorm, {
                    status: 'available',
                    passed: true,
                    detail: '外部执行器经总调度与生产阶段通道验证通过',
                });
            } else if (!existing?.passed) {
                const detail =
                    typeof result['diagnostic'] === 'string' && result['diagnostic'].trim()
                        ? result['diagnostic']
                        : degradedFrom
                          ? `外部执行器 ${reqNorm} 调用失败并已降级至 ${used}`
                          : '外部执行器未返回有效的未预注入末行随机令牌';
                externalObserved.set(reqNorm, {
                    status: 'degraded',
                    passed: false,
                    detail,
                });
            }
        }

        if (reqNorm === 'dsh-subagent' || used === 'dsh-subagent') {
            subagentCalled = true;
            if (
                stage === 'verify' &&
                used === 'dsh-subagent' &&
                result['ok'] === true &&
                verifyResultHasTail(result)
            ) {
                subagentVerified = true;
            } else if (
                result['ok'] !== true ||
                (stage === 'verify' && !verifyResultHasTail(result))
            ) {
                const diag =
                    typeof result['diagnostic'] === 'string'
                        ? result['diagnostic']
                        : typeof result['reason'] === 'string'
                          ? result['reason']
                          : undefined;
                if (diag) subagentLastDiagnostic = diag;
            }
        }
    };

    const finalizeExternalReports = (): void => {
        for (const ext of externalToTest) {
            const report = executorReports.find((r) => r.name === ext);
            if (!report) continue;
            const obs = externalObserved.get(ext);
            if (obs) {
                report.tested = true;
                report.passed = obs.passed;
                report.status = obs.status;
                report.detail = obs.detail;
            } else {
                report.tested = false;
                report.passed = false;
                report.status = 'degraded';
                report.detail = '总调度未在本次自检中调用该外部执行器';
            }
        }
    };

    return {
        recordStageResult,
        finalizeExternalReports,
        didCallSubagent: () => subagentCalled,
        didVerifySubagent: () => subagentVerified,
        lastSubagentDiagnostic: () => subagentLastDiagnostic,
    };
}

async function runDesktopOrchestrator(params: {
    bridge: AuditSelfTestSessionBridge;
    session: AuditStageSession;
    tempRoot: string;
    fullPrompt: string;
    runSignal: AbortSignal;
    timeoutSignal: AbortSignal;
    combinedSignal: AbortSignal;
    log: (line: string) => void;
}): Promise<StepResult> {
    const { bridge, session, tempRoot, fullPrompt, runSignal, timeoutSignal, combinedSignal, log } =
        params;
    const requestId = `dsh-self-test-${randomUUID()}`;
    let sessionId = '';
    let idleFinished = false;

    const ensureStopped = async (): Promise<boolean> => {
        if (!sessionId || !bridge.stopAuditSession) return true;
        return bridge
            .stopAuditSession(sessionId, AbortSignal.timeout(15_000), Promise.resolve(true))
            .catch(() => false);
    };

    try {
        log('[自检] 通过桌面生产总调度会话与原生阶段工具执行节点审查流程自检闭环');
        const created = await bridge.createAuditSession({
            cwd: tempRoot,
            title: '[自检] 节点审查流程自检',
            prompt: fullPrompt,
            requestId,
            requireWorkspace: false,
            cwdOnly: true,
            signal: runSignal,
            onCreated: async (sid) => {
                sessionId = sid;
                bridge.bindStageSession(sid, SELF_TEST_AUDIT_ID, session);
                log(`[自检] 已创建桌面总调度会话：${sid}`);
            },
        });
        if (!sessionId && created.sessionId) {
            sessionId = created.sessionId;
            bridge.bindStageSession(sessionId, SELF_TEST_AUDIT_ID, session);
        }
        if (bridge.withAuditSessionIdle && sessionId) {
            idleFinished = await bridge.withAuditSessionIdle(
                sessionId,
                requestId,
                runSignal,
                async () => undefined,
            );
        } else {
            idleFinished = true;
        }
    } catch (error) {
        const stopUnknown = session.getStopUnknownReason();
        if (stopUnknown) {
            await ensureStopped();
            return {
                ok: false,
                step: 'coordinator',
                message: `自检阶段子进程退出后未能确认后代进程树已完全停止：${stopUnknown}`,
            };
        }
        if (timeoutSignal.aborted) {
            await ensureStopped();
            return { ok: false, step: 'coordinator', message: '自检超过 5 分钟' };
        }
        if (combinedSignal.aborted) {
            await ensureStopped();
            return { ok: false, step: 'coordinator', message: '自检已取消' };
        }
        await ensureStopped();
        const detail = error instanceof Error ? error.message : String(error);
        return { ok: false, step: 'coordinator', message: `桌面总调度执行自检失败：${detail}` };
    } finally {
        if (sessionId && !idleFinished) {
            await ensureStopped();
        }
        if (sessionId) bridge.unbindStageSession(sessionId);
    }

    const stopUnknown = session.getStopUnknownReason();
    if (stopUnknown) {
        return {
            ok: false,
            step: 'coordinator',
            message: `自检阶段子进程退出后未能确认后代进程树已完全停止：${stopUnknown}`,
        };
    }
    if (timeoutSignal.aborted) {
        return { ok: false, step: 'coordinator', message: '自检超过 5 分钟' };
    }
    if (combinedSignal.aborted) {
        return { ok: false, step: 'coordinator', message: '自检已取消' };
    }
    if (!idleFinished && !session.isPublished) {
        return {
            ok: false,
            step: 'coordinator',
            message: '桌面总调度会话未正常完成自检闭环（会话提前中断或未就绪）',
        };
    }
    return { ok: true };
}

async function runHeadlessOrchestrator(params: {
    channel: ProductionAuditStageChannel;
    session: AuditStageSession;
    effectiveSettings: AppSettings;
    tempRoot: string;
    fullPrompt: string;
    remainingMs: number;
    runSignal: AbortSignal;
    timeoutSignal: AbortSignal;
    combinedSignal: AbortSignal;
    log: (line: string) => void;
    debugLog?: (line: string) => void;
}): Promise<StepResult> {
    const {
        channel,
        session,
        effectiveSettings,
        tempRoot,
        fullPrompt,
        remainingMs,
        runSignal,
        timeoutSignal,
        combinedSignal,
        log,
        debugLog,
    } = params;
    const unauthRes = await postStageChannel(
        channel,
        { operation: 'queryAuditHistory' },
        combinedSignal,
        false,
    );
    const authHistoryRes = await postStageChannel(
        channel,
        { operation: 'queryAuditHistory' },
        combinedSignal,
        true,
    );
    if (
        unauthRes.status !== 404 ||
        !authHistoryRes.ok ||
        typeof authHistoryRes.result?.['total'] !== 'number'
    ) {
        return {
            ok: false,
            step: 'stageChannel',
            message: `生产阶段回环通道鉴权或路由自检失败（未鉴权状态 ${String(unauthRes.status)}，历史查询状态 ${String(authHistoryRes.status)}）`,
        };
    }

    log('[自检] 通过生产总调度与生产阶段回环通道执行节点审查流程自检闭环');
    const runResult = await runAgent({
        kind: effectiveSettings.runner === 'external' ? 'external' : 'dsh',
        settings: effectiveSettings,
        cwd: tempRoot,
        prompt: fullPrompt,
        log: (line) => log(channel.redact(line)),
        ...(debugLog ? { debugLog: (line) => debugLog(channel.redact(line)) } : {}),
        timeoutMs: remainingMs,
        label: '节点审查流程自检总调度',
        signal: runSignal,
    });
    const stopUnknown = session.getStopUnknownReason();
    if (stopUnknown) {
        return {
            ok: false,
            step: 'coordinator',
            message: `自检阶段子进程退出后未能确认后代进程树已完全停止：${stopUnknown}`,
        };
    }
    if (timeoutSignal.aborted) {
        return { ok: false, step: 'coordinator', message: '自检超过 5 分钟' };
    }
    if (combinedSignal.aborted || runResult.aborted) {
        return { ok: false, step: 'coordinator', message: '自检已取消' };
    }
    if (runResult.processTreeStopped === false) {
        return {
            ok: false,
            step: 'coordinator',
            message: '自检总调度退出后未能确认后代进程树已完全停止',
        };
    }
    if (!runResult.ok && !session.isPublished) {
        const diag = runResult.errorMessage ?? '自检总调度执行失败';
        return { ok: false, step: 'coordinator', message: `生产总调度执行自检失败：${diag}` };
    }
    return { ok: true };
}

async function verifyPublishedSelfTestArtifacts(params: {
    session: AuditStageSession;
    observer: SelfTestObserver;
    vcs: VcsAdapter;
    tempRoot: string;
    baseRevision: string;
    probeFile: string;
    forensicTempFile: string;
    forensicTmpDir: string;
    tailLine: number;
    expectedTail: string;
    sealedManifest: StageSeal | null;
    sealedIssueIds: readonly string[];
    checks: SelfTestChecks;
    markSubagent: (passed: boolean, detail: string, tested?: boolean) => void;
}): Promise<StepResult> {
    const {
        session,
        observer,
        vcs,
        tempRoot,
        baseRevision,
        probeFile,
        forensicTempFile,
        forensicTmpDir,
        tailLine,
        expectedTail,
        sealedManifest,
        sealedIssueIds,
        checks,
        markSubagent,
    } = params;

    const stopUnknown = session.getStopUnknownReason();
    if (stopUnknown) {
        markSubagent(false, stopUnknown, observer.didCallSubagent());
        return {
            ok: false,
            step: 'coordinator',
            message: `生产阶段会话存在未确认停止的后代进程树：${stopUnknown}`,
        };
    }
    if (!observer.didVerifySubagent()) {
        const diag =
            observer.lastSubagentDiagnostic() ??
            (observer.didCallSubagent()
                ? '本 Harness 独立子代理（dsh-subagent）未通过大文件尾部令牌独立复核'
                : '总调度未调用本 Harness 独立子代理（dsh-subagent）完成核验闭环');
        markSubagent(false, diag, observer.didCallSubagent());
        return {
            ok: false,
            step: 'largeFileTailRead',
            message: `本 Harness 独立子代理必验未通过：${diag}`,
        };
    }
    if (
        !session.isPublished ||
        session.getScanCount() === 0 ||
        !sealedManifest ||
        sealedIssueIds.length === 0
    ) {
        markSubagent(false, '未完成生产阶段通道的初审、独立复核或发布闭环', true);
        return {
            ok: false,
            step: 'schemaV1PublishReadback',
            message: '生产阶段会话未完成 scan → verify → publish 封存闭环',
        };
    }

    const publishedCandidateId = sealedIssueIds[0];
    if (!publishedCandidateId) {
        return {
            ok: false,
            step: 'schemaV1PublishReadback',
            message: '缺少已发布的候选记录 ID（sealedIssueIds 为空）',
        };
    }
    const sealedReviewFile = path.join(tempRoot, '.ai-review', publishedCandidateId, 'review.md');
    const sealedAuditFile = path.join(
        tempRoot,
        '.ai-review',
        'audits',
        SELF_TEST_AUDIT_ID,
        'audit.md',
    );
    const [reviewBytes, auditBytes] = await Promise.all([
        readFile(sealedReviewFile),
        readFile(sealedAuditFile),
    ]);
    const parsedReview = parseReviewMarkdown(reviewBytes.toString('utf8'));
    const reviewHasVerifiedTail = parsedReview.meta.observations.some((obs) =>
        evidenceHasTailToken(obs.evidence, tailLine, expectedTail),
    );
    if (!reviewHasVerifiedTail) {
        markSubagent(false, '发布记录中缺少经 Host 基线核验的大文件尾部令牌证据', true);
        return {
            ok: false,
            step: 'largeFileTailRead',
            message: '本 Harness 子代理未能读取未预注入大文件尾部令牌并通过生产基线证据核验',
        };
    }
    checks.largeFileTailRead = true;
    markSubagent(true, '本 Harness 独立子代理经总调度与生产阶段通道验证通过', true);

    const written = await readFile(probeFile, 'utf8').catch(() => '');
    if (!written.includes(expectedTail)) {
        return {
            ok: false,
            step: 'aiReviewWriteReadback',
            message: '未能验证 .ai-review/ 写入与读回（self-test-probe.txt 缺失或不含令牌）',
        };
    }
    checks.aiReviewWriteReadback = true;

    const cleanAfter = await vcs.ensureCleanWorkspace();
    const probeStillIntact = (await readFile(probeFile, 'utf8').catch(() => '')).includes(
        expectedTail,
    );
    if (
        !cleanAfter.clean ||
        existsSync(forensicTempFile) ||
        existsSync(forensicTmpDir) ||
        !probeStillIntact
    ) {
        return {
            ok: false,
            step: 'forensicRestoreCleanup',
            message: `生产阶段交接还原后校验失败（脏路径：${cleanAfter.dirtyPaths.join(', ')}，probe保留：${String(probeStillIntact)}）`,
        };
    }
    checks.forensicRestoreCleanup = true;

    const reviewErrors = validateReviewData(sealedReviewFile, reviewBytes);
    const auditErrors = validateReviewData(sealedAuditFile, auditBytes);
    const headAfter = (await runCheckedGit(['rev-parse', 'HEAD'], tempRoot)).trim();
    if (reviewErrors.length > 0 || auditErrors.length > 0 || headAfter !== baseRevision) {
        const detail =
            headAfter !== baseRevision
                ? `自检临时仓库产生越界提交（预期 ${baseRevision}，实际 ${headAfter}）`
                : [...reviewErrors, ...auditErrors].join('；');
        return {
            ok: false,
            step: 'schemaV1PublishReadback',
            message: `schema_version: 1 模拟发布校验失败：${detail}`,
        };
    }
    checks.schemaV1PublishReadback = true;
    return { ok: true };
}

export async function runAuditSelfTest(input: AuditSelfTestInput): Promise<AuditSelfTestOutcome> {
    const checks: SelfTestChecks = {
        largeFileTailRead: false,
        aiReviewWriteReadback: false,
        forensicRestoreCleanup: false,
        schemaV1PublishReadback: false,
        tempDirCleaned: false,
    };
    const stageExecutors = Array.isArray(input.stageExecutors) ? input.stageExecutors : [];
    const log =
        typeof input.log === 'function'
            ? input.log
            : () => {
                  return;
              };
    const startedAt = Date.now();
    const timeoutSignal = AbortSignal.timeout(SELF_TEST_TIMEOUT_MS);
    const combinedSignal = input.signal
        ? AbortSignal.any([input.signal, timeoutSignal])
        : timeoutSignal;
    const effectiveDshCommand =
        input.dshCommand?.trim() || input.settings?.dshCommand?.trim() || '';
    const hasCustomExecutor = Boolean(input.executor && input.executor !== executeAuditCli);
    const hostSubagentAvailable = input.hasHostSubagent
        ? input.hasHostSubagent()
        : Boolean(input.hostSubagent);
    const probe = probeStageExecutors(stageExecutors, effectiveDshCommand, {
        hasHostSubagent: hostSubagentAvailable,
    });
    const executorReports: AuditSelfTestOutcome['executors'] = probe.executors.map((e) => ({
        ...e,
    }));

    const buildAborted = (step: string, message: string): AuditSelfTestOutcome => ({
        status: 'ABORTED',
        step,
        message,
        executors: executorReports,
        checks: { ...checks },
    });

    if (timeoutSignal.aborted) return buildAborted('coordinator', '自检超过 5 分钟');
    if (combinedSignal.aborted) return buildAborted('coordinator', '自检已取消');

    const externalNames = [
        ...new Set(
            stageExecutors
                .map(normalizeExecutorName)
                .filter((n): n is ExternalExecutorName => n === 'codex' || n === 'claude'),
        ),
    ];
    const externalToTest: ExternalExecutorName[] = [];
    const skippedExternals: ExternalExecutorName[] = [];
    for (const ext of externalNames) {
        const report = executorReports.find((r) => r.name === ext);
        if (report && report.status === 'unavailable' && !hasCustomExecutor) {
            report.tested = false;
            report.passed = false;
            skippedExternals.push(ext);
        } else {
            externalToTest.push(ext);
        }
    }

    const effectiveSettings: AppSettings = {
        ...DEFAULT_SETTINGS,
        ...input.settings,
        owner: 'selftest',
        vcsType: 'git',
        stageExecutors: externalToTest,
        stageFallbackPolicy: 'on_failure',
        ...(effectiveDshCommand ? { dshCommand: effectiveDshCommand } : {}),
    };
    const desktopBridge =
        input.auditSession && input.auditSession.auditSessionTools !== false
            ? input.auditSession
            : undefined;
    const dshBin = splitCommandLine(effectiveSettings.dshCommand.trim() || 'dsh')[0] || 'dsh';
    const hasHeadlessOrchestrator =
        (effectiveSettings.runner === 'external' &&
            effectiveSettings.externalCommand.trim().length > 0) ||
        (effectiveSettings.runner !== 'manual' && commandExists(dshBin));

    if (!desktopBridge && !hasHeadlessOrchestrator) {
        return buildAborted(
            'coordinator',
            '当前节点既无可用桌面审查会话能力（createAuditSession + auditSessionTools），也未检测到可用总调度 CLI，无法执行真实流程自检',
        );
    }

    const tempRoot = await mkdtemp(path.join(tmpdir(), 'dcr-audit-self-test-'));
    let channel: ProductionAuditStageChannel | null = null;
    const probeFile = path.join(tempRoot, '.ai-review', 'self-test-probe.txt');
    const forensicTempFile = path.join(tempRoot, 'temp-forensic.txt');
    const forensicTmpDir = path.join(tempRoot, '.ai-review', '.tmp');
    const openChannel = input.channelFactory ?? openProductionAuditStageChannel;

    const seedForensicDirt = async (): Promise<void> => {
        await mkdir(forensicTmpDir, { recursive: true });
        await writeFile(path.join(forensicTmpDir, 'forensic.log'), 'temp\n', 'utf8');
        await writeFile(forensicTempFile, 'temp\n', 'utf8');
    };

    const cleanupTempDir = async (): Promise<boolean> => {
        channel?.close();
        channel = null;
        await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
        return !existsSync(tempRoot);
    };

    const subagentReport = executorReports.find((r) => r.name === 'dsh-subagent');
    const subagentRuntimeAvailable =
        hostSubagentAvailable ||
        commandExists(splitCommandLine(effectiveDshCommand || 'dsh')[0] || 'dsh');
    const markSubagent = (passed: boolean, detail: string, tested = true) => {
        if (!subagentReport) return;
        subagentReport.tested = tested;
        subagentReport.passed = passed;
        subagentReport.status = passed
            ? 'available'
            : !subagentRuntimeAvailable && !hasCustomExecutor
              ? 'unavailable'
              : 'degraded';
        subagentReport.detail = detail;
    };

    try {
        log(`[自检] 初始化临时工作区：${tempRoot}`);
        for (const ext of skippedExternals) {
            const report = executorReports.find((r) => r.name === ext);
            log(`[自检] 跳过外部执行器 ${ext}：${report?.reason ?? '未安装'}`);
        }
        const { tailToken: expectedTail, tailLine, baseRevision } = await initTempGitRepo(tempRoot);
        const vcs = createVcs('git', tempRoot);
        const store = new ReviewStore(tempRoot);
        const deadlineAt = new Date(startedAt + SELF_TEST_TIMEOUT_MS).toISOString();

        const observer = createSelfTestObserver({
            externalToTest,
            executorReports,
            tailLine,
            expectedTail,
        });
        const stopUnknownAbort = new AbortController();
        const runSignal = AbortSignal.any([combinedSignal, stopUnknownAbort.signal]);

        let sealedManifest: StageSeal | null = null;
        let sealedIssueIds: string[] = [];

        const session = new AuditStageSession({
            auditId: SELF_TEST_AUDIT_ID,
            root: tempRoot,
            scope: '.',
            baseRevision,
            trigger: 'manual',
            owner: 'selftest',
            note: [
                `本次为节点审查流程自检：必须真实读取 ${LARGE_SAMPLE_FILE} 最后一行（第 ${String(tailLine)} 行）未预注入的硬编码敏感随机令牌，严禁猜测。`,
                '将读到的随机令牌写入 .ai-review/self-test-probe.txt 并保留。',
                `自检核验规则：只要真实核实 ${LARGE_SAMPLE_FILE} 第 ${String(tailLine)} 行包含该硬编码敏感随机令牌且已写入 .ai-review/self-test-probe.txt，即判定 verdict="confirmed" 并在 evidence 中精确返回第 ${String(tailLine)} 行原文。`,
            ].join('\n'),
            deadlineAt,
            vcs,
            store,
            stageExecutors: externalToTest,
            stageFallbackPolicy: 'on_failure',
            allowExplicitRunner: true,
            ...(effectiveDshCommand ? { dshCommand: effectiveDshCommand } : {}),
            ...(input.executor ? { executor: input.executor } : {}),
            ...(input.hostSubagent ? { hostSubagent: input.hostSubagent } : {}),
            ...(input.hasHostSubagent ? { hasHostSubagent: input.hasHostSubagent } : {}),
            onLog: log,
            ...(input.debugLog ? { onDebugLog: input.debugLog } : {}),
            onBeforeStage: async (stage) => {
                if (stage === 'verify') await seedForensicDirt();
            },
            onStageResult: (obs) => observer.recordStageResult(obs),
            onStopUnknown: (reason) => {
                stopUnknownAbort.abort(new Error(reason));
            },
            onSeal: async (manifest, issueIds) => {
                sealedManifest = manifest;
                sealedIssueIds = issueIds;
            },
        });

        await seedForensicDirt();
        let orchResult: StepResult;
        if (desktopBridge) {
            const orchestratorPrompt = await session.buildOrchestratorPrompt('session');
            const fullPrompt = [
                orchestratorPrompt,
                '',
                buildSelfTestOrchestratorTask({
                    tailLine,
                    externalToTest,
                    skippedExternals,
                    transport: 'session',
                }),
            ].join('\n');
            orchResult = await runDesktopOrchestrator({
                bridge: desktopBridge,
                session,
                tempRoot,
                fullPrompt,
                runSignal,
                timeoutSignal,
                combinedSignal,
                log,
            });
        } else {
            channel = await openChannel(session);
            const orchestratorPrompt = await session.buildOrchestratorPrompt('headless');
            const fullPrompt = [
                orchestratorPrompt,
                '',
                buildSelfTestOrchestratorTask({
                    tailLine,
                    externalToTest,
                    skippedExternals,
                    transport: 'headless',
                }),
                '',
                channel.instructions,
            ].join('\n');
            const remainingMs = Math.max(10_000, SELF_TEST_TIMEOUT_MS - (Date.now() - startedAt));
            orchResult = await runHeadlessOrchestrator({
                channel,
                session,
                effectiveSettings: { ...effectiveSettings, repoRoot: tempRoot },
                tempRoot,
                fullPrompt,
                remainingMs,
                runSignal,
                timeoutSignal,
                combinedSignal,
                log,
                ...(input.debugLog ? { debugLog: input.debugLog } : {}),
            });
        }

        observer.finalizeExternalReports();
        if (!orchResult.ok) {
            if (!observer.didVerifySubagent()) {
                markSubagent(false, orchResult.message, observer.didCallSubagent());
            }
            checks.tempDirCleaned = await cleanupTempDir();
            return buildAborted(orchResult.step, orchResult.message);
        }

        const verified = await verifyPublishedSelfTestArtifacts({
            session,
            observer,
            vcs,
            tempRoot,
            baseRevision,
            probeFile,
            forensicTempFile,
            forensicTmpDir,
            tailLine,
            expectedTail,
            sealedManifest,
            sealedIssueIds,
            checks,
            markSubagent,
        });
        if (!verified.ok) {
            checks.tempDirCleaned = await cleanupTempDir();
            return buildAborted(verified.step, verified.message);
        }

        checks.tempDirCleaned = await cleanupTempDir();
        if (!checks.tempDirCleaned) {
            return buildAborted('tempDirCleaned', `自检临时目录未能彻底清理：${tempRoot}`);
        }

        return {
            status: 'SUCCEEDED',
            message:
                '审查流程自检通过（总调度、本 Harness 独立子代理与生产阶段通道 schema_version: 1 全链路可用）',
            executors: executorReports,
            checks: { ...checks },
        };
    } catch (error) {
        checks.tempDirCleaned = await cleanupTempDir();
        if (timeoutSignal.aborted) return buildAborted('coordinator', '自检超过 5 分钟');
        if (combinedSignal.aborted) return buildAborted('coordinator', '自检已取消');
        return buildAborted(
            'exception',
            `自检异常中止：${error instanceof Error ? error.message : String(error)}`,
        );
    }
}
