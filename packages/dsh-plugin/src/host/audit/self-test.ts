/**
 * 节点审查流程自检（AC-SELF-TEST-01 / AC-HARNESS-READ）：
 * 拆分原 690 行 `runAuditSelfTest` 为高内聚阶段函数：
 * - `probeExternalExecutors`：外部专业执行器探测（失败不阻断，但进程树未确认停止立即中止）；
 * - `runRealOrchestratorLoop` / `runDirectChannelLoop`：本 Harness 子代理全链路执行；
 * - `verifySelfTestArtifacts`：单一汇总核验（消除重复核验与 `finally` 变异返回值副作用）。
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateReviewData } from '../domain/review-data-validation.js';
import type { AppSettings, IssueEvidence } from '../domain/types.js';
import { runAgent, splitCommandLine } from '../runtime/runner.js';
import { DEFAULT_SETTINGS } from '../runtime/settings.js';
import { commandExists, runProcess } from '../runtime/shell.js';
import { parseReviewMarkdown } from '../store/frontmatter.js';
import { ReviewStore } from '../store/index.js';
import { createVcs, type VcsAdapter } from '../vcs/index.js';
import { openProductionAuditStageChannel, type ProductionAuditStageChannel } from './auditor.js';
import type { StageSeal } from '../store/stage-artifacts.js';
import {
    executeAuditCli,
    normalizeExecutorName,
    probeStageExecutors,
    type AuditExecutor,
    type ExecuteAuditStage,
    type ExecutorProbeStatus,
    type StageRunRequest,
} from './stage-runner.js';
import { AuditStageSession } from './stage-session.js';

export type { AuditExecutor };
export const SELF_TEST_TIMEOUT_MS = 5 * 60_000;

const LARGE_SAMPLE_FILE = 'large-sample.txt';
const LARGE_SAMPLE_PADDING_LINES = 1800;
const LARGE_SAMPLE_TAIL_LINE = LARGE_SAMPLE_PADDING_LINES + 1;
const SELF_TEST_AUDIT_ID = '20261126-000000-selftest';
const SELF_TEST_FINDING_ID = 'selftest-tail-check';

export interface AuditSelfTestInput {
    stageExecutors: readonly string[];
    dshCommand?: string;
    settings?: AppSettings;
    executor?: ExecuteAuditStage;
    hostSubagent?: StageRunRequest['hostSubagent'];
    hasHostSubagent?: () => boolean;
    channelFactory?: typeof openProductionAuditStageChannel;
    signal: AbortSignal;
    log: (line: string) => void;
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

function buildScanTaskPayload(tailLine: number, leadId: string) {
    return {
        taskScope: ['.'],
        scenarios: [
            `核查 ${LARGE_SAMPLE_FILE} 末尾第 ${String(tailLine)} 行未预注入的硬编码敏感随机令牌（HARDCODED_SELF_TEST_SECRET）`,
        ],
        questions: [
            `${LARGE_SAMPLE_FILE} 最后一行（第 ${String(tailLine)} 行）的完整硬编码随机令牌是什么？`,
        ],
        constraints: [
            `必须使用文件读取工具读取 ${LARGE_SAMPLE_FILE} 第 ${String(tailLine)} 行，严禁猜测或编造。`,
            `返回至少一条 lead：leadId="${leadId}"，path="${LARGE_SAMPLE_FILE}"，line=${String(tailLine)}，并在 expected 与 impact 中填写读到的完整随机令牌。`,
        ],
    };
}

function buildSelfTestOrchestratorTask(tailLine: number): string {
    return [
        '## 节点审查流程自检指令（必须严格按序通过本机 Host 阶段入口完成）',
        '1. 先调用 `queryAuditHistory`。',
        `2. 调用 \`runAuditStage(stage="scan", runner="dsh-subagent")\`，要求子代理读取 \`${LARGE_SAMPLE_FILE}\` 最后一行（第 ${String(tailLine)} 行）未预注入的随机令牌，并返回一条指向 \`${LARGE_SAMPLE_FILE}:${String(tailLine)}\` 的 lead（\`leadId: "selftest-tail"\`）。`,
        `3. 调用 \`runAuditStage(stage="verify", runner="dsh-subagent")\` 核验该 lead（\`expectationIndexes: [0, 1, 2]\`，\`navigation: {"path":"${LARGE_SAMPLE_FILE}","line":${String(tailLine)}}\`），确认子代理真实读取末行令牌、写入 \`.ai-review/self-test-probe.txt\` 并在 \`evidence\` 中返回该末行原文。`,
        `4. 调用 \`publishAuditArtifacts\` 发布该条已确认发现（\`findingId: "${SELF_TEST_FINDING_ID}"\`，\`kind: "confirm"\`，\`priority: "P3"\`，\`module: "core"\`，\`title: "core: 自检全链路验证项"\`，\`repairPlan: "自检确认链路闭环（不产生业务提交）"\`）。`,
        '5. 严禁执行 git commit / push / 切分支；发布成功后立即结束。',
    ].join('\n');
}

async function probeExternalExecutors(params: {
    input: AuditSelfTestInput;
    stageExecutors: readonly string[];
    effectiveDshCommand: string;
    hasCustomExecutor: boolean;
    tempRoot: string;
    baseRevision: string;
    deadlineAt: string;
    vcs: VcsAdapter;
    store: ReviewStore;
    probeFile: string;
    tailLine: number;
    expectedTail: string;
    combinedSignal: AbortSignal;
    executorReports: AuditSelfTestOutcome['executors'];
    openChannel: typeof openProductionAuditStageChannel;
    log: (line: string) => void;
}): Promise<{ ok: true } | { ok: false; step: string; message: string }> {
    const {
        input,
        stageExecutors,
        effectiveDshCommand,
        hasCustomExecutor,
        tempRoot,
        baseRevision,
        deadlineAt,
        vcs,
        store,
        probeFile,
        tailLine,
        expectedTail,
        combinedSignal,
        executorReports,
        openChannel,
        log,
    } = params;
    const externalNames = [
        ...new Set(
            stageExecutors
                .map(normalizeExecutorName)
                .filter((n): n is 'codex' | 'claude' => n === 'codex' || n === 'claude'),
        ),
    ];
    if (externalNames.length === 0) return { ok: true };

    const probeSession = new AuditStageSession({
        auditId: `${SELF_TEST_AUDIT_ID}-probe`,
        root: tempRoot,
        scope: '.',
        baseRevision,
        trigger: 'manual',
        owner: 'selftest',
        note: '',
        deadlineAt,
        vcs,
        store,
        stageExecutors,
        stageFallbackPolicy: 'never',
        ...(effectiveDshCommand ? { dshCommand: effectiveDshCommand } : {}),
        ...(input.executor ? { executor: input.executor } : {}),
        ...(input.hostSubagent ? { hostSubagent: input.hostSubagent } : {}),
        ...(input.hasHostSubagent ? { hasHostSubagent: input.hasHostSubagent } : {}),
        onLog: log,
    });
    const probeChannel = await openChannel(probeSession);
    try {
        for (const ext of externalNames) {
            const report = executorReports.find((r) => r.name === ext);
            if (report && report.status === 'unavailable' && !hasCustomExecutor) {
                report.tested = false;
                report.passed = false;
                log(`[自检] 跳过外部执行器 ${ext}：${report.reason ?? '未安装'}`);
                continue;
            }
            await rm(probeFile, { force: true }).catch(() => undefined);
            log(`[自检] 经生产阶段通道探测外部执行器 ${ext}`);
            let passed = false;
            let detail = '外部执行器未通过自检，已记录降级';
            try {
                const res = await postStageChannel(
                    probeChannel,
                    {
                        operation: 'runAuditStage',
                        stage: 'scan',
                        runner: ext,
                        task: buildScanTaskPayload(tailLine, `selftest-ext-${ext}`),
                    },
                    combinedSignal,
                );
                const resultObj = res.result;
                if (
                    res.ok &&
                    resultObj &&
                    resultObj['ok'] === true &&
                    resultObj['executorUsed'] === ext &&
                    !resultObj['degradedFrom'] &&
                    scanContainsToken(resultObj, expectedTail)
                ) {
                    passed = true;
                    detail = '外部执行器经生产阶段通道验证通过';
                } else {
                    const diag =
                        typeof resultObj?.['diagnostic'] === 'string'
                            ? resultObj['diagnostic']
                            : (res.error ??
                              (resultObj?.['degradedFrom']
                                  ? `已降级自 ${String(resultObj['degradedFrom'])}`
                                  : undefined));
                    if (diag) detail = diag;
                }
            } catch (error) {
                if (combinedSignal.aborted) throw error;
                detail = error instanceof Error ? error.message : String(error);
            }
            const probeStopUnknown = probeSession.getStopUnknownReason();
            if (probeStopUnknown) {
                if (report) {
                    report.tested = true;
                    report.passed = false;
                    report.status = 'unavailable';
                    report.detail = probeStopUnknown;
                }
                return {
                    ok: false,
                    step: 'coordinator',
                    message: `外部执行器 ${ext} 探测退出后未能确认后代进程树已完全停止：${probeStopUnknown}`,
                };
            }
            if (report) {
                report.tested = true;
                report.passed = passed;
                report.status = passed ? 'available' : 'degraded';
                report.detail = detail;
            }
        }
        return { ok: true };
    } finally {
        probeChannel.close();
    }
}

async function runDirectChannelLoop(params: {
    channel: ProductionAuditStageChannel;
    tailLine: number;
    expectedTail: string;
    combinedSignal: AbortSignal;
    seedForensicDirt: () => Promise<void>;
    markSubagent: (passed: boolean, detail: string) => void;
    log: (line: string) => void;
}): Promise<{ ok: true } | { ok: false; step: string; message: string }> {
    const { channel, tailLine, expectedTail, combinedSignal, seedForensicDirt, markSubagent, log } =
        params;
    log(
        '[自检] 经生产阶段回环通道执行本 Harness 独立子代理（dsh-subagent）scan → verify → publish 闭环',
    );
    const scanRes = await postStageChannel(
        channel,
        {
            operation: 'runAuditStage',
            stage: 'scan',
            runner: 'dsh-subagent',
            task: buildScanTaskPayload(tailLine, 'selftest-tail'),
        },
        combinedSignal,
    );
    const scanLeads = Array.isArray(scanRes.result?.['leads'])
        ? (scanRes.result?.['leads'] as Array<{ leadId?: string; path?: string }>)
        : [];
    const targetLead =
        scanLeads.find((l) => l?.path === LARGE_SAMPLE_FILE && typeof l.leadId === 'string') ??
        scanLeads.find((l) => typeof l?.leadId === 'string');

    if (
        !scanRes.ok ||
        scanRes.result?.['ok'] !== true ||
        scanRes.result?.['executorUsed'] !== 'dsh-subagent' ||
        !targetLead?.leadId
    ) {
        const diag =
            typeof scanRes.result?.['diagnostic'] === 'string'
                ? scanRes.result['diagnostic']
                : (scanRes.error ?? 'dsh-subagent 初审阶段未返回合法线索');
        markSubagent(false, diag);
        return {
            ok: false,
            step: 'largeFileTailRead',
            message: `本 Harness 子代理初审阶段未通过：${diag}`,
        };
    }

    await seedForensicDirt();
    const verifyRes = await postStageChannel(
        channel,
        {
            operation: 'runAuditStage',
            stage: 'verify',
            runner: 'dsh-subagent',
            task: {
                subjectId: targetLead.leadId,
                scenario: 'self_test_tail_token',
                navigation: { path: LARGE_SAMPLE_FILE, line: tailLine },
                expectationIndexes: [0, 1, 2],
            },
        },
        combinedSignal,
    );
    const verifyEvidence = Array.isArray(verifyRes.result?.['evidence'])
        ? (verifyRes.result?.['evidence'] as IssueEvidence[])
        : [];
    const verifyPassed = Boolean(
        verifyRes.ok &&
            verifyRes.result?.['ok'] === true &&
            verifyRes.result?.['executorUsed'] === 'dsh-subagent' &&
            verifyRes.result?.['verdict'] === 'confirmed' &&
            evidenceHasTailToken(verifyEvidence, tailLine, expectedTail),
    );
    if (!verifyPassed) {
        const diag =
            typeof verifyRes.result?.['diagnostic'] === 'string'
                ? verifyRes.result['diagnostic']
                : typeof verifyRes.result?.['reason'] === 'string'
                  ? verifyRes.result['reason']
                  : (verifyRes.error ?? '未通过基线大文件尾部令牌独立复核');
        markSubagent(false, diag);
        return {
            ok: false,
            step: 'largeFileTailRead',
            message: `本 Harness 子代理未能读取未预注入大文件尾部令牌：${diag}`,
        };
    }

    const pubRes = await postStageChannel(
        channel,
        {
            operation: 'publishAuditArtifacts',
            publication: {
                findings: [
                    {
                        subjectId: targetLead.leadId,
                        findingId: SELF_TEST_FINDING_ID,
                        title: 'core: 自检全链路验证项',
                        module: 'core',
                        auditType: 'bugfix',
                        priority: 'P3',
                        kind: 'confirm',
                        summary: '自检验证生产阶段通道与 schema_version: 1 发布链路',
                        rootCause: '自检样本基线大文件尾部令牌独立复核',
                        repairPlan: '自检确认链路闭环（不产生业务提交）',
                        tags: ['selftest'],
                    },
                ],
                coverage: ['自检临时仓库全覆盖'],
                requirements: [
                    'REQ-1 未预注入大文件尾部读取',
                    'REQ-2 .ai-review 写入读回',
                    'REQ-3 阶段交接强还原',
                ],
                history: [],
            },
        },
        combinedSignal,
    );
    if (!pubRes.ok || pubRes.result?.['ok'] !== true) {
        return {
            ok: false,
            step: 'schemaV1PublishReadback',
            message: `经生产阶段通道调用 publishAuditArtifacts 失败：${pubRes.error ?? '发布未返回 ok'}`,
        };
    }
    return { ok: true };
}

async function verifyPublishedSelfTestArtifacts(params: {
    session: AuditStageSession;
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
    markSubagent: (passed: boolean, detail: string) => void;
}): Promise<{ ok: true } | { ok: false; step: string; message: string }> {
    const {
        session,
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
        markSubagent(false, stopUnknown);
        return {
            ok: false,
            step: 'tempCleanup',
            message: `生产阶段会话存在未确认停止的子进程树：${stopUnknown}`,
        };
    }
    if (
        !session.isPublished ||
        session.getScanCount() === 0 ||
        !sealedManifest ||
        sealedIssueIds.length === 0
    ) {
        markSubagent(false, '未完成生产阶段通道的初审、独立复核或发布闭环');
        return {
            ok: false,
            step: 'largeFileTailRead',
            message: '生产阶段会话未完成 scan → verify → publish 封存闭环',
        };
    }

    const publishedCandidateId = sealedIssueIds[0];
    if (!publishedCandidateId) {
        return {
            ok: false,
            step: 'sealed_publish',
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
        markSubagent(false, '发布记录中缺少经 Host 基线核验的大文件尾部令牌证据');
        return {
            ok: false,
            step: 'largeFileTailRead',
            message: '本 Harness 子代理未能读取未预注入大文件尾部令牌并通过生产基线证据核验',
        };
    }
    checks.largeFileTailRead = true;
    markSubagent(true, '本 Harness 独立子代理经生产阶段通道验证通过');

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

    let outcome: AuditSelfTestOutcome;
    try {
        log(`[自检] 初始化临时工作区：${tempRoot}`);
        const { tailToken: expectedTail, tailLine, baseRevision } = await initTempGitRepo(tempRoot);
        const vcs = createVcs('git', tempRoot);
        const store = new ReviewStore(tempRoot);
        const deadlineAt = new Date(startedAt + SELF_TEST_TIMEOUT_MS).toISOString();

        const extProbe = await probeExternalExecutors({
            input,
            stageExecutors,
            effectiveDshCommand,
            hasCustomExecutor,
            tempRoot,
            baseRevision,
            deadlineAt,
            vcs,
            store,
            probeFile,
            tailLine,
            expectedTail,
            combinedSignal,
            executorReports,
            openChannel,
            log,
        });
        if (!extProbe.ok) {
            checks.tempDirCleaned = await cleanupTempDir();
            return buildAborted(extProbe.step, extProbe.message);
        }

        await rm(probeFile, { force: true }).catch(() => undefined);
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
            stageExecutors: [],
            ...(effectiveDshCommand ? { dshCommand: effectiveDshCommand } : {}),
            ...(input.executor ? { executor: input.executor } : {}),
            ...(input.hostSubagent ? { hostSubagent: input.hostSubagent } : {}),
            ...(input.hasHostSubagent ? { hasHostSubagent: input.hasHostSubagent } : {}),
            onLog: log,
            onSeal: async (manifest, issueIds) => {
                sealedManifest = manifest;
                sealedIssueIds = issueIds;
            },
        });
        channel = await openChannel(session);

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
            checks.tempDirCleaned = await cleanupTempDir();
            return buildAborted(
                'stageChannel',
                `生产阶段回环通道鉴权或路由自检失败（未鉴权状态 ${String(unauthRes.status)}，历史查询状态 ${String(authHistoryRes.status)}）`,
            );
        }

        const subagentReport = executorReports.find((r) => r.name === 'dsh-subagent');
        const subagentRuntimeAvailable =
            hostSubagentAvailable ||
            commandExists(splitCommandLine(effectiveDshCommand || 'dsh')[0] || 'dsh');
        const markSubagent = (passed: boolean, detail: string) => {
            if (!subagentReport) return;
            subagentReport.tested = true;
            subagentReport.passed = passed;
            subagentReport.status = passed
                ? 'available'
                : !subagentRuntimeAvailable
                  ? 'unavailable'
                  : 'degraded';
            subagentReport.detail = detail;
        };

        const effectiveSettings: AppSettings = {
            ...DEFAULT_SETTINGS,
            ...input.settings,
            repoRoot: tempRoot,
            owner: 'selftest',
            vcsType: 'git',
            stageExecutors: [],
            ...(effectiveDshCommand ? { dshCommand: effectiveDshCommand } : {}),
        };
        const dshBin = splitCommandLine(effectiveSettings.dshCommand.trim() || 'dsh')[0] || 'dsh';
        const useRealOrchestrator =
            !hasCustomExecutor &&
            ((effectiveSettings.runner === 'external' &&
                effectiveSettings.externalCommand.trim().length > 0) ||
                (effectiveSettings.runner !== 'manual' && commandExists(dshBin)));

        if (useRealOrchestrator) {
            log(
                '[自检] 通过生产总调度与生产阶段回环通道执行本 Harness 独立子代理（dsh-subagent）必验闭环',
            );
            const orchestratorPrompt = await session.buildOrchestratorPrompt('headless');
            const fullPrompt = [
                orchestratorPrompt,
                '',
                buildSelfTestOrchestratorTask(tailLine),
                '',
                channel.instructions,
            ].join('\n');
            await seedForensicDirt();
            const remainingMs = Math.max(10_000, SELF_TEST_TIMEOUT_MS - (Date.now() - startedAt));
            const runResult = await runAgent({
                kind: effectiveSettings.runner === 'external' ? 'external' : 'dsh',
                settings: effectiveSettings,
                cwd: tempRoot,
                prompt: fullPrompt,
                log: (line) => log(channel ? channel.redact(line) : line),
                timeoutMs: remainingMs,
                label: '节点审查流程自检总调度',
                signal: combinedSignal,
            });
            if (timeoutSignal.aborted) {
                checks.tempDirCleaned = await cleanupTempDir();
                return buildAborted('coordinator', '自检超过 5 分钟');
            }
            if (combinedSignal.aborted || runResult.aborted) {
                checks.tempDirCleaned = await cleanupTempDir();
                return buildAborted('coordinator', '自检已取消');
            }
            if (runResult.processTreeStopped === false) {
                markSubagent(false, '总调度退出后未能确认后代进程树已完全停止');
                checks.tempDirCleaned = await cleanupTempDir();
                return buildAborted('coordinator', '自检总调度退出后未能确认后代进程树已完全停止');
            }
            if (!runResult.ok && !session.isPublished) {
                const diag = runResult.errorMessage ?? '自检总调度执行失败';
                markSubagent(false, diag);
                checks.tempDirCleaned = await cleanupTempDir();
                return buildAborted('coordinator', `生产总调度执行自检失败：${diag}`);
            }
        } else {
            const directRes = await runDirectChannelLoop({
                channel,
                tailLine,
                expectedTail,
                combinedSignal,
                seedForensicDirt,
                markSubagent,
                log,
            });
            if (!directRes.ok) {
                checks.tempDirCleaned = await cleanupTempDir();
                return buildAborted(directRes.step, directRes.message);
            }
        }

        const verified = await verifyPublishedSelfTestArtifacts({
            session,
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

        outcome = {
            status: 'SUCCEEDED',
            message:
                '审查流程自检通过（本 Harness 独立子代理与生产阶段通道 schema_version: 1 全链路可用）',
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

    return outcome;
}
