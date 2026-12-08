/**
 * Mode B（提案修订 / Rebase / 外部收尾）账本合成与结构化元数据解析（AC-ISSUE-OPTIONS / I11 / I14 / I16 / I19）：
 * - Agent 仅负责产出下一个连续补丁文件 `NNN.patch` 与可选结构化元数据（JSON），严禁手改 `review.md` 或历史补丁；
 * - Host 统一计算原字节 `sha256`、校验评论作用域、保留全部未知扩展键（I14）、清洗多行摘要并序列化 `review.md`。
 */

import { assertAppendOnlyHistory } from './history-guard.js';
import { isRepoRelativePath } from './invariants.js';
import { sanitizeMarkdownSection } from './issue-publication-render.js';
import { nextUpdatedAt, sha256Hex } from './issue-review.js';
import { isAiReviewPath } from './patch.js';
import type {
    CommentStatus,
    HumanDecision,
    PatchEntry,
    ReviewFrontmatter,
} from './types.js';

export const MODE_B_META_FILENAME = 'mode-b-meta.json';

const VALID_COMMENT_STATUSES = new Set<CommentStatus>(['unresolved', 'partial', 'resolved']);
const ALLOWED_TOP_LEVEL_KEYS = new Set(['summary', 'commentUpdates', 'humanDecisions']);
const ALLOWED_COMMENT_UPDATE_KEYS = new Set(['id', 'status', 'note']);
const ALLOWED_HUMAN_DECISION_KEYS = new Set(['id', 'question', 'note']);

export interface ModeBCommentUpdate {
    id: string;
    status: CommentStatus;
    note?: string;
}

export interface ModeBHumanDecisionInput {
    id: string;
    question: string;
    note?: string;
}

export interface ModeBStructuredMetadata {
    summary?: string;
    commentUpdates?: ModeBCommentUpdate[];
    humanDecisions?: ModeBHumanDecisionInput[];
}

export type ModeBMetadataValidationResult =
    | { ok: true; value: ModeBStructuredMetadata }
    | { ok: false; errors: string[] };

export type ModeBAssistantParseResult =
    | { found: false }
    | { found: true; ok: true; value: ModeBStructuredMetadata }
    | { found: true; ok: false; errors: string[] };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 严格校验 Mode B 结构化元数据对象（拒绝未知字段、非法状态或重复 ID）。 */
