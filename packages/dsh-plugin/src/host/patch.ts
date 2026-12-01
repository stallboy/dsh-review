/**
 * Host 补丁工具层：复用 @dsh-review/protocol 统一安全解析内核，补充路径校验、符号提取、锚点定位与跨基线降级对比。
 */

import {
    diffHeaderPaths,
    parseHunkHeader,
    parsePatchMetadata,
    unquoteGitPath,
} from '@dsh-review/protocol';
import type { InterRevisionDiff, PatchStats } from './types.js';

export function isRepoRelativePath(value: string): boolean {
    if (!value || value.includes('\\') || value.startsWith('/') || value.endsWith('/'))
        return false;
    if (/[\r\n\0]/.test(value)) return false;
    if (/^[A-Za-z]:/.test(value)) return false;
    const segments = value.split('/');
    for (const segment of segments) {
        if (segment.length === 0 || segment === '.' || segment === '..') return false;
    }
    return true;
}

export interface ParsedPatch {
    stats: PatchStats;
    /** 包含重命名/复制的源与目标以及删除路径，以便校验补丁触及的完整范围。 */
    paths: string[];
    /** 检测到的非普通文件模式（如 120000 符号链接、160000 子模块、svn:special），供安全校验拦截。 */
    unsafeModes: string[];
    text: string;
    binary: boolean;
}

export function parsePatch(text: string): ParsedPatch {
    const meta = parsePatchMetadata(text);
    return { ...meta, text };
}

/** AC-MEMORY-01：合并补丁 hunk header 中的函数/结构体符号，去重截断，供负向记忆与历史查询辅助使用。 */
export function extractPatchSymbols(patchTexts: readonly string[]): string[] {
    const seen = new Set<string>();
    const symbols: string[] = [];
    for (const patchText of patchTexts) {
        if (!patchText) continue;
        for (const line of patchText.replace(/\r\n/g, '\n').split('\n')) {
            const match = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@[ \t]+(.+)$/.exec(line);
            if (!match) continue;
            const symbol = (match[1] ?? '').trim().slice(0, 120);
            if (!symbol || seen.has(symbol)) continue;
            seen.add(symbol);
            symbols.push(symbol);
            if (symbols.length >= 16) return symbols;
        }
    }
    return symbols;
}

const FORBIDDEN_SEGMENTS = new Set(['.ai-review', '.tmp', 'node_modules', '.git', '.svn']);

/** 任意层级大小写不敏感拦截 .ai-review / .tmp / node_modules / .git / .svn（防嵌套逃逸）。 */
export function isAiReviewPath(filePath: string): boolean {
    const normalized = filePath.replaceAll('\\', '/');
    const segments = normalized.split('/').map((segment) => segment.toLowerCase());
    return segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment));
}

