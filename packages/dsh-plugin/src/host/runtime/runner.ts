/**
 * Agent 执行通道与 Mode B / Mode C 提示词构建器（AC-ISSUE-OPTIONS / AC-REPAIR-ASSIST / I18 / I19）：
 * 严格隔离 Mode B（人审前提案修订，软引导 + Host 强还原，仅产新补丁与结构化 JSON，账本由 Host 合成）
 * 与 Mode C（人审后工作区冲突解决，禁改 .ai-review 且禁 VCS 历史/分支操作）。
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DshEventStreamParser } from './stream.js';
import type {
    AppSettings,
    PatchEntry,
    RepairOption,
    ReviewCandidate,
    ReviewComment,
    VcsType,
} from '../domain/types.js';
import { runProcess, tailLines } from './shell.js';

export interface RunAgentInput {
    kind: 'dsh' | 'external';
    settings: AppSettings;
    cwd: string;
    prompt: string;
    log: (line: string) => void;
    debugLog?: (line: string) => void;
    timeoutMs?: number;
    label?: string;
    signal?: AbortSignal;
    resolveCredential?: (reference: string) => Promise<string | undefined>;
}

export interface RunAgentResult {
    ok: boolean;
    exitCode: number | null;
    timedOut: boolean;
    aborted: boolean;
    processTreeStopped?: boolean;
    outputTail: string;
    /** 从 DSH headless JSON 事件流或 stdout 中提取的最终助手文本，不受事件流大小截断。 */
    assistantText: string;
    errorMessage?: string;
}

export interface ModeCVerdict {
    verdict: 'equivalent' | 'material_change';
    summary: string;
}

function packageRoot(): string {
    return path.resolve(import.meta.dirname, '../../..');
}

export function wrapAgentPrompt(systemPrompt: string, userPrompt: string): string {
    return [systemPrompt.trim(), '', '---', '', userPrompt.trim(), ''].join('\n');
}

export async function loadProposalSystemPrompt(): Promise<string> {
    const fallback = [
        '你是问题修复提案 Agent（Mode B：人审前意见修订 / Rebase），运行于项目真实工作目录的完整 Harness Loop。',
        '仅在指定问题目录下写出下一个连续完整统一 diff 补丁文件（NNN.patch），严禁手工修改 review.md 或任何既有历史补丁（YAML 账本、record_revision、target_files 与 sha256 全部由 Host 统一计算并写入）。',
        '遵循「软引导 + Host 强还原」策略：临时分析放 .ai-review/.tmp/ 并在结束前清空，还原所有非 .ai-review/ 改动；不向问题目录写入 evidence/ 等额外未提交文件。',
        '严禁应用待审补丁验证修复效果、严禁运行修复后门禁或宣称门禁通过、严禁执行 git/svn commit、push 或切换分支。',
    ].join('\n');
    try {
        return (
            await readFile(path.join(packageRoot(), 'assets', 'ai-proposal-system.md'), 'utf8')
        ).trim();
    } catch {
        return fallback;
    }
}

export async function loadModeCSystemPrompt(): Promise<string> {
    const fallback = [
        '你是人审后获批冲突解决 Agent（Mode C）。',
        '你仅在 Host 基于 Base 合并产生真实冲突时被唤醒；可在项目工作目录中编辑业务文件解决冲突标记，严禁修改 .ai-review/ 下任何文件，严禁自行执行任何 VCS commit / merge / push / 切分支 / rebase / reset / svn update / svn switch 操作。',
        '完成后保留已解决的业务改动，并输出结构化 JSON：{ "verdict": "equivalent" | "material_change", "summary": "..." }。',
    ].join('\n');
    try {
        return (
            await readFile(path.join(packageRoot(), 'assets', 'ai-mode-c-system.md'), 'utf8')
        ).trim();
    } catch {
        return fallback;
    }
}

/** 过滤出适用于指定方案的未解决评论：所有总体评论 + 归属该方案的行内评论。 */
export function unresolvedCommentsForOption(
    comments: readonly ReviewComment[],
    optionId?: string,
): ReviewComment[] {
    return comments.filter((comment) => {
        if (comment.status === 'resolved') return false;
        const isGeneral = comment.file === '' && comment.line === 0;
        if (isGeneral) return true;
        return optionId !== undefined && comment.optionId === optionId;
    });
}

