import type { HumanDecisionCoverage, ReviewCandidate, ReviewComment } from '@dsh-review/protocol';
import type { ProjectView } from '../../api.js';
import { ErrorBox } from '../../components/Common.js';
import cand from '../../styles/Candidate.module.css';
import s from '../../styles/Common.module.css';

export function ApproveInlinePanel({
    selection,
    meta,
    project,
    gateChecks,
    commitDetail,
    onCommitDetailChange,
    decisionsCount,
    decisionCoverage,
    blockingComments,
    acknowledgeUnresolvedComments,
    onAcknowledgeChange,
    validation,
    canApprove,
    pageStale,
    onConfirm,
    onClose,
}: {
    selection?: { optionId: string; patchId: number };
    meta: ReviewCandidate['meta'];
    project?: ProjectView['project'];
    gateChecks: readonly string[];
    commitDetail: 'simple' | 'detailed';
    onCommitDetailChange: (value: 'simple' | 'detailed') => void;
    decisionsCount: number;
    decisionCoverage: HumanDecisionCoverage;
    blockingComments: readonly ReviewComment[];
    acknowledgeUnresolvedComments: boolean;
    onAcknowledgeChange: (checked: boolean) => void;
    validation: readonly string[];
    canApprove: boolean;
    pageStale: boolean;
    onConfirm: () => void;
    onClose: () => void;
}) {
    return (
        <section className={cand.approveInlinePanel} aria-label="批准并交付代码">
            <div className={`${s.actions} ${s.actionsBetween}`}>
                <h2>
                    确认批准并交付代码（{selection?.optionId} / patch {selection?.patchId}）
                </h2>
                <button type="button" onClick={onClose}>
                    收起
                </button>
            </div>
            <p>
                节点将重新校验记录 {meta.recordRevision}（{selection?.optionId} / patch{' '}
                {selection?.patchId}），依次执行以下明文门禁，全部通过后原子提交到 {project?.target}{' '}
                并{project?.vcsType === 'git' ? '推送 Git 远端' : '提交 SVN 远端'}。
            </p>
            <div>
                <h3>
                    将执行的完整门禁命令（明文展示，点击确认即代表核对并授权以节点当前用户权限执行）
                </h3>
                <pre className={s.logs}>{gateChecks.join('\n') || '此方案未配置门禁。'}</pre>
            </div>
            <label>
                提交信息详略
                <select
                    value={commitDetail}
                    onChange={(event) =>
                        onCommitDetailChange(event.target.value as 'simple' | 'detailed')
                    }
                >
                    <option value="detailed">
                        详细信息（含作者统计、改动摘要、修复方案与门禁）
                    </option>
                    <option value="simple">简略信息（仅首行 review 标题）</option>
                </select>
            </label>
            <p>
                {decisionsCount
                    ? `人工判断：${decisionCoverage.coveredCount}/${decisionCoverage.total} 项已覆盖（已确认 ${decisionCoverage.confirmedCount}，已填放弃理由 ${decisionCoverage.waivedCount}）。`
                    : '无需额外人工判断。'}
            </p>
            {blockingComments.length > 0 && (
                <label className={s.check}>
                    <input
                        type="checkbox"
                        checked={acknowledgeUnresolvedComments}
                        onChange={(event) => onAcknowledgeChange(event.target.checked)}
                    />{' '}
                    我已核对并确认跳过 {blockingComments.length} 条未解决评论并继续批准
                </label>
            )}
            {validation.map((error) => (
                <ErrorBox key={error} error={error} />
            ))}
            {!canApprove && (
                <small>
                    {pageStale
                        ? '该问题版本已变更，当前页面已锁定提交；请先在页面顶部重新加载并重绑后再批准。'
                        : blockingComments.length > 0 && !acknowledgeUnresolvedComments
                          ? '请勾选确认跳过未解决评论，或先处理/修订后再批准。'
                          : '请覆盖全部人工判断项并确保节点在线、无过期状态与未决任务。'}
                </small>
            )}
            <div className={s.actions}>
                <button
                    type="button"
                    className={s.primary}
                    disabled={!canApprove}
                    onClick={onConfirm}
                >
                    确认批准并交付
                </button>
                <button type="button" onClick={onClose}>
                    返回检查
                </button>
            </div>
        </section>
    );
}
