/**
 * 问题发布渲染与标识命名辅助（从 `issue-publication.ts` 拆离）：
 * 提供模块归属推导、标题前缀规范化、目录 slug 分配、Markdown 正文渲染与默认提交信息构造。
 */

import { SLUG_PATTERN } from './invariants.js';
import { formatPatchFilename } from './issue-review.js';
import type { HumanDecision, IssueEvidence, IssueKind, PatchEntry, RepairOption } from './types.js';

export interface IssueRenderFinding {
    dependsOn: string | null;
    reason: string;
    problemSummary: string;
    rootCause: string;
    repairPlan: string;
    evidence: readonly IssueEvidence[];
}

/** 按显式 module → title 前缀 → 首个证据文件路径推导出真实小写模块标志，绝不硬编码 'audit'。 */
export function resolveIssueModule(input: {
    module?: string;
    title: string;
    targetFiles: readonly string[];
}): string {
    const clean = (raw: string): string =>
        raw
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, '-')
            .replace(/^[._-]+|[._-]+$/g, '')
            .slice(0, 32);

    if (input.module) {
        const candidate = clean(input.module);
        if (candidate && SLUG_PATTERN.test(candidate)) return candidate;
    }
    const colonMatch = /^([a-z0-9][a-z0-9._-]{0,31}):\s+/.exec(input.title.trim());
    if (colonMatch?.[1]) return colonMatch[1];

    for (const file of input.targetFiles) {
        const segments = file.replaceAll('\\', '/').split('/').filter(Boolean);
        const meaningful =
            segments.find(
                (seg) =>
                    !['src', 'packages', 'apps', 'internal', 'pkg', 'lib'].includes(
                        seg.toLowerCase(),
                    ),
            ) ??
            segments[0] ??
            '';
        const withoutExt = meaningful.replace(/\.[^.]+$/, '');
        const derived = clean(withoutExt);
        if (derived && SLUG_PATTERN.test(derived)) return derived;
    }
    return 'core';
}

export function ensureModuleTitlePrefix(moduleName: string, rawTitle: string): string {
    const trimmed = rawTitle.trim().replace(/\r?\n/g, ' ');
    const prefix = `${moduleName}: `;
    if (trimmed.startsWith(prefix)) return trimmed;
    const stripped = trimmed.replace(/^[a-zA-Z0-9._-]+:\s*/, '').trim();
    return `${prefix}${stripped || '代码审查问题'}`;
}

export function slugFromFindingId(findingId: string): string {
    const normalized = findingId
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[._-]+|[._-]+$/g, '');
    if (!normalized || !SLUG_PATTERN.test(normalized)) {
        throw new Error(`无法从 finding_id 生成合法小写目录 slug：${findingId}`);
    }
    return normalized;
}

export function allocateIssueDirId(
    findingId: string,
    month: string,
    usedDirIds: Set<string>,
): string {
    const baseSlug = slugFromFindingId(findingId);
    let candidate = `${month}/${baseSlug}`;
    if (!usedDirIds.has(candidate)) {
        usedDirIds.add(candidate);
        return candidate;
    }
    for (let suffix = 2; suffix < 1000; suffix += 1) {
        candidate = `${month}/${baseSlug}-${String(suffix)}`;
        if (!usedDirIds.has(candidate)) {
            usedDirIds.add(candidate);
            return candidate;
        }
    }
    throw new Error(`无法为 ${findingId} 分配不冲突的目录 ID`);
}

export function renderIssueBody(input: {
    finding: IssueRenderFinding;
    options: readonly RepairOption[];
    patches: readonly PatchEntry[];
    humanDecisions: readonly HumanDecision[];
    recordRevision: number;
    auditId: string;
    baseRevision: string;
    existingBody?: string;
}): string {
    const {
        finding,
        options,
        patches,
        humanDecisions,
        recordRevision,
        auditId,
        baseRevision,
        existingBody,
    } = input;
    const patchById = new Map(patches.map((p) => [p.id, p]));
    const optionLines =
        options.length === 0
            ? [
                  `- **分类**：${finding.dependsOn ? `confirm 纯文字方案（前置依赖 \`${finding.dependsOn}\`，无自动补丁）` : 'confirm 纯文字方案（无自动补丁）'}`,
                  finding.repairPlan.trim() || '- 详见问题分析与验收建议。',
              ]
            : [
                  ...options.map((opt, idx) => {
                      const p = patchById.get(opt.currentPatch);
                      return `- **${idx === 0 ? '推荐方案' : '备选方案'} \`${opt.id}\`（补丁 \`${p?.patch ?? formatPatchFilename(opt.currentPatch)}\`，置信度 ${String(Math.round(opt.confidence * 100))}%）**：${opt.title} — ${opt.tradeoff}`;
                  }),
                  ...(finding.repairPlan.trim() ? ['', finding.repairPlan.trim()] : []),
              ];

    const uniqueDecisions = new Map<string, HumanDecision>();
    for (const d of humanDecisions) uniqueDecisions.set(d.id, d);
    const decisionLines =
        uniqueDecisions.size === 0
            ? ['- 无']
            : [...uniqueDecisions.values()].map(
                  (d) => `- **${d.id}**：${d.question}${d.note ? `（${d.note}）` : ''}`,
              );

    const evidenceLines = finding.evidence.map(
        (ev) => `- \`${ev.path}:${String(ev.line)}\` — \`${ev.excerpt}\`（${ev.reason}）`,
    );
    const precheckNote =
        options.length > 0
            ? `- 补丁只读预检：${options.map((o) => `\`${patchById.get(o.currentPatch)?.patch ?? ''}\``).join('、')} 在基线 \`${baseRevision}\` 通过只读应用预检；实际修复门禁留待人工批准后由 Host 执行。`
            : '- 本问题当前为纯文字方案，无待应用补丁。';

    const newHistoryBlock = [
        `## 记录版本 ${String(recordRevision)}`,
        `- 审查 \`${auditId}\`（基线 \`${baseRevision}\`）：${finding.reason}`,
        ...(options.length > 0
            ? [
                  `- 方案与补丁：${options.map((o) => `\`${o.id}\` → \`${formatPatchFilename(o.currentPatch)}\``).join('；')}`,
              ]
            : []),
    ].join('\n');

    let historySection = newHistoryBlock;
    if (existingBody) {
        const existingHistoryIdx = existingBody.search(/^#\s+审核记录\s*$/m);
        if (existingHistoryIdx >= 0) {
            const priorHistory = existingBody
                .slice(existingHistoryIdx)
                .replace(/^#\s+审核记录\s*\r?\n/, '')
                .trim();
            historySection = priorHistory
                ? `${priorHistory}\n\n${newHistoryBlock}`
                : newHistoryBlock;
        }
    }

    return [
        '# 问题与影响',
        finding.problemSummary.trim() || finding.reason,
        '',
        '# 根因',
        finding.rootCause.trim() || finding.reason,
        '',
        '# 当前修复方案',
        ...optionLines,
        '',
        '# 需人工判断项',
        ...decisionLines,
        '',
        '# 验证证据',
        ...evidenceLines,
        precheckNote,
        '',
        '# 审核记录',
        '',
        historySection,
    ].join('\n');
}

export function buildCommitMessage(
    title: string,
    reason: string,
    issueKind: IssueKind,
): string | null {
    if (issueKind !== 'repair') return null;
    return `${title}\n\n${reason.trim()}`;
}
