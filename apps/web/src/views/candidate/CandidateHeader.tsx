import { Link } from 'react-router-dom';
import type { RepairOption, ReviewCandidate } from '@dsh-review/protocol';
import type { FindingView } from '../../api.js';
import { Badge, candidateUrl, time } from '../../components/Common.js';
import cand from '../../styles/Candidate.module.css';
import s from '../../styles/Common.module.css';

export function CandidateHeader({
    projectId,
    id,
    meta,
    finding,
    selectedOption,
    owner,
    currentUserIdentity,
    assignableUsers,
    effectiveAssignTarget,
    onAssignTargetChange,
    onAssignOwner,
    onTakeover,
    canApproveOption,
    approveOpen,
    onToggleApprove,
    writable,
    projectWritable,
    mutationPending,
    pageStale,
}: {
    projectId: string;
    id: string;
    meta: ReviewCandidate['meta'];
    finding?: FindingView;
    selectedOption?: RepairOption;
    owner: boolean;
    currentUserIdentity: string;
    assignableUsers: readonly string[];
    effectiveAssignTarget: string;
    onAssignTargetChange: (value: string) => void;
    onAssignOwner: (targetOwner: string) => void;
    onTakeover: () => void;
    canApproveOption: boolean;
    approveOpen: boolean;
    onToggleApprove: () => void;
    writable: boolean;
    projectWritable: boolean;
    mutationPending: boolean;
    pageStale: boolean;
}) {
    return (
        <div className={`${cand.candidateHeader} ${cand.candidateHeaderSticky}`}>
            <div className={s.actions}>
                <strong>{meta.title}</strong>
                <Badge value={meta.status} domain="status" />
                {meta.pause && <Badge value="paused" />}
                {meta.verification && <Badge value={meta.verification} domain="verification" />}
                {meta.resolution && <Badge value={meta.resolution} domain="resolution" />}
                <Badge value={meta.issueKind} kind />
                <span>{meta.priority}</span>
                <span>负责人 {meta.owner}</span>
                <span>记录 {meta.recordRevision}</span>
                <span>{time(meta.updatedAt)}</span>
                {meta.options.length > 1 &&
                    meta.options.map((opt) => {
                        const optBanned = Boolean(
                            finding?.options.find((item) => item.optionId === opt.id)?.banned,
                        );
                        const active = selectedOption?.id === opt.id;
                        return active ? (
                            <strong key={opt.id} className={optBanned ? s.dangerText : undefined}>
                                {opt.id}#{opt.currentPatch}
                                {optBanned ? ' [已封禁]' : ''}
                            </strong>
                        ) : (
                            <Link
                                key={opt.id}
                                className={s.button}
                                to={`${candidateUrl(projectId, id)}?optionId=${encodeURIComponent(opt.id)}&patchId=${opt.currentPatch}`}
                            >
                                <span className={optBanned ? s.dangerText : undefined}>
                                    切换 {opt.id}#{opt.currentPatch}
                                    {optBanned ? ' [已封禁]' : ''}
                                </span>
                            </Link>
                        );
                    })}
            </div>
            <div className={s.actions}>
                {owner && meta.status !== 'closed' && assignableUsers.length > 0 && (
                    <>
                        <select
                            aria-label="派发目标负责人"
                            disabled={!writable}
                            value={effectiveAssignTarget}
                            onChange={(event) => onAssignTargetChange(event.target.value)}
                        >
                            {assignableUsers.map((identity) => (
                                <option key={identity} value={identity}>
                                    {identity}
                                </option>
                            ))}
                        </select>
                        <button
                            type="button"
                            disabled={!writable || !effectiveAssignTarget}
                            onClick={() => {
                                if (
                                    effectiveAssignTarget &&
                                    window.confirm(
                                        `将负责人从“${meta.owner}”派发给“${effectiveAssignTarget}”？`,
                                    )
                                ) {
                                    onAssignOwner(effectiveAssignTarget);
                                }
                            }}
                        >
                            派发负责人
                        </button>
                    </>
                )}
                {!owner && meta.status !== 'closed' && (
                    <button
                        type="button"
                        disabled={!projectWritable || mutationPending || pageStale}
                        onClick={() => {
                            if (
                                window.confirm(
                                    `将负责人从“${meta.owner}”改为“${currentUserIdentity}”？`,
                                )
                            ) {
                                onTakeover();
                            }
                        }}
                    >
                        接管问题
                    </button>
                )}
                {canApproveOption && (
                    <button
                        type="button"
                        className={s.primary}
                        disabled={!writable}
                        onClick={onToggleApprove}
                    >
                        {approveOpen ? '收起审批面板' : `批准并应用 (${selectedOption?.id}) →`}
                    </button>
                )}
            </div>
        </div>
    );
}