export function validateModeBMetadataObject(raw: unknown): ModeBMetadataValidationResult {
    if (!isPlainRecord(raw)) {
        return { ok: false, errors: ['Mode B 结构化元数据必须是 JSON 对象'] };
    }
    const errors: string[] = [];
    for (const key of Object.keys(raw)) {
        if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
            errors.push(`Mode B 结构化元数据包含不支持的顶层字段：${key}`);
        }
    }

    const value: ModeBStructuredMetadata = {};

    if (raw['summary'] !== undefined) {
        if (typeof raw['summary'] !== 'string') {
            errors.push('Mode B 结构化元数据字段 summary 必须是字符串');
        } else if (raw['summary'].trim()) {
            value.summary = raw['summary'];
        }
    }

    if (raw['commentUpdates'] !== undefined) {
        if (!Array.isArray(raw['commentUpdates'])) {
            errors.push('Mode B 结构化元数据字段 commentUpdates 必须是数组');
        } else {
            const seen = new Set<string>();
            const parsedUpdates: ModeBCommentUpdate[] = [];
            for (let i = 0; i < raw['commentUpdates'].length; i += 1) {
                const entry = raw['commentUpdates'][i];
                const prefix = `commentUpdates[${String(i)}]`;
                if (!isPlainRecord(entry)) {
                    errors.push(`${prefix} 必须是对象`);
                    continue;
                }
                for (const key of Object.keys(entry)) {
                    if (!ALLOWED_COMMENT_UPDATE_KEYS.has(key)) {
                        errors.push(`${prefix} 包含不支持的字段：${key}`);
                    }
                }
                const id = typeof entry['id'] === 'string' ? entry['id'].trim() : '';
                if (!id) {
                    errors.push(`${prefix}.id 必须是非空字符串`);
                    continue;
                }
                if (seen.has(id)) {
                    errors.push(`commentUpdates 中存在重复评论 ID：${id}`);
                    continue;
                }
                seen.add(id);
                const status = entry['status'];
                if (
                    typeof status !== 'string' ||
                    !VALID_COMMENT_STATUSES.has(status as CommentStatus)
                ) {
                    errors.push(
                        `${prefix}.status 必须是 unresolved / partial / resolved 之一`,
                    );
                    continue;
                }
                if (entry['note'] !== undefined && typeof entry['note'] !== 'string') {
                    errors.push(`${prefix}.note 必须是字符串`);
                    continue;
                }
                const note =
                    typeof entry['note'] === 'string' && entry['note'].trim()
                        ? entry['note'].trim()
                        : undefined;
                parsedUpdates.push({
                    id,
                    status: status as CommentStatus,
                    ...(note ? { note } : {}),
                });
            }
            value.commentUpdates = parsedUpdates;
        }
    }

    if (raw['humanDecisions'] !== undefined) {
        if (!Array.isArray(raw['humanDecisions'])) {
            errors.push('Mode B 结构化元数据字段 humanDecisions 必须是数组');
        } else {
            const seen = new Set<string>();
            const parsedDecisions: ModeBHumanDecisionInput[] = [];
            for (let i = 0; i < raw['humanDecisions'].length; i += 1) {
                const entry = raw['humanDecisions'][i];
                const prefix = `humanDecisions[${String(i)}]`;
                if (!isPlainRecord(entry)) {
                    errors.push(`${prefix} 必须是对象`);
                    continue;
                }
                for (const key of Object.keys(entry)) {
                    if (!ALLOWED_HUMAN_DECISION_KEYS.has(key)) {
                        errors.push(`${prefix} 包含不支持的字段：${key}`);
                    }
                }
                const id = typeof entry['id'] === 'string' ? entry['id'].trim() : '';
                const rawQuestion =
                    typeof entry['question'] === 'string' ? entry['question'].trim() : '';
                const question = rawQuestion.replace(/[\r\n]+/g, ' ').trim();
                if (!id) {
                    errors.push(`${prefix}.id 必须是非空字符串`);
                    continue;
                }
                if (/[\r\n\0]/.test(id)) {
                    errors.push(`${prefix}.id 不得包含换行符或控制字符`);
                    continue;
                }
                if (seen.has(id)) {
                    errors.push(`humanDecisions 中存在重复 ID：${id}`);
                    continue;
                }
                seen.add(id);
                if (!question) {
                    errors.push(`${prefix}.question 必须是非空字符串`);
                    continue;
                }
                if (entry['note'] !== undefined && typeof entry['note'] !== 'string') {
                    errors.push(`${prefix}.note 必须是字符串`);
                    continue;
                }
                const note =
                    typeof entry['note'] === 'string' && entry['note'].trim()
                        ? entry['note'].replace(/[\r\n]+/g, ' ').trim()
                        : undefined;
                parsedDecisions.push({
                    id,
                    question,
                    ...(note ? { note } : {}),
                });
            }
            value.humanDecisions = parsedDecisions;
        }
    }

    if (errors.length > 0) return { ok: false, errors };
    return { ok: true, value };
}

