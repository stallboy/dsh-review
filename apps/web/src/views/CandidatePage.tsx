import { Link } from 'react-router-dom';
import Markdown from 'react-markdown';
import { isPatchClosedResolution } from '@dsh-review/protocol';
import { encodePathSegment, type CandidateView } from '../api.js';
import {
    Badge,
    Empty,
    ErrorBox,
    FailedGatesSummary,
    Heading,
    label,
    Panel,
} from '../components/Common.js';
import { FindingCard } from '../components/FindingCard.js';
import cand from '../styles/Candidate.module.css';
import s from '../styles/Common.module.css';
import { ApproveInlinePanel } from './candidate/ApproveInlinePanel.js';
import { CandidateCommentsTab } from './candidate/CandidateCommentsTab.js';
import { CandidateDiffTab } from './candidate/CandidateDiffTab.js';
import { CandidateHeader } from './candidate/CandidateHeader.js';
import { CandidateHistoryTab } from './candidate/CandidateHistoryTab.js';
import { HumanDecisionsSidebar } from './candidate/HumanDecisionsSidebar.js';
import { type CandidateTab, useCandidateWorkflow } from './candidate/useCandidateWorkflow.js';

export type { CandidateView };

export function CandidatePage() {
    const wf = useCandidateWorkflow();
    const { value, meta } = wf;

    const tabs: ReadonlyArray<readonly [CandidateTab, string]> = meta
        ? [
              ['overview', '方案与证据'],
              ['diff', '代码差异'],
              ['comments', `审核意见 · ${meta.comments.length}`],
              ['history', '补丁账本与门禁'],
          ]
        : [];

    return (
        <>
            <Link className={s.back} to="/queue">
                ← 问题队列
            </Link>
            <Heading
                eyebrow={`${wf.project.data?.project.name ?? 'PROJECT'} / ISSUE`}
                title={meta?.title ?? '问题详情'}
                actions={
                    <button
                        type="button"
                        onClick={() => {
                            void wf.project.refetch();
                            void wf.candidate.refetch();
                        }}
                    >
                        刷新详情
                    </button>
                }
            >
                {wf.id}
            </Heading>
            <ErrorBox
                error={wf.project.error ?? wf.candidate.error ?? wf.run.error ?? wf.status.error}
            />
            {wf.submitted && (
                <div className={s.notice}>
                    {wf.status.data?.command.result
                        ? `${label(wf.status.data.command.result.outcome.status)}：${String(wf.status.data.command.result.outcome.message ?? '')}`
                        : '审核意见已受理，等待节点提交与同步。'}
                    <Link
                        to={`/tasks?projectId=${encodePathSegment(wf.projectId)}&commandId=${encodeURIComponent(wf.submitted)}`}
                    >
                        查看任务 →
                    </Link>
                    <FailedGatesSummary outcome={wf.status.data?.command.result?.outcome} />
                </div>
            )}
            {wf.project.data && (
                <div className={s.notice}>
                    <Badge value={wf.project.data.freshness} />
                    {wf.project.data.freshness !== 'synced'
                        ? '正在展示最后同步的版本。'
                        : '操作提交后，由节点重新校验版本与负责人。'}
                </div>
            )}
            {wf.candidate.isPending ? (
                <Empty>
                    {wf.project.data?.vcsSnapshot
                        ? '正在向节点读取问题与补丁…'
                        : '项目还没有可用快照。'}
                </Empty>
            ) : value && meta ? (
                <>
                    <CandidateHeader
                        projectId={wf.projectId}
                        id={wf.id}
                        meta={meta}
                        finding={wf.finding}
                        selectedOption={wf.selectedOption}
                        owner={wf.owner}
                        currentUserIdentity={wf.user.reviewIdentity}
                        assignableUsers={wf.assignableUsers}
                        effectiveAssignTarget={wf.effectiveAssignTarget}
                        onAssignTargetChange={wf.setAssignTarget}
                        onAssignOwner={(targetOwner) =>
                            wf.run.mutate({
                                operation: 'takeover',
                                payload: { owner: targetOwner },
                            })
                        }
                        onTakeover={() => wf.run.mutate({ operation: 'takeover' })}
                        canApproveOption={wf.canApproveOption}
                        approveOpen={wf.approveOpen}
                        onToggleApprove={wf.toggleApprovePanel}
                        writable={wf.writable}
                        projectWritable={Boolean(wf.project.data?.writable)}
                        mutationPending={wf.run.isPending}
                        pageStale={wf.pageStale}
                    />
                    {wf.pageStale && (
                        <div className={s.error} role="alert">
                            <span>
                                该问题已在其他窗口更新（版本或负责人变化），当前页面已锁定提交，未提交的评论草稿与人工判断已保留。请核对最新内容后再重新加载并重绑。
                            </span>
                            <div className={`${s.actions} ${s.mtMd}`}>
                                <button type="button" onClick={wf.reloadAndRebind}>
                                    重新加载并重绑
                                </button>
                                <button type="button" onClick={wf.applyToCurrentVersion}>
                                    已核对，绑定到当前版本
                                </button>
                            </div>
                        </div>
                    )}
                    {wf.approveOpen && (
                        <ApproveInlinePanel
                            selection={value.selection}
                            meta={meta}
                            project={wf.project.data?.project}
                            gateChecks={wf.gateChecks}
                            commitDetail={wf.commitDetail}
                            onCommitDetailChange={wf.setCommitDetail}
                            decisionsCount={wf.decisions.length}
                            decisionCoverage={wf.decisionCoverage}
                            blockingComments={wf.blockingComments}
                            acknowledgeUnresolvedComments={wf.acknowledgeUnresolvedComments}
                            onAcknowledgeChange={wf.setAcknowledgeUnresolvedComments}
                            validation={value.validation}
                            canApprove={wf.canApprove}
                            pageStale={wf.pageStale}
                            onConfirm={() =>
                                wf.run.mutate({
                                    operation: 'approve',
                                    payload: {
                                        confirmedDecisions: wf.decisionCoverage.confirmedDecisions,
                                        waivedDecisions: wf.decisionCoverage.waivedDecisions,
                                        ...(wf.blockingComments.length > 0 &&
                                        wf.acknowledgeUnresolvedComments
                                            ? { acknowledgeUnresolvedComments: true }
                                            : {}),
                                        commitDetail: wf.commitDetail,
                                    },
                                })
                            }
                            onClose={wf.closeApprovePanel}
                        />
                    )}
                    {wf.finding && (
                        <FindingCard
                            key={`${wf.finding.id}/${wf.finding.recordRevision}`}
                            finding={wf.finding}
                            projectId={wf.projectId}
                            writable={wf.project.data?.writable && wf.owner && !wf.pageStale}
                            selected={wf.id}
                            selectedOption={value.selection?.optionId}
                        />
                    )}
                    {value.selectedPatchBanned && (
                        <div className={s.error} role="alert">
                            当前方案补丁（{value.selection?.optionId} / patch{' '}
                            {value.selection?.patchId}
                            ）曾因门禁验证失败被永久封禁，禁止再次批准。请提交意见修订补丁、切换到另一未失败方案或转人工处理。
                        </div>
                    )}
                    {value.patchCheck && wf.selectedOption && (
                        <div className={s.notice}>
                            <span>
                                {value.patchCheck.state === 'conflicted'
                                    ? `补丁预检：在基线 ${value.patchCheck.checkedBase.slice(0, 12)} 无法直接应用，批准时将尝试基于基准三方合并，也可先执行 Rebase。`
                                    : value.patchCheck.state === 'clean'
                                      ? `补丁预检：可应用到基线 ${value.patchCheck.checkedBase.slice(0, 12)}（仅诊断，不构成批准证据）。`
                                      : '补丁预检：状态未知（仅诊断）。'}
                            </span>
                            {value.patchCheck.state === 'conflicted' && wf.commentable && (
                                <button
                                    type="button"
                                    disabled={!wf.writable}
                                    onClick={() => wf.run.mutate({ operation: 'rebase' })}
                                >
                                    Rebase
                                </button>
                            )}
                        </div>
                    )}
                    {wf.repairAttempts.length > 0 && (
                        <Panel
                            title={`修复尝试记录（共 ${wf.repairAttempts.length} 次；门禁失败绝不自动重试）`}
                        >
                            <div className={s.document}>
                                {wf.repairAttempts.map((attempt) => (
                                    <article key={attempt.id}>
                                        <h3>
                                            尝试 #{attempt.id} ·{' '}
                                            {attempt.trigger === 'auto_fix'
                                                ? 'AI 自动修复'
                                                : '人工批准'}{' '}
                                            · {attempt.optionId} / patch {attempt.patchId} ·{' '}
                                            {attempt.result} ({attempt.applyMode})
                                        </h3>
                                        <p>
                                            {attempt.evidence}（业务工作区还原：
                                            {attempt.restored
                                                ? '已彻底还原'
                                                : attempt.result === 'applied'
                                                  ? '已落地'
                                                  : '还原异常，需人工核验'}
                                            ）
                                        </p>
                                    </article>
                                ))}
                            </div>
                        </Panel>
                    )}
                    {meta.status === 'closed' && meta.resolution === 'auto_fixed' && (
                        <div className={s.notice} role="status">
                            <strong>已由 AI 自动修复并提交（只读存档，无需再次审批）</strong>
                            <span>
                                方案 {meta.approval?.optionId ?? '-'} / patch #
                                {meta.approval?.patchId ?? '-'}
                                {meta.approval?.confidence !== undefined
                                    ? ` · 置信度 ${String(meta.approval.confidence)}（门槛 ${String(meta.approval.minConfidence ?? 0.9)}）`
                                    : ''}
                                {meta.approval?.auditId ? (
                                    <>
                                        {' '}
                                        · 所属审查{' '}
                                        <Link
                                            to={`/reports?projectId=${encodePathSegment(wf.projectId)}&auditId=${encodeURIComponent(meta.approval.auditId)}`}
                                        >
                                            {meta.approval.auditId}
                                        </Link>
                                    </>
                                ) : null}
                            </span>
                            {meta.approval?.autoFixReason && (
                                <span>AI 复判理由：{meta.approval.autoFixReason}</span>
                            )}
                            <span>
                                独立业务提交：{value.approvalCommitRevision ?? '尚未派生'}
                                {meta.approval?.gateResults?.length
                                    ? ` · 门禁全部通过（${String(meta.approval.gateResults.length)} 项）`
                                    : ''}
                            </span>
                            <small>
                                {value.approvalCommitLookup === 'found'
                                    ? '已找到对应的独立原子提交，可在“代码差异”与“补丁账本与门禁”中回溯详情。'
                                    : value.approvalCommitLookup === 'ambiguous'
                                      ? '匹配到多个业务提交，仅为诊断。'
                                      : '暂未确认业务提交版本，仅为诊断。'}
                            </small>
                        </div>
                    )}
                    {meta.status === 'closed' &&
                        meta.resolution !== 'auto_fixed' &&
                        isPatchClosedResolution(meta.resolution) && (
                            <div className={s.notice}>
                                <span>
                                    业务提交版本：{value.approvalCommitRevision ?? '尚未派生'}
                                </span>
                                <small>
                                    {value.approvalCommitLookup === 'found'
                                        ? '已找到业务提交。'
                                        : value.approvalCommitLookup === 'ambiguous'
                                          ? '匹配到多个业务提交，仅为诊断。'
                                          : '暂未确认业务提交版本，仅为诊断。'}
                                </small>
                            </div>
                        )}
                    {value.candidate.parseError && <ErrorBox error={value.candidate.parseError} />}
                    {value.isBaseBehind && wf.commentable && wf.selectedOption && (
                        <div className={s.notice}>
                            业务基线已变化。
                            <button
                                type="button"
                                disabled={!wf.writable}
                                onClick={() => wf.run.mutate({ operation: 'rebase' })}
                            >
                                重新基于最新代码生成补丁
                            </button>
                        </div>
                    )}
                    <div className={cand.tabs} role="tablist">
                        {tabs.map(([key, title]) => (
                            <button
                                key={key}
                                type="button"
                                role="tab"
                                aria-selected={wf.tab === key}
                                onClick={() => wf.setTab(key)}
                            >
                                {title}
                            </button>
                        ))}
                    </div>
                    <div className={cand.reviewColumns}>
                        <div>
                            {wf.tab === 'overview' && (
                                <Panel title="问题与修复方案">
                                    <div className={s.document}>
                                        {(
                                            [
                                                ['问题描述', value.candidate.sections.problem],
                                                ['根本原因', value.candidate.sections.rootCause],
                                                ['修复方案', value.candidate.sections.solution],
                                                ['验证证据', value.candidate.sections.evidence],
                                            ] as const
                                        ).map(([title, text]) => (
                                            <article key={title}>
                                                <h3>{title}</h3>
                                                <div className={s.markdown}>
                                                    <Markdown skipHtml>{text || '未提供'}</Markdown>
                                                </div>
                                            </article>
                                        ))}
                                        {wf.selectedOption && (
                                            <article>
                                                <h3>合并门禁命令（明文）</h3>
                                                <pre>{wf.gateChecks.join('\n') || '未配置'}</pre>
                                            </article>
                                        )}
                                    </div>
                                </Panel>
                            )}
                            {wf.tab === 'diff' && (
                                <CandidateDiffTab
                                    issueKind={meta.issueKind}
                                    selectedOption={wf.selectedOption}
                                    selectionOptionId={value.selection?.optionId}
                                    currentPatchId={wf.currentPatchId}
                                    previousPatches={wf.previousPatches}
                                    diffFrom={wf.diffFrom}
                                    onDiffFromChange={wf.setDiffFrom}
                                    patchText={value.patchText}
                                    comments={value.comments}
                                    comparisonError={wf.comparison.error}
                                    comparisonFetching={wf.comparison.isFetching}
                                    comparisonDiff={wf.comparison.data?.unifiedDiff}
                                    comparisonNotes={wf.comparison.data?.notes}
                                    collapsedFiles={
                                        wf.diffFolding.scope === wf.diffScope &&
                                        wf.diffFolding.revision === meta.recordRevision
                                            ? wf.diffFolding.files
                                            : []
                                    }
                                    onCollapsedFilesChange={(files) =>
                                        wf.setDiffFolding({
                                            scope: wf.diffScope,
                                            revision: meta.recordRevision,
                                            files,
                                        })
                                    }
                                    onSelectLine={wf.selectDiffLine}
                                />
                            )}
                            {wf.tab === 'comments' && (
                                <CandidateCommentsTab
                                    comments={value.comments}
                                    recordRevision={meta.recordRevision}
                                    writable={wf.writable}
                                    commentable={wf.commentable}
                                    canSubmitComment={wf.canSubmitComment}
                                    pageStale={wf.pageStale}
                                    comment={wf.comment}
                                    anchor={wf.anchor}
                                    draftVersion={wf.draftVersion}
                                    version={wf.version}
                                    onChangeCommentStatus={(commentId, nextStatus) =>
                                        wf.run.mutate({
                                            operation: 'comment-status',
                                            payload: { commentId, status: nextStatus },
                                        })
                                    }
                                    onSaveDraft={wf.saveDraft}
                                    onSubmit={wf.submitComment}
                                />
                            )}
                            {wf.tab === 'history' && (
                                <CandidateHistoryTab
                                    meta={meta}
                                    historyMarkdown={value.candidate.sections.history}
                                    gateChecks={wf.gateChecks}
                                    inspectedPatch={wf.inspectedPatch}
                                    onToggleInspectPatch={wf.setInspectedPatch}
                                    patchLedgerError={wf.patchLedgerQuery.error}
                                    patchLedgerFetching={wf.patchLedgerQuery.isFetching}
                                    patchLedgerText={wf.patchLedgerQuery.data?.text}
                                />
                            )}
                        </div>
                        <HumanDecisionsSidebar
                            humanJudgmentDeclared={value.candidate.humanJudgmentDeclared}
                            humanJudgment={value.candidate.humanJudgment}
                            decisions={wf.decisions}
                            confirmed={wf.confirmed}
                            waived={wf.waived}
                            pageStale={wf.pageStale}
                            closed={meta.status === 'closed'}
                            onToggleConfirmed={wf.toggleDecisionConfirmed}
                            onUpdateWaived={wf.updateDecisionWaived}
                            selectedOption={wf.selectedOption}
                            writable={wf.writable}
                            commentable={wf.commentable}
                            hasDraft={wf.hasDraft}
                            hasRelevantUnresolvedComments={wf.hasRelevantUnresolvedComments}
                            onTriggerAiFix={() => wf.run.mutate({ operation: 'ai-fix' })}
                            userIdentity={wf.user.reviewIdentity}
                            owner={wf.owner}
                        />
                    </div>
                </>
            ) : (
                <Empty>未找到问题详情。</Empty>
            )}
        </>
    );
}