export interface BuildModeBPromptInput {
    candidate: ReviewCandidate;
    option: RepairOption;
    patchEntry: PatchEntry;
    patchText: string;
    targetBase: string;
    vcsType: VcsType;
    intent: 'revise' | 'rebase';
    mode: 'headless' | 'manual';
}

export function buildModeBPrompt(input: BuildModeBPromptInput): string {
    const { candidate, option, patchEntry, patchText, targetBase, vcsType, intent, mode } = input;
    const meta = candidate.meta;
    const nextPatchId = meta.patches.length + 1;
    const nextPatchFile = `${String(nextPatchId).padStart(3, '0')}.patch`;
    const unresolved = unresolvedCommentsForOption(meta.comments, option.id);

    const commentLines =
        unresolved.length === 0
            ? ['- （无未解决评论）']
            : unresolved.map((c) => {
                  const loc = c.file
                      ? `${c.file}:${String(c.line)} (${c.side ?? 'RIGHT'}, patch #${String(c.patchId ?? '')})`
                      : '总体意见';
                  const anchorNote = c.anchor?.snippet
                      ? `\n  原锚点行：\`${c.anchor.snippet}\``
                      : '';
                  return `- [${c.id}]（${c.author}，记录版本 ${String(c.revision)}，${loc}，当前状态 ${c.status}）：${c.content}${anchorNote}`;
              });

    const taskGoal =
        intent === 'rebase'
            ? `当前任务为 **Mode B · 基于最新业务基线 Rebase 提案**。请在目标基线 \`${targetBase}\` 上重新生成方案 \`${option.id}\` 的完整补丁 \`${nextPatchFile}\`，保留原有方案目标并保持历史补丁与 \`review.md\` 完整不动。`
            : `当前任务为 **Mode B · 审核意见提案修订**。请逐条回应下列未解决评论，在目标基线 \`${targetBase}\` 上为方案 \`${option.id}\` 生成新的完整补丁 \`${nextPatchFile}\`，保持历史补丁与 \`review.md\` 完整不动。`;

    const relNextPatch = `.ai-review/${candidate.id}/${nextPatchFile}`;
    const relMetaJson = `.ai-review/${candidate.id}/mode-b-meta.json`;
    const deliveryLines =
        mode === 'manual'
            ? [
                  `- 仅将完整统一 diff 写入 \`${relNextPatch}\`（严禁手工改写 \`review.md\` 或既有补丁，亦不要写入 \`evidence/\` 等额外文件）。`,
                  `- 如需附带修订说明、更新上述未解决评论状态或更新 \`humanDecisions\`，请将结构化 JSON 写入可选文件 \`${relMetaJson}\`。`,
                  '- 完成后请确保非 `.ai-review/` 业务工作区干净，再触发 `/candidate/finalize` 由 Host 自动计算 `sha256`、合成 `review.md` 并提交。',
              ]
            : [
                  `- 仅将完整统一 diff 写入 \`${relNextPatch}\`（严禁手工改写 \`review.md\` 或既有补丁，亦不要写入 \`mode-b-meta.json\` 或 \`evidence/\` 等额外文件）。`,
                  '- 在最终回复末尾输出一个合法的 `json` 代码块（`summary`、`commentUpdates`、`humanDecisions` 均按需填写），由 Host 自动计算 `sha256`、合成 `review.md` 并原子提交。',
              ];

    return [
        `# 任务上下文：Mode B（${intent === 'rebase' ? '基线 Rebase' : '意见修订'} · ${mode === 'manual' ? '外部手工收尾' : 'Headless'}）`,
        '',
        taskGoal,
        '',
        '## 绑定目标',
        `- 问题目录 ID：\`${candidate.id}\`（路径：\`${candidate.dirPath}\`）`,
        `- 稳定 finding_id：\`${meta.findingId}\``,
        `- 当前共享 record_revision：\`${String(meta.recordRevision)}\`（由 Host 推进至 \`${String(meta.recordRevision + 1)}\`）`,
        `- 目标方案 option_id：\`${option.id}\`（原补丁 #${String(patchEntry.id)} \`${patchEntry.patch}\`，原基线 \`${patchEntry.baseRevision}\`）`,
        `- 待写出的新补丁文件：\`#${String(nextPatchId)}\` → \`${nextPatchFile}\``,
        `- 目标业务基线 base_revision：\`${targetBase}\`（VCS：\`${vcsType}\`）`,
        '',
        '## 待处理的未解决评论（仅总体评论与本方案行内评论）',
        ...commentLines,
        '',
        '## 本次交付方式',
        ...deliveryLines,
        '',
        `## 当前方案既有补丁（${patchEntry.patch}，仅供参考）`,
        '```diff',
        patchText.slice(0, 60_000),
        '```',
    ].join('\n');
}

