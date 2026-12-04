import { useMemo } from 'react';
import {
    buildLineCommentAnchor,
    commentStatusLabel,
    commentsForDiffLine,
    partitionFileInlineComments,
    removedFileInlineComments,
    type ReviewComment,
} from '@dsh-review/protocol';
import { parseDiff } from './diff-parser.js';
import commonStyles from './styles/Common.module.css';
import s from './styles/Diff.module.css';

export interface Anchor {
    file: string;
    line: number;
    side: 'LEFT' | 'RIGHT';
    anchor?: { snippet: string; before?: string; after?: string };
}

export function Diff({
    text,
    onSelect,
    collapsedFiles,
    onCollapsedFilesChange,
    allowLeft = true,
    comments = [],
    optionId,
}: {
    text: string;
    onSelect(anchor: Anchor): void;
    collapsedFiles: readonly string[];
    onCollapsedFilesChange(files: string[]): void;
    allowLeft?: boolean;
    comments?: readonly ReviewComment[];
    optionId?: string;
}) {
    const files = useMemo(() => parseDiff(text), [text]);
    const ids = useMemo(() => files.map((file, index) => `${index}/${file.name}`), [files]);
    const removedFileComments = useMemo(
        () =>
            removedFileInlineComments(
                files.map((file) => file.raw),
                comments,
                optionId,
            ),
        [files, comments, optionId],
    );
    const partitions = useMemo(
        () => files.map((file) => partitionFileInlineComments(file.raw, comments, optionId)),
        [files, comments, optionId],
    );

    if (!files.length) {
        return <pre className={commonStyles.logs}>{text || '当前没有可显示的文本差异。'}</pre>;
    }

    const jumpToFile = (index: number, id: string) => {
        if (collapsedFiles.includes(id)) {
            onCollapsedFilesChange(collapsedFiles.filter((value) => value !== id));
        }
        if (typeof document !== 'undefined') {
            const target = document.getElementById(`diff-file-${index}`);
            if (target && 'open' in target) (target as HTMLDetailsElement).open = true;
            target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    };

    return (
        <div className={s.diff}>
            <div className={s.diffTools}>
                <small>{files.length} 个文件</small>
                <button
                    type="button"
                    onClick={() => onCollapsedFilesChange([])}
                    disabled={ids.every((id) => !collapsedFiles.includes(id))}
                >
                    全部展开
                </button>
                <button
                    type="button"
                    onClick={() => onCollapsedFilesChange(ids)}
                    disabled={ids.every((id) => collapsedFiles.includes(id))}
                >
                    全部收起
                </button>
            </div>
            {files.length > 1 && (
                <nav className={s.diffFileTree} aria-label="差异文件列表">
                    {files.map((file, index) => {
                        const fileId = ids[index] ?? `${index}/${file.name}`;
                        return (
                            <button
                                key={fileId}
                                type="button"
                                onClick={() => jumpToFile(index, fileId)}
                            >
                                {file.name}
                            </button>
                        );
                    })}
                </nav>
            )}
            {removedFileComments.length > 0 && (
                <div className={s.unmatchedComments} role="note">
                    <strong>
                        以下行内意见归属的文件已不在当前补丁中（{removedFileComments.length} 条）：
                    </strong>
                    {removedFileComments.map((comment) => (
                        <div key={comment.id} className={s.inlineComment}>
                            <b>{comment.author}</b>
                            <small>
                                原定位 {comment.file}:{comment.line} ({comment.side ?? 'RIGHT'}) ·
                                记录 {comment.revision} · {commentStatusLabel(comment.status)}
                            </small>
                            <p>{comment.content}</p>
                        </div>
                    ))}
                </div>
            )}
            {files.map((file, index) => {
                const id = ids[index] ?? `${index}/${file.name}`;
                const open = !collapsedFiles.includes(id);
                const partition =
                    partitions[index] ?? partitionFileInlineComments(file.raw, comments, optionId);

                return (
                    <details
                        key={id}
                        id={`diff-file-${index}`}
                        open={open}
                        onToggle={(event) => {
                            if (event.currentTarget.open !== open) {
                                onCollapsedFilesChange(
                                    event.currentTarget.open
                                        ? collapsedFiles.filter((value) => value !== id)
                                        : [...collapsedFiles, id],
                                );
                            }
                        }}
                    >
                        <summary>
                            <span>{file.name}</span>
                            <span className={commonStyles.diffStat}>
                                +{file.lines.filter((line) => line.kind === 'added').length}
                                <em>
                                    −{file.lines.filter((line) => line.kind === 'removed').length}
                                </em>
                            </span>
                        </summary>
                        {partition.unmatched.length > 0 && (
                            <div className={s.unmatchedComments} role="note">
                                <strong>
                                    跨补丁重定位失败的行内意见（{partition.unmatched.length}{' '}
                                    条，原代码行在当前补丁中已不存在或变更）：
                                </strong>
                                {partition.unmatched.map((comment) => (
                                    <div key={comment.id} className={s.inlineComment}>
                                        <b>{comment.author}</b>
                                        <small>
                                            原定位 {comment.file}:{comment.line} (
                                            {comment.side ?? 'RIGHT'}) · 记录 {comment.revision} ·{' '}
                                            {commentStatusLabel(comment.status)}
                                        </small>
                                        <p>{comment.content}</p>
                                    </div>
                                ))}
                            </div>
                        )}
                        <div className={s.diffLabels}>
                            <span>原代码</span>
                            <span>修改后</span>
                        </div>
                        <div className={s.diffScroll}>
                            <table>
                                <tbody>
                                    {file.lines.map((line, lineIndex) => {
                                        if (line.kind === 'hunk') {
                                            return (
                                                <tr key={lineIndex} className={s.hunk}>
                                                    <td colSpan={4}>{line.text}</td>
                                                </tr>
                                            );
                                        }
                                        const lineComments = commentsForDiffLine(
                                            partition,
                                            line.left,
                                            line.right,
                                        );
                                        const rowClass =
                                            line.kind === 'added'
                                                ? s.added
                                                : line.kind === 'removed'
                                                  ? s.removed
                                                  : undefined;
                                        const row = (
                                            <tr key={lineIndex} className={rowClass}>
                                                {(['LEFT', 'RIGHT'] as const).map((side) => {
                                                    const number =
                                                        side === 'LEFT' ? line.left : line.right;
                                                    return (
                                                        <td colSpan={2} key={side}>
                                                            <button
                                                                type="button"
                                                                disabled={
                                                                    number === undefined ||
                                                                    (side === 'LEFT' && !allowLeft)
                                                                }
                                                                className={s.codeLine}
                                                                onClick={() => {
                                                                    if (number === undefined)
                                                                        return;
                                                                    const anchor =
                                                                        buildLineCommentAnchor(
                                                                            file.raw.lines,
                                                                            lineIndex,
                                                                            side,
                                                                        );
                                                                    onSelect({
                                                                        file: file.name,
                                                                        line: number,
                                                                        side,
                                                                        ...(anchor
                                                                            ? { anchor }
                                                                            : {}),
                                                                    });
                                                                }}
                                                            >
                                                                <span>{number}</span>
                                                                <code>
                                                                    {number === undefined
                                                                        ? ''
                                                                        : line.text || ' '}
                                                                </code>
                                                            </button>
                                                        </td>
                                                    );
                                                })}
                                            </tr>
                                        );
                                        if (lineComments.length === 0) return row;
                                        return [
                                            row,
                                            ...lineComments.map((comment) => (
                                                <tr
                                                    key={`${lineIndex}-comment-${comment.id}`}
                                                    className={s.inlineCommentRow}
                                                >
                                                    <td colSpan={4}>
                                                        <div className={s.inlineComment}>
                                                            <b>{comment.author}</b>
                                                            <small>
                                                                记录 {comment.revision}
                                                                {comment.patchId
                                                                    ? ` · patch ${comment.patchId}`
                                                                    : ''}{' '}
                                                                · {comment.side ?? 'RIGHT'} ·{' '}
                                                                {commentStatusLabel(comment.status)}
                                                                {partition.relocatedIds.has(
                                                                    comment.id,
                                                                ) && (
                                                                    <span
                                                                        className={s.relocatedTag}
                                                                    >
                                                                        已按锚点重定位
                                                                    </span>
                                                                )}
                                                            </small>
                                                            <p>{comment.content}</p>
                                                        </div>
                                                    </td>
                                                </tr>
                                            )),
                                        ];
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </details>
                );
            })}
        </div>
    );
}
