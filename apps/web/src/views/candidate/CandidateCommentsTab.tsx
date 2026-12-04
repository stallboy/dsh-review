import type { FormEvent } from 'react';
import type { ReviewComment } from '@dsh-review/protocol';
import { Badge, Empty, Panel } from '../../components/Common.js';
import type { Anchor } from '../../Diff.js';
import cand from '../../styles/Candidate.module.css';
import s from '../../styles/Common.module.css';

export function CandidateCommentsTab({
    comments,
    recordRevision,
    writable,
    commentable,
    canSubmitComment,
    pageStale,
    comment,
    anchor,
    draftVersion,
    version,
    onChangeCommentStatus,
    onSaveDraft,
    onSubmit,
}: {
    comments: readonly ReviewComment[];
    recordRevision: number;
    writable: boolean;
    commentable: boolean;
    canSubmitComment: boolean;
    pageStale: boolean;
    comment: string;
    anchor: Anchor | null;
    draftVersion: string;
    version: string;
    onChangeCommentStatus: (commentId: string, status: string) => void;
    onSaveDraft: (text: string, position: Anchor | null, stamp: string) => void;
    onSubmit: (event: FormEvent) => void;
}) {
    return (
        <Panel title="审核意见">
            <div className={s.document}>
                {comments.length ? (
                    comments.map((item) => (
                        <article key={item.id}>
                            <div className={s.actions}>
                                <b>{item.author}</b>
                                <Badge value={item.status} />
                                <small>
                                    记录 {item.revision}
                                    {item.optionId
                                        ? ` / ${item.optionId} / patch ${item.patchId}`
                                        : ''}
                                </small>
                                {writable && commentable && (
                                    <select
                                        aria-label="评论处理状态"
                                        value={item.status}
                                        onChange={(event) =>
                                            onChangeCommentStatus(item.id, event.target.value)
                                        }
                                    >
                                        <option value="unresolved">未解决</option>
                                        <option value="partial">部分处理</option>
                                        <option value="resolved">已解决</option>
                                    </select>
                                )}
                            </div>
                            {item.file && (
                                <small className={s.mono}>
                                    {item.file}:{item.line} · {item.side}
                                </small>
                            )}
                            <p>{item.content}</p>
                        </article>
                    ))
                ) : (
                    <Empty>还没有审核意见。</Empty>
                )}
                <form className={cand.commentForm} onSubmit={onSubmit}>
                    {anchor && (
                        <div className={s.notice}>
                            <small>
                                {anchor.file}:{anchor.line} · {anchor.side}
                            </small>
                            <button
                                type="button"
                                onClick={() => onSaveDraft(comment, null, draftVersion)}
                            >
                                移除定位
                            </button>
                        </div>
                    )}
                    <label>
                        新增审核意见
                        <textarea
                            required
                            readOnly={pageStale}
                            value={comment}
                            onChange={(event) => {
                                if (pageStale) return;
                                onSaveDraft(event.target.value, anchor, draftVersion || version);
                            }}
                            placeholder="说明问题、期望行为与验证方式…"
                        />
                    </label>
                    <small>意见基于当前记录 {recordRevision}。版本冲突时草稿会保留。</small>
                    <button
                        type="submit"
                        className={s.primary}
                        disabled={!canSubmitComment || !comment.trim() || pageStale}
                    >
                        提交意见
                    </button>
                </form>
            </div>
        </Panel>
    );
}