/** 只使用补丁实际覆盖的行，无法提取锚点时调用方仍可保存原评论坐标。 */
export function anchorFromPatch(
    patchText: string,
    file: string,
    line: number,
    side: 'LEFT' | 'RIGHT',
): { snippet: string; before?: string; after?: string } | undefined {
    const target = file.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
    const lines = patchText.split(/\r?\n/);
    let oldFile = '';
    let inTarget = false;
    let oldNo = 0;
    let newNo = 0;
    let oldRemaining = 0;
    let newRemaining = 0;
    let inHunk = false;
    let gitPaths = true;
    const rows: { oldNo: number | null; newNo: number | null; text: string }[] = [];
    const flush = (): { snippet: string; before?: string; after?: string } | undefined => {
        const index = rows.findIndex((row) =>
            side === 'LEFT' ? row.oldNo === line : row.newNo === line,
        );
        if (index < 0) return undefined;
        const row = rows[index];
        if (!row) return undefined;
        return {
            snippet: row.text,
            ...(index > 0 && rows[index - 1] ? { before: rows[index - 1]?.text ?? '' } : {}),
            ...(index + 1 < rows.length && rows[index + 1]
                ? { after: rows[index + 1]?.text ?? '' }
                : {}),
        };
    };
    for (const raw of lines) {
        if (raw.startsWith('diff --git ') || raw.startsWith('Index: ')) {
            if (inTarget) {
                const found = flush();
                if (found) return found;
            }
            gitPaths = raw.startsWith('diff --git ');
            rows.length = 0;
            oldFile = '';
            inTarget = false;
            inHunk = false;
            oldRemaining = 0;
            newRemaining = 0;
            continue;
        }
        const hunk = parseHunkHeader(raw);
        if (hunk) {
            if (inTarget) {
                const found = flush();
                if (found) return found;
            }
            rows.length = 0;
            oldNo = hunk.oldStart;
            newNo = hunk.newStart;
            oldRemaining = hunk.oldCount;
            newRemaining = hunk.newCount;
            inHunk = oldRemaining > 0 || newRemaining > 0;
            continue;
        }
        if (inHunk) {
            if (raw.startsWith('\\')) continue;
            let consumed = false;
            if (raw.startsWith(' ') || (raw === '' && oldRemaining > 0 && newRemaining > 0)) {
                if (inTarget)
                    rows.push({ oldNo, newNo, text: raw.startsWith(' ') ? raw.slice(1) : '' });
                oldNo += 1;
                newNo += 1;
                if (oldRemaining > 0) oldRemaining -= 1;
                if (newRemaining > 0) newRemaining -= 1;
                consumed = true;
            } else if (raw.startsWith('-')) {
                if (inTarget) rows.push({ oldNo, newNo: null, text: raw.slice(1) });
                oldNo += 1;
                if (oldRemaining > 0) oldRemaining -= 1;
                consumed = true;
            } else if (raw.startsWith('+')) {
                if (inTarget) rows.push({ oldNo: null, newNo, text: raw.slice(1) });
                newNo += 1;
                if (newRemaining > 0) newRemaining -= 1;
                consumed = true;
            } else {
                inHunk = false;
                oldRemaining = 0;
                newRemaining = 0;
            }
            if (consumed) {
                if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
                continue;
            }
        }
        if (raw.startsWith('--- ')) {
            if (inTarget) {
                const found = flush();
                if (found) return found;
            }
            rows.length = 0;
            const minus = unquoteGitPath(raw.slice(4), gitPaths);
            oldFile = minus === '/dev/null' ? '' : minus;
            inTarget = oldFile === target;
            continue;
        }
        if (raw.startsWith('+++ ')) {
            const plus = unquoteGitPath(raw.slice(4), gitPaths);
            if (plus === '/dev/null') {
                inTarget = side === 'LEFT' && oldFile === target;
            } else {
                inTarget = plus === target || (side === 'LEFT' && oldFile === target);
            }
            rows.length = 0;
            continue;
        }
    }
    return inTarget ? flush() : undefined;
}

/** 用于两份补丁基线不同的降级展示。返回的是原 hunk 对照，界面须提示它不代表可计算的差异。 */
export function buildHunkFallbackDiff(
    fromRevision: number,
    toRevision: number,
    fromBase: string,
    toBase: string,
    fromPatch: string,
    toPatch: string,
    notes: string[],
): InterRevisionDiff {
    const from = parsePatch(fromPatch);
    const to = parsePatch(toPatch);
    const allPaths = [
        ...new Set([...from.stats.entries, ...to.stats.entries].map((entry) => entry.path)),
    ].sort();
    const chunks: string[] = [
        `# 跨基线 Hunk 对比（rev ${String(fromRevision)} → rev ${String(toRevision)}）`,
        `# 旧基线: ${fromBase}`,
        `# 新基线: ${toBase}`,
        '# 说明: 旧补丁无法干净地三方应用到新基线，以下按文件列出两版补丁的 hunk，',
        '# 不代表逐行计算出的实际变更，请结合代码导览阅读。',
    ];
    if (notes.length > 0) chunks.push(...notes.map((note) => `# ${note}`));
    for (const filePath of allPaths) {
        chunks.push(
            '',
            `## 文件 ${filePath}`,
            '',
            `### 旧版本 rev ${String(fromRevision)} (${fromBase})`,
        );
        const fromPart = extractFileSection(fromPatch, filePath);
        chunks.push(fromPart.trim().length > 0 ? fromPart : '(该版本未修改此文件)');
        chunks.push('', `### 新版本 rev ${String(toRevision)} (${toBase})`);
        const toPart = extractFileSection(toPatch, filePath);
        chunks.push(toPart.trim().length > 0 ? toPart : '(该版本未修改此文件)');
    }
    return {
        resolutionMode: 'cross_base_hunk_fallback',
        unifiedDiff: chunks.join('\n'),
        fromRevision,
        toRevision,
        fromBase,
        toBase,
        notes,
    };
}

function extractFileSection(patchText: string, targetPath: string): string {
    const lines = patchText.replace(/\r\n/g, '\n').split('\n');
    const collected: string[] = [];
    let active = false;
    for (const line of lines) {
        const diffHeader = /^diff --git (.+)$/.exec(line);
        if (diffHeader) {
            const paths = diffHeaderPaths(diffHeader[1] ?? '');
            active = paths !== null && paths.newPath === targetPath;
            if (active) collected.push(line);
            continue;
        }
        const indexHeader = /^Index: (.+)$/.exec(line);
        if (indexHeader) {
            active = unquoteGitPath(indexHeader[1] ?? '', false) === targetPath;
            if (active) collected.push(line);
            continue;
        }
        if (active) collected.push(line);
    }
    return collected.join('\n');
}
