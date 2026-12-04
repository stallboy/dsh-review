import { Link } from 'react-router-dom';
import { issueKindLabel } from '@dsh-review/protocol';
import type { QueueItem } from '../api.js';
import cand from '../styles/Candidate.module.css';
import s from '../styles/Common.module.css';
import { Badge, candidateUrl, Empty } from './Common.js';

export function CandidateList({ items, loading }: { items: QueueItem[]; loading?: boolean }) {
    if (!items.length) return <Empty>{loading ? '正在加载问题…' : '当前没有匹配的问题。'}</Empty>;

    return (
        <div className={cand.candidateList}>
            {items.map((item) => (
                <div className={cand.candidateRow} key={`${item.projectId}/${item.id}`}>
                    <div className={s.grow}>
                        {item.localOnly ? (
                            <b>{item.title}</b>
                        ) : (
                            <Link
                                className={cand.rowTitle}
                                to={candidateUrl(item.projectId, item.id)}
                            >
                                {item.title || item.id}
                            </Link>
                        )}
                        <div className={cand.rowMeta}>
                            <span>{item.projectName}</span>
                            <span>{item.priority}</span>
                            <span>{issueKindLabel(item.issueKind)}</span>
                            {item.options.length === 0 && <span>无补丁</span>}
                            <span>{item.owner}</span>
                            <span>记录 {item.recordRevision}</span>
                            <span>{item.unresolvedComments ?? 0} 条待处理意见</span>
                            {item.isStale && <span className={s.dangerText}>长期未处理</span>}
                            {item.duplicateOf && (
                                <span className={s.dangerText}>重复问题（{item.duplicateOf}）</span>
                            )}
                            {item.pause && (item.pause.reviewAfter || item.pause.reviewWhen) && (
                                <span>
                                    复查条件：
                                    {[
                                        item.pause.reviewAfter
                                            ? `日期 ${item.pause.reviewAfter}`
                                            : '',
                                        item.pause.reviewWhen ?? '',
                                    ]
                                        .filter(Boolean)
                                        .join(' · ')}
                                </span>
                            )}
                        </div>
                        {item.options.length > 0 && (
                            <div className={`${cand.rowMeta} ${s.mtSm}`}>
                                {item.options.map((opt) => (
                                    <span key={opt.id}>
                                        {opt.id}#{opt.currentPatch} (+{opt.patchStats.additions}/−
                                        {opt.patchStats.deletions}){opt.banned ? ' [已封禁]' : ''}
                                        {opt.patchCheck?.state === 'conflicted'
                                            ? ' [预检冲突]'
                                            : opt.patchCheck?.state === 'clean'
                                              ? ' [预检可应用]'
                                              : ''}
                                    </span>
                                ))}
                            </div>
                        )}
                        {item.parseError && <p className={s.dangerText}>{item.parseError}</p>}
                    </div>
                    <div className={cand.end}>
                        {item.health === 'broken' || !item.status ? (
                            <Badge value="broken" domain="health" />
                        ) : (
                            <Badge value={item.status} domain="status" />
                        )}
                        {item.pause && <Badge value="paused" />}
                        {item.verification && (
                            <Badge value={item.verification} domain="verification" />
                        )}
                        {item.resolution && <Badge value={item.resolution} domain="resolution" />}
                        {item.allOptionsBanned && item.status === 'open' ? (
                            <Badge value="all_banned" tone="danger">
                                全部方案已封禁
                            </Badge>
                        ) : (
                            item.hasFailedAttempt &&
                            item.status === 'open' && <Badge value="failed_attempt" />
                        )}
                        {item.isBaseBehind && (
                            <Badge value="stale" tone="caution">
                                基线落后
                            </Badge>
                        )}
                        {item.local && <small>本地诊断</small>}
                        {item.options.length > 0 ? (
                            <span className={s.diffStat}>
                                +{item.patchStats?.additions ?? 0}{' '}
                                <em>−{item.patchStats?.deletions ?? 0}</em>
                            </span>
                        ) : (
                            <small>无补丁</small>
                        )}
                    </div>
                </div>
            ))}
        </div>
    );
}