/** 解析外部手工 Mode B 附带的 `mode-b-meta.json` 文件正文。 */
export function parseModeBMetaFile(rawText: string): ModeBMetadataValidationResult {
    const trimmed = rawText.trim();
    if (!trimmed) {
        return { ok: false, errors: [`${MODE_B_META_FILENAME} 不能为空`] };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch (error) {
        return {
            ok: false,
            errors: [
                `${MODE_B_META_FILENAME} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
            ],
        };
    }
    return validateModeBMetadataObject(parsed);
}

function hasRecognizedModeBKey(obj: Record<string, unknown>): boolean {
    return Object.keys(obj).some((key) => ALLOWED_TOP_LEVEL_KEYS.has(key));
}

/** 逐行提取 CommonMark 代码围栏块（支持 3+ 反引号或波浪线围栏及内嵌较短围栏）。 */
function extractFencedCodeBlocks(text: string): Array<{ lang: string; content: string }> {
    const blocks: Array<{ lang: string; content: string }> = [];
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    let active: { char: '`' | '~'; length: number; lang: string; body: string[] } | null = null;

    for (const line of lines) {
        const match = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
        if (match) {
            const seq = match[1] ?? '';
            const rest = match[2] ?? '';
            const ch: '`' | '~' = seq[0] === '~' ? '~' : '`';
            if (active === null) {
                if (ch === '~' || !rest.includes('`')) {
                    active = {
                        char: ch,
                        length: seq.length,
                        lang: rest.trim().split(/\s+/)[0]?.toLowerCase() ?? '',
                        body: [],
                    };
                    continue;
                }
            } else if (
                ch === active.char &&
                seq.length >= active.length &&
                rest.trim().length === 0
            ) {
                blocks.push({ lang: active.lang, content: active.body.join('\n').trim() });
                active = null;
                continue;
            }
        }
        if (active !== null) {
            active.body.push(line);
        }
    }
    return blocks;
}

/** 线性 JSON 字符串感知平衡花括号扫描器：按深度提取所有顶层平衡 `{...}` 对象片段。 */
function extractBalancedJsonObjects(text: string): string[] {
    const results: string[] = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            if (depth > 0) inString = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 0) start = i;
            depth += 1;
            continue;
        }
        if (ch === '}') {
            if (depth > 0) {
                depth -= 1;
                if (depth === 0 && start >= 0) {
                    results.push(text.slice(start, i + 1));
                    start = -1;
                }
            }
        }
    }
    return results;
}

/**
 * 从 Mode B 自动化执行器的助手回复中提取可选结构化 JSON（严格基于 `I19` 助手事件流）：
 * - 显式 `json` 代码围栏（支持 3+ 反引号与 `~~~json` 围栏，避免 summary 内嵌多行代码围栏被提前截断）严格解析并校验；
 * - 整段回复为单个纯 JSON 对象时严格解析并校验；若首尾虽为 `{...}` 但包含多段自然语言与多个对象，则自动回退线性平衡括号扫描；
 * - 无语言标签围栏或正文中嵌入的 `{...}` 仅在命中至少一个 Mode B 顶层键（summary/commentUpdates/humanDecisions）时视作元数据载荷，
 *   避免将普通自然语言或代码片段中的 `{"ok": true}` / `{}` 误判为非法元数据。
 */
export function parseModeBAssistantOutput(text: string): ModeBAssistantParseResult {
    const trimmed = text.trim();
    if (!trimmed) return { found: false };

    const fencedBlocks = extractFencedCodeBlocks(trimmed);
    const jsonTaggedBlocks = fencedBlocks.filter((block) => block.lang === 'json');
    if (jsonTaggedBlocks.length > 0) {
        const lastPayload = jsonTaggedBlocks[jsonTaggedBlocks.length - 1]?.content ?? '';
        let parsed: unknown;
        try {
            parsed = JSON.parse(lastPayload);
        } catch (error) {
            return {
                found: true,
                ok: false,
                errors: [
                    `Mode B 助手输出中的 JSON 代码块解析失败：${error instanceof Error ? error.message : String(error)}`,
                ],
            };
        }
        const validated = validateModeBMetadataObject(parsed);
        return validated.ok
            ? { found: true, ok: true, value: validated.value }
            : { found: true, ok: false, errors: validated.errors };
    }

    const balancedObjects = extractBalancedJsonObjects(trimmed);
    if (
        trimmed.startsWith('{') &&
        trimmed.endsWith('}') &&
        (balancedObjects.length === 1 || balancedObjects.length === 0)
    ) {
        try {
            const parsed = JSON.parse(trimmed) as unknown;
            const validated = validateModeBMetadataObject(parsed);
            return validated.ok
                ? { found: true, ok: true, value: validated.value }
                : { found: true, ok: false, errors: validated.errors };
        } catch (error) {
            return {
                found: true,
                ok: false,
                errors: [
                    `Mode B 助手输出的 JSON 对象解析失败：${error instanceof Error ? error.message : String(error)}`,
                ],
            };
        }
    }

    const genericBlocks = fencedBlocks.filter((block) => block.lang === '');
    for (let i = genericBlocks.length - 1; i >= 0; i -= 1) {
        const candidate = genericBlocks[i]?.content ?? '';
        if (!candidate.startsWith('{')) continue;
        try {
            const parsed = JSON.parse(candidate) as unknown;
            if (!isPlainRecord(parsed) || !hasRecognizedModeBKey(parsed)) continue;
            const validated = validateModeBMetadataObject(parsed);
            return validated.ok
                ? { found: true, ok: true, value: validated.value }
                : { found: true, ok: false, errors: validated.errors };
        } catch {
            /* 普通代码块，继续向下探测 */
        }
    }

    for (let i = balancedObjects.length - 1; i >= 0; i -= 1) {
        const slice = balancedObjects[i] ?? '';
        try {
            const parsed = JSON.parse(slice) as unknown;
            if (!isPlainRecord(parsed) || !hasRecognizedModeBKey(parsed)) continue;
            const validated = validateModeBMetadataObject(parsed);
            return validated.ok
                ? { found: true, ok: true, value: validated.value }
                : { found: true, ok: false, errors: validated.errors };
        } catch {
            /* 非 JSON 花括号片段 */
        }
    }

    return { found: false };
}

/** 围栏感知地替换已存在的顶级章节正文（支持别名列表，若章节不存在则原样返回）。 */
function replaceTopLevelSectionIfPresent(
    existingBody: string,
    sectionTitles: readonly string[],
    newContent: string,
): string {
    const normalizedBody = existingBody.replace(/\r\n?/g, '\n');
    const lines = normalizedBody.split('\n');
    let activeFence: { char: '`' | '~'; length: number } | null = null;
    let sectionStart = -1;
    let sectionEnd = lines.length;
    const targetPattern = new RegExp(`^#\\s+(?:${sectionTitles.join('|')})\\s*$`);

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        const fenceMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
        if (fenceMatch) {
            const seq = fenceMatch[1] ?? '';
            const rest = fenceMatch[2] ?? '';
            const ch: '`' | '~' = seq[0] === '~' ? '~' : '`';
            if (activeFence === null) {
                if (ch === '~' || !rest.includes('`')) {
                    activeFence = { char: ch, length: seq.length };
                    continue;
                }
            } else if (
                ch === activeFence.char &&
                seq.length >= activeFence.length &&
                rest.trim().length === 0
            ) {
                activeFence = null;
                continue;
            }
        }
        if (activeFence !== null) continue;
        if (sectionStart < 0) {
            if (targetPattern.test(line)) sectionStart = i;
        } else if (/^#\s+/.test(line)) {
            sectionEnd = i;
            break;
        }
    }

    if (sectionStart < 0) return existingBody;
    const before = lines.slice(0, sectionStart + 1).join('\n');
    const after = lines.slice(sectionEnd).join('\n').trimStart();
    const bodyBlock = newContent.trim();
    return after ? `${before}\n\n${bodyBlock}\n\n${after}` : `${before}\n\n${bodyBlock}\n`;
}

