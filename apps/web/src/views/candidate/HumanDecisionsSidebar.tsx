import type { HumanDecision, RepairOption, ReviewCandidate } from '@dsh-review/protocol';
import { ErrorBox, Panel } from '../../components/Common.js';
import s from '../../styles/Common.module.css';

export function HumanDecisionsSidebar({
    humanJudgmentDeclared,
    humanJudgment,
    decisions,
    confirmed,
    waived,
    pageStale,
    closed = false,
    onToggleConfirmed,
    onUpdateWaived,
    selectedOption,
    writable,
    commentable,
    hasDraft,
    hasRelevantUnresolvedComments,
    onTriggerAiFix,
    userIdentity,
    owner,
}: {
    humanJudgmentDeclared: boolean;
    humanJudgment: ReviewCandidate['humanJudgment'];
    decisions: readonly HumanDecision[];
    confirmed: readonly string[];
    waived: Readonly<Record<string, string>>;
    pageStale: boolean;
    closed?: boolean;
    onToggleConfirmed: (itemId: string, checked: boolean) => void;
    onUpdateWaived: (itemId: string, value: string) => void;
    selectedOption?: RepairOption;
    writable: boolean;
    commentable: boolean;
    hasDraft: boolean;
    hasRelevantUnresolvedComments: boolean;
    onTriggerAiFix: () => void;
    userIdentity: string;
    owner: boolean;
}) {
    return (
        <aside>
            <Panel title="人工判断">
                <div className={s.form}>
                    {!humanJudgmentDeclared && (
                        <ErrorBox error="问题未填写人工判断章节，暂不能批准。" />
                    )}
                    {closed && <small>该问题已关闭，以下人工判断仅供只读查阅。</small>}
                    {decisions.length ? (
                        decisions.map((item) => (
                            <div key={item.id} className={s.form}>
                                <label className={s.check}>
                                    <input
                                        type="checkbox"
                                        disabled={pageStale || closed}
                                        checked={confirmed.includes(item.id)}
                                        onChange={(event) =>
                                            onToggleConfirmed(item.id, event.target.checked)
                                        }
                                    />
                                    <span>
                                        <b>{item.question}</b>
                                        {item.note && <small>{item.note}</small>}
                                    </span>
                                </label>
                                {!confirmed.includes(item.id) && (
                                    <input
                                        placeholder="或填写放弃理由（选填）"
                                        disabled={pageStale || closed}
                                        value={waived[item.id] ?? ''}
                                        onChange={(event) =>
                                            onUpdateWaived(item.id, event.target.value)
                                        }
                                    />
                                )}
                            </div>
                        ))
                    ) : (
                        <p>当前问题没有待确认的判断项。</p>
                    )}
                    {humanJudgment.map((item, index) => (
                        <small key={index}>
                            {item.label} {item.text}
                        </small>
                    ))}
                </div>
            </Panel>
            <Panel title="后续操作">
                <div className={s.form}>
                    {selectedOption && (
                        <button
                            type="button"
                            disabled={
                                !writable ||
                                !commentable ||
                                hasDraft ||
                                !hasRelevantUnresolvedComments
                            }
                            onClick={onTriggerAiFix}
                        >
                            让 AI 按意见修订提案
                        </button>
                    )}
                    {hasDraft && <small>请先提交审核意见草稿，再启动 AI 修订。</small>}
                    <small>
                        当前登录身份：{userIdentity}
                        <br />
                        {owner
                            ? '你是此问题负责人，可执行审核或派发给其他成员。'
                            : '仅问题负责人可写操作；如需处理请先点击顶部“接管问题”。'}
                    </small>
                </div>
            </Panel>
        </aside>
    );
}
