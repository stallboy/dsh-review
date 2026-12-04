import Markdown from 'react-markdown';
import type { ReviewCandidate } from '@dsh-review/protocol';
import { ErrorBox, Panel, time } from '../../components/Common.js';
import s from '../../styles/Common.module.css';

export function CandidateHistoryTab({
    meta,
    historyMarkdown,
    gateChecks,
    inspectedPatch,
    onToggleInspectPatch,
    patchLedgerError,
    patchLedgerFetching,
    patchLedgerText,
}: {
    meta: ReviewCandidate['meta'];
    historyMarkdown: string;
    gateChecks: readonly string[];
    inspectedPatch: { id: number; name: string } | null;
    onToggleInspectPatch: (patch: { id: number; name: string } | null) => void;
    patchLedgerError: unknown;
    patchLedgerFetching: boolean;
    patchLedgerText?: string;
}) {
    return (
        <Panel title="补丁账本、门禁与历史">
            <div className={s.document}>
                <h3>不可变补丁账本</h3>
                {meta.patches.length > 0 ? (
                    meta.patches.map((patch) => {
                        const viewing = inspectedPatch?.id === patch.id;
                        return (
                            <article key={patch.id}>
                                <div className={`${s.actions} ${s.actionsBetween}`}>
                                    <h4>
                                        patch #{patch.id}（{patch.optionId}）· {patch.author}
                                    </h4>
                                    <button
                                        type="button"
                                        onClick={() =>
                                            onToggleInspectPatch(
                                                viewing
                                                    ? null
                                                    : { id: patch.id, name: patch.patch },
                                            )
                                        }
                                    >
                                        {viewing ? '收起原文' : '查看补丁原文'}
                                    </button>
                                </div>
                                <small>
                                    {patch.patch} · base {patch.baseRevision} · sha256{' '}
                                    {patch.sha256.slice(0, 12)}
                                </small>
                                {viewing && (
                                    <div className={s.mtLg}>
                                        <ErrorBox error={patchLedgerError} />
                                        {patchLedgerFetching ? (
                                            <small>正在读取不可变补丁文件…</small>
                                        ) : (
                                            <pre className={s.logs}>
                                                {patchLedgerText ?? '无内容'}
                                            </pre>
                                        )}
                                    </div>
                                )}
                            </article>
                        );
                    })
                ) : (
                    <p>无补丁文件。</p>
                )}
                <h3>当前方案门禁命令（明文）</h3>
                <pre>{gateChecks.join('\n') || '未配置'}</pre>
                {meta.approval && (
                    <>
                        <h3>
                            当前批准记录（
                            {meta.approval.mode === 'auto'
                                ? 'AI 自动修复 · mode: auto'
                                : '人工批准 · mode: human'}
                            ）
                        </h3>
                        <p>
                            {meta.approval.approvedBy} · {time(meta.approval.approvedAt)} ·{' '}
                            {meta.approval.optionId} / patch {meta.approval.patchId}
                            {meta.approval.auditId ? ` · 审查 ${meta.approval.auditId}` : ''}
                            {meta.approval.confidence !== undefined
                                ? ` · 置信度 ${String(meta.approval.confidence)}（门槛 ${String(meta.approval.minConfidence ?? 0.9)}）`
                                : ''}
                        </p>
                        {meta.approval.autoFixReason && (
                            <p>AI 自动修复理由：{meta.approval.autoFixReason}</p>
                        )}
                        <pre>{JSON.stringify(meta.approval.gateResults, null, 2)}</pre>
                    </>
                )}
                {meta.approvalHistory.length > 0 && (
                    <>
                        <h3>往期批准历史（{meta.approvalHistory.length}）</h3>
                        <pre>{JSON.stringify(meta.approvalHistory, null, 2)}</pre>
                    </>
                )}
                {historyMarkdown && (
                    <>
                        <h3>版本审核记录</h3>
                        <div className={s.markdown}>
                            <Markdown skipHtml>{historyMarkdown}</Markdown>
                        </div>
                    </>
                )}
            </div>
        </Panel>
    );
}