/** 围栏感知地将一条记录追加到 `# 审核记录` 章节末尾（不存在 `# 审核记录` 时自动补建）。 */
export function appendReviewHistorySection(existingBody: string, entryMarkdown: string): string {
    const normalizedBody = existingBody.replace(/\r\n/g, '\n').trimEnd();
    const normalizedEntry = entryMarkdown.replace(/\r\n/g, '\n').trim();
    if (!normalizedEntry) return normalizedBody ? `${normalizedBody}\n` : '';
    if (!normalizedBody) return `# 审核记录\n\n${normalizedEntry}\n`;

    const lines = normalizedBody.split('\n');
    let activeFence: { char: '`' | '~'; length: number } | null = null;
    let historyHeadingIndex = -1;
    let nextSectionIndex = -1;

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        const fenceMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
        if (fenceMatch) {
            const seq = fenceMatch[1] ?? '';
            const rest = fenceMatch[2] ?? '';
            const ch: '`' | '~' = seq[0] === '~' ? '~' : '`';
            if (activeFence === null) {
                if (ch === '~' || !rest.includes('`')) {
                    activeFence = { char: ch, length: seq.length };
                    continue;
                }
            } else if (
                ch === activeFence.char &&
                seq.length >= activeFence.length &&
                rest.trim().length === 0
            ) {
                activeFence = null;
                continue;
            }
        }
        if (activeFence !== null) continue;
        if (historyHeadingIndex < 0) {
            if (/^#\s+审核记录\s*$/.test(line)) {
                historyHeadingIndex = i;
            }
        } else if (/^#[ \t]+/.test(line)) {
            nextSectionIndex = i;
            break;
        }
    }

    if (historyHeadingIndex < 0) {
        return `${normalizedBody}\n\n# 审核记录\n\n${normalizedEntry}\n`;
    }
    if (nextSectionIndex < 0) {
        return `${normalizedBody}\n\n${normalizedEntry}\n`;
    }
    const before = lines.slice(0, nextSectionIndex).join('\n').trimEnd();
    const after = lines.slice(nextSectionIndex).join('\n').trimStart();
    return `${before}\n\n${normalizedEntry}\n\n${after}\n`;
}

