/**
 * 差异视图行内评论分区、行锚点构造与跨补丁失效评论检测工具。
 */

import { relocateInlineComments, type UnifiedDiffFile, type UnifiedDiffLine } from './diff.js';
import type { CommentAnchor, ReviewComment } from './domain.js';

export interface InlineCommentPartition<T> {
    byKey: Map<string, T[]>;
    relocatedIds: Set<string>;
    unmatched: T[];
}

/**
 * 将文件的行内评论按 (side, line) 精确匹配与跨补丁锚点重定位分区：
 * - 支持 context 行同时承载 LEFT 与 RIGHT 两侧评论；
 * - 未匹配且无法重定位的评论归入 unmatched，供 UI 展示回退提示而非静默丢失。
 */
export function partitionFileInlineComments<
    T extends Pick<ReviewComment, 'id' | 'file' | 'line' | 'side' | 'optionId' | 'anchor'>,
>(file: UnifiedDiffFile, comments: readonly T[], optionId?: string): InlineCommentPartition<T> {
    const byKey = new Map<string, T[]>();
    const relocatedIds = new Set<string>();
    const unmatched: T[] = [];

    const fileComments = comments.filter(
        (comment) =>
            comment.file === file.path &&
            comment.line > 0 &&
            (!optionId || !comment.optionId || comment.optionId === optionId),
    );
    if (fileComments.length === 0) return { byKey, relocatedIds, unmatched };

    const validKeys = new Set<string>();
    for (const line of file.lines) {
        if (line.kind === 'meta') continue;
        if (line.oldNo !== null) validKeys.add(`LEFT:${String(line.oldNo)}`);
        if (line.newNo !== null) validKeys.add(`RIGHT:${String(line.newNo)}`);
    }

    const relocated = relocateInlineComments(file, fileComments, optionId);
    const pushTo = (key: string, comment: T): void => {
        const list = byKey.get(key);
        if (list) list.push(comment);
        else byKey.set(key, [comment]);
    };

    for (const comment of fileComments) {
        const side = comment.side ?? 'RIGHT';
        const exactKey = `${side}:${String(comment.line)}`;
        if (validKeys.has(exactKey)) {
            pushTo(exactKey, comment);
            continue;
        }
        const target = relocated.get(comment.id);
        if (target) {
            const targetKey = `${target.side}:${String(target.line)}`;
            if (validKeys.has(targetKey)) {
                relocatedIds.add(comment.id);
                pushTo(targetKey, comment);
                continue;
            }
        }
        unmatched.push(comment);
    }

    return { byKey, relocatedIds, unmatched };
}

/** 读取单行（含 context 行的 LEFT/RIGHT 两侧）匹配到的行内评论并按 id 去重。 */
export function commentsForDiffLine<T extends Pick<ReviewComment, 'id'>>(
    partition: InlineCommentPartition<T>,
    oldNo: number | null | undefined,
    newNo: number | null | undefined,
): T[] {
    const left =
        oldNo !== null && oldNo !== undefined
            ? (partition.byKey.get(`LEFT:${String(oldNo)}`) ?? [])
            : [];
    const right =
        newNo !== null && newNo !== undefined
            ? (partition.byKey.get(`RIGHT:${String(newNo)}`) ?? [])
            : [];
    if (left.length === 0) return right;
    if (right.length === 0) return left;
    const seen = new Set<string>();
    const merged: T[] = [];
    for (const item of [...left, ...right]) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        merged.push(item);
    }
    return merged;
}

/**
 * 为差异中的选中行生成锚点（snippet 及同侧前/后邻行 before/after）。
 * 仅在当前 hunk 内的同侧（LEFT: context/del，RIGHT: context/add）取邻行，避免跨侧错绑删除行与新增行。
 */
export function buildLineCommentAnchor(
    lines: readonly Pick<UnifiedDiffLine, 'kind' | 'oldNo' | 'newNo' | 'text'>[],
    index: number,
    side: 'LEFT' | 'RIGHT',
): CommentAnchor | undefined {
    const target = lines[index];
    if (!target || target.kind === 'meta' || target.text.trim().length === 0) return undefined;
    const onSide = (line: Pick<UnifiedDiffLine, 'kind' | 'oldNo' | 'newNo'>): boolean =>
        line.kind !== 'meta' && (side === 'LEFT' ? line.oldNo !== null : line.newNo !== null);
    let before: string | undefined;
    for (let i = index - 1; i >= 0; i -= 1) {
        const candidate = lines[i];
        if (!candidate || candidate.kind === 'meta') break;
        if (onSide(candidate)) {
            before = candidate.text;
            break;
        }
    }
    let after: string | undefined;
    for (let i = index + 1; i < lines.length; i += 1) {
        const candidate = lines[i];
        if (!candidate || candidate.kind === 'meta') break;
        if (onSide(candidate)) {
            after = candidate.text;
            break;
        }
    }
    return {
        snippet: target.text,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
    };
}

/** 找出归属文件已从当前补丁中完全移除的行内评论，避免跨补丁修订后静默消失。 */
export function removedFileInlineComments<
    T extends Pick<ReviewComment, 'file' | 'line' | 'optionId'>,
>(files: readonly Pick<UnifiedDiffFile, 'path'>[], comments: readonly T[], optionId?: string): T[] {
    const present = new Set(files.map((file) => file.path));
    return comments.filter(
        (comment) =>
            Boolean(comment.file) &&
            comment.line > 0 &&
            (!optionId || !comment.optionId || comment.optionId === optionId) &&
            !present.has(comment.file),
    );
}