export interface BuildModeCPromptInput {
    candidate: ReviewCandidate;
    option: RepairOption;
    patchEntry: PatchEntry;
    patchText: string;
    approvedPatchPaths: readonly string[];
    targetBase: string;
    conflictMessage: string;
    vcsType: VcsType;
    repoRoot: string;
}

export function buildModeCPrompt(input: BuildModeCPromptInput): string {
    const {
        candidate,
        option,
        patchEntry,
        patchText,
        approvedPatchPaths,
        targetBase,
        conflictMessage,
        vcsType,
        repoRoot,
    } = input;
    return [
        '# 任务模式：Mode C（人审后获批冲突解决）',
        '',
        '人类已正式批准下列问题与方案，Host 基于 Base 执行三方合并后工作区产生了真实合并冲突（保留标准冲突标记）。请你在当前仓库工作目录中直接解决冲突。',
        '',
        '## 已批准上下文',
        `- 仓库根目录：\`${repoRoot}\`（VCS：\`${vcsType}\`）`,
        `- 问题目录 ID：\`${candidate.id}\`（finding_id：\`${candidate.meta.findingId}\`）`,
        `- 获批方案：\`${option.id}\` — ${option.title}`,
        `- 获批源补丁：\`#${String(patchEntry.id)} ${patchEntry.patch}\`（sha256: \`${patchEntry.sha256}\`，原基线 \`${patchEntry.baseRevision}\`）`,
        `- 当前目标基线：\`${targetBase}\``,
        `- 获批源补丁允许触及的业务文件集合：${approvedPatchPaths.map((p) => `\`${p}\``).join('、')}`,
        `- 稍后由 Host 执行的门禁命令：${option.gateChecks.map((c) => `\`${c}\``).join('；')}`,
        '',
        '## 程序合并冲突诊断',
        '```text',
        conflictMessage.slice(0, 8000),
        '```',
        '',
        '## 获批源补丁全文',
        '```diff',
        patchText.slice(0, 80_000),
        '```',
        '',
        '请按系统边界要求清除冲突标记并保留工作区业务改动，最终仅输出结构化 JSON：`{"verdict": "equivalent" | "material_change", "summary": "..."}`。',
    ].join('\n');
}