export interface SynthesizeModeBInput {
    oldMeta: ReviewFrontmatter;
    oldBody: string;
    targetOptionId: string;
    targetBase: string;
    newPatchId: number;
    newPatchFile: string;
    newPatchBytes: Buffer;
    newPatchPaths: readonly string[];
    intent?: 'revise' | 'rebase' | 'finalize';
    metadata?: ModeBStructuredMetadata;
}

export type SynthesizeModeBResult =
    | {
          ok: true;
          nextMeta: ReviewFrontmatter;
          nextBody: string;
          newPatchEntry: PatchEntry;
      }
    | {
          ok: false;
          errors: string[];
      };

/**
 * 由 Host 确定性合成 Mode B 修订后的 `review.md` 元数据与正文：
 * - 完整保留 `oldMeta.extra`、其他方案、历史补丁、历史观察/决定/批准/修复尝试与既有 `pause`；
 * - 精确计算新补丁原字节 `sha256` 并仅更新所选方案的 `current_patch`；
 * - 严格限定 `commentUpdates` 仅允许操作总体评论与所选方案的既有评论；
 * - 对多行 Markdown `summary` 执行 `sanitizeMarkdownSection` 清洗后追加至 `# 审核记录`。
 */
export function synthesizeModeBReview(input: SynthesizeModeBInput): SynthesizeModeBResult {
    const {
        oldMeta,
        oldBody,
        targetOptionId,
        targetBase,
        newPatchId,
        newPatchFile,
        newPatchBytes,
        newPatchPaths,
        intent = 'revise',
        metadata,
    } = input;

    const errors: string[] = [];

    const targetOption = oldMeta.options.find((opt) => opt.id === targetOptionId);
    if (!targetOption) {
        errors.push(`目标方案 ${targetOptionId} 不存在于当前共享问题记录中`);
    }
    if (!targetBase.trim()) {
        errors.push('目标业务基线 targetBase 不能为空');
    }
    if (newPatchPaths.length === 0) {
        errors.push(`新补丁 ${newPatchFile} 未包含任何合法文件改动`);
    } else if (newPatchPaths.some((p) => !isRepoRelativePath(p) || isAiReviewPath(p))) {
        errors.push('新补丁包含非法路径或 .ai-review/');
    }

    const commentById = new Map(oldMeta.comments.map((c) => [c.id, c]));
    const updateByCommentId = new Map<string, ModeBCommentUpdate>();
    for (const upd of metadata?.commentUpdates ?? []) {
        const existing = commentById.get(upd.id);
        if (!existing) {
            errors.push(`commentUpdates 引用了不存在的评论 ${upd.id}`);
            continue;
        }
        const isGeneral =
            existing.file === '' && existing.line === 0 && existing.optionId === undefined;
        const belongsToTarget = existing.optionId === targetOptionId;
        if (!isGeneral && !belongsToTarget) {
            errors.push(
                `Mode B 修订目标方案 ${targetOptionId} 不得修改非目标方案评论 ${upd.id} 的状态`,
            );
            continue;
        }
        updateByCommentId.set(upd.id, upd);
    }

    if (errors.length > 0) return { ok: false, errors };

    const existingDecisionById = new Map(oldMeta.humanDecisions.map((d) => [d.id, d]));
    const nextHumanDecisions: HumanDecision[] =
        metadata?.humanDecisions !== undefined
            ? metadata.humanDecisions.map((item) => {
                  const prev = existingDecisionById.get(item.id);
                  return {
                      id: item.id,
                      question: item.question,
                      ...(item.note ? { note: item.note } : {}),
                      ...(prev?.extra ? { extra: prev.extra } : {}),
                  };
              })
            : oldMeta.humanDecisions;

    const newPatchEntry: PatchEntry = {
        id: newPatchId,
        patch: newPatchFile,
        optionId: targetOptionId,
        baseRevision: targetBase,
        author: 'ai',
        sha256: sha256Hex(newPatchBytes),
    };

    const nextRevision = oldMeta.recordRevision + 1;
    const at = nextUpdatedAt(oldMeta.updatedAt);
    const mergedTargets = [...new Set([...oldMeta.targetFiles, ...newPatchPaths])];

    const nextMeta: ReviewFrontmatter = {
        ...oldMeta,
        status: 'open',
        baseRevision: targetBase,
        updatedAt: at,
        targetFiles: mergedTargets,
        recordRevision: nextRevision,
        patches: [...oldMeta.patches, newPatchEntry],
        options: oldMeta.options.map((opt) =>
            opt.id === targetOptionId ? { ...opt, currentPatch: newPatchId } : opt,
        ),
        comments: oldMeta.comments.map((comment) => {
            const upd = updateByCommentId.get(comment.id);
            return upd ? { ...comment, status: upd.status } : comment;
        }),
        humanDecisions: nextHumanDecisions,
    };

    const guardErrors = assertAppendOnlyHistory(oldMeta, nextMeta, {
        mode: 'mode_b',
        targetOptionId,
        targetBase,
    });
    if (guardErrors.length > 0) {
        return { ok: false, errors: guardErrors };
    }

    const actionLabel =
        intent === 'rebase'
            ? 'Mode B 基线更新（Rebase）'
            : intent === 'revise'
              ? 'Mode B 意见修订'
              : 'Mode B 提案修订';
    const historyLines = [
        `## 记录版本 ${String(nextRevision)}`,
        `- ${actionLabel}：方案 \`${targetOptionId}\` 基于基线 \`${targetBase}\` 追加补丁 \`${newPatchFile}\`。`,
    ];

    const safeSummary = metadata?.summary ? sanitizeMarkdownSection(metadata.summary) : '';
    if (safeSummary) {
        historyLines.push('', safeSummary);
    }

    const appliedUpdates = [...updateByCommentId.values()];
    if (appliedUpdates.length > 0) {
        historyLines.push('');
        for (const upd of appliedUpdates) {
            const safeNote = upd.note ? upd.note.replace(/[\r\n]+/g, ' ').trim() : '';
            historyLines.push(
                `- 评论 \`${upd.id}\` → \`${upd.status}\`${safeNote ? `：${safeNote}` : ''}`,
            );
        }
    }

    let updatedBody = oldBody;
    if (metadata?.humanDecisions !== undefined) {
        const decisionLines =
            nextHumanDecisions.length === 0
                ? ['- 无']
                : nextHumanDecisions.map(
                      (d) => `- **${d.id}**：${d.question}${d.note ? `（${d.note}）` : ''}`,
                  );
        updatedBody = replaceTopLevelSectionIfPresent(
            updatedBody,
            ['需人工判断项', '人工判断'],
            decisionLines.join('\n'),
        );
    }

    const nextBody = appendReviewHistorySection(updatedBody, historyLines.join('\n'));
    return { ok: true, nextMeta, nextBody, newPatchEntry };
}