/** 解析 Mode C Agent 输出的结构化 JSON 裁决。 */
export function parseModeCOutput(text: string): ModeCVerdict | null {
    const tryParse = (candidate: string): ModeCVerdict | null => {
        try {
            const parsed = JSON.parse(candidate) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
            const obj = parsed as Record<string, unknown>;
            if (obj['verdict'] !== 'equivalent' && obj['verdict'] !== 'material_change')
                return null;
            if (typeof obj['summary'] !== 'string' || !obj['summary'].trim()) return null;
            return {
                verdict: obj['verdict'],
                summary: obj['summary'].trim(),
            };
        } catch {
            return null;
        }
    };

    const trimmed = text.trim();
    if (!trimmed) return null;

    // 1. 优先解析最后一个 ```json ... ``` 或 ``` ... ``` 代码块
    const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)```/gi)];
    for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
        const parsed = tryParse((fencedMatches[i]?.[1] ?? '').trim());
        if (parsed) return parsed;
    }

    // 2. 尝试整体解析
    const direct = tryParse(trimmed);
    if (direct) return direct;

    // 3. 从末尾提取最后一个顶层 JSON 对象
    const lastBrace = trimmed.lastIndexOf('}');
    if (lastBrace >= 0) {
        for (
            let pos = trimmed.lastIndexOf('{', lastBrace);
            pos >= 0;
            pos = trimmed.lastIndexOf('{', pos - 1)
        ) {
            const parsed = tryParse(trimmed.slice(pos, lastBrace + 1));
            if (parsed) return parsed;
        }
    }
    return null;
}

export function splitCommandLine(raw: string): string[] {
    const args: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i] ?? '';
        if (quote) {
            if (ch === quote) quote = null;
            else current += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (/\s/.test(ch)) {
            if (current.length > 0) {
                args.push(current);
                current = '';
            }
            continue;
        }
        current += ch;
    }
    if (current.length > 0) args.push(current);
    return args;
}

export async function runAgent(input: RunAgentInput): Promise<RunAgentResult> {
    const timeoutMs = input.timeoutMs ?? 30 * 60_000;
    const label = input.label ?? 'AI Runner';

    let executable: string;
    let args: string[];

    if (input.kind === 'dsh') {
        const tokens = input.settings.dshCommand.trim()
            ? splitCommandLine(input.settings.dshCommand.trim())
            : ['dsh'];
        executable = tokens[0] ?? 'dsh';
        args = [...tokens.slice(1), '--profile', 'headless', '--json', '-'];
    } else {
        const raw = input.settings.externalCommand.trim();
        if (!raw) {
            return {
                ok: false,
                exitCode: null,
                timedOut: false,
                aborted: false,
                outputTail: '',
                assistantText: '',
                errorMessage: '未配置外部执行器命令（externalCommand）',
            };
        }
        const tokens = splitCommandLine(raw);
        executable = tokens[0] ?? '';
        args = tokens.slice(1);
    }

    const env: Record<string, string> = {};
    if (input.resolveCredential) {
        const token = await input
            .resolveCredential('dsh-code-review-runner')
            .catch(() => undefined);
        if (token) env['DSH_REVIEW_RUNNER_TOKEN'] = token;
    }

    input.log(`[${label}] 启动执行器（${input.kind === 'dsh' ? 'DSH Headless' : '外部执行器'}）`);
    input.debugLog?.(`[${label}] 启动命令：${executable} ${args.join(' ')}`);

    const streamParser = new DshEventStreamParser();
    const tailBuffer: string[] = [];
    const pushTail = (line: string): void => {
        tailBuffer.push(line);
        if (tailBuffer.length > 240) tailBuffer.splice(0, tailBuffer.length - 240);
    };

    const result = await runProcess(executable, args, {
        cwd: input.cwd,
        env,
        input: input.prompt,
        timeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
        killTreeOnExit: true,
        captureStdout: false,
        maxBytes: 256 * 1024,
        onLine: (line, stream) => {
            pushTail(line);
            const trimmed = line.trim();
            if (stream === 'stderr') {
                if (trimmed) input.debugLog?.(`[${label}:stderr] ${trimmed.slice(0, 1000)}`);
                return;
            }
            streamParser.feedLine(line);
            if (trimmed) input.debugLog?.(`[${label}] ${trimmed.slice(0, 1000)}`);
        },
    });

    const combinedTail = tailLines(tailBuffer.join('\n'), 120);
    // AC-REPAIR-ASSIST / I19：仅使用流解析器从 stdout 提取的助手文本，禁止回退含 tool_result 或 stderr 的 combinedTail。
    const assistantText = streamParser.getAssistantText();
    const treeStopped = result.processTreeStopped !== false;
    const ok =
        !result.timedOut && !result.aborted && !result.error && result.code === 0 && treeStopped;
    const errorMessage = !ok
        ? !treeStopped
            ? '执行器退出后无法确认后代进程树已完全停止'
            : (result.error ??
              (result.aborted
                  ? '执行已取消'
                  : result.timedOut
                    ? `执行超时（${String(timeoutMs)}ms）`
                    : `执行器退出码 ${String(result.code ?? 'null')}`))
        : undefined;
    if (errorMessage) {
        input.log(`[${label}] 执行结束（异常）：${errorMessage}`);
    }

    return {
        ok,
        exitCode: result.code,
        timedOut: result.timedOut,
        aborted: Boolean(result.aborted),
        processTreeStopped: treeStopped,
        outputTail: combinedTail,
        assistantText,
        ...(errorMessage ? { errorMessage } : {}),
    };
}
