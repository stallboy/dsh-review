/** 仓库持久化 RECOVERY_REQUIRED 恢复阻塞横幅与人工核验解锁交互组件（AC-RECOVERY-01）。 */

import { dateText, short } from './api.js';
import type { ReactLike, RecoveryBlocker, RecoveryKind } from './types.js';

const RECOVERY_KIND_LABEL: Record<RecoveryKind, string> = {
    approve: '批准',
    commit: '提交',
    sync: '同步',
    audit: '审查',
};

export interface RecoveryBannerProps {
    blocker?: RecoveryBlocker;
    confirmed: boolean;
    onConfirmedChange(next: boolean): void;
    reason: string;
    onReasonChange(next: string): void;
    clearing: boolean;
    error: string;
    onClear(): void;
}

export function createRecoveryBanner(React: ReactLike): (props: RecoveryBannerProps) => unknown {
    const h = React.createElement;
    return function RecoveryBanner({
        blocker,
        confirmed,
        onConfirmedChange,
        reason,
        onReasonChange,
        clearing,
        error,
        onClear,
    }: RecoveryBannerProps) {
        if (!blocker) return null;
        const kindLabel = RECOVERY_KIND_LABEL[blocker.kind] ?? blocker.kind;
        return h(
            'div',
            { className: 'dcr-recovery', role: 'alert' },
            h(
                'div',
                { className: 'dcr-wrap' },
                h(
                    'div',
                    { className: 'dcr-row' },
                    h('strong', null, '仓库处于待恢复阻塞态（RECOVERY_REQUIRED）'),
                    h('span', { className: 'dcr-chip repair_failed dcr-mono' }, blocker.reason),
                    h('span', { className: 'dcr-chip' }, `来源：${kindLabel}`),
                    blocker.candidateId
                        ? h('span', { className: 'dcr-chip dcr-mono' }, blocker.candidateId)
                        : null,
                    blocker.jobId
                        ? h(
                              'span',
                              { className: 'dcr-chip dcr-mono' },
                              `job ${short(blocker.jobId)}`,
                          )
                        : null,
                    h(
                        'span',
                        { className: 'dcr-small dcr-muted' },
                        `更新于 ${dateText(blocker.updatedAt)}`,
                    ),
                ),
                blocker.detail ? h('div', { className: 'dcr-small' }, blocker.detail) : null,
                h(
                    'div',
                    { className: 'dcr-small dcr-muted' },
                    '当前仓库的写操作（审批、评论、接管、同步及审查启动/收尾）已全部阻塞。请先人工核对提交历史、业务工作区与 .ai-review/ 状态，确认干净且无未完成合并/变基后再解除恢复阻塞。',
                ),
                error ? h('div', { className: 'dcr-banner err' }, error) : null,
                h(
                    'div',
                    { className: 'dcr-row' },
                    h(
                        'label',
                        { className: 'dcr-check dcr-grow' },
                        h('input', {
                            type: 'checkbox',
                            checked: confirmed,
                            disabled: clearing,
                            onChange: (e: { target: { checked: boolean } }) =>
                                onConfirmedChange(Boolean(e.target.checked)),
                        }),
                        h(
                            'span',
                            null,
                            '我已人工排查并清理现场，确认业务工作区与 .ai-review/ 均干净且无未完成合并/变基',
                        ),
                    ),
                    h('input', {
                        className: 'dcr-input',
                        style: { width: 220 },
                        disabled: clearing,
                        placeholder: '排查备注（选填）',
                        value: reason,
                        onChange: (e: { target: { value: string } }) =>
                            onReasonChange(String(e.target.value)),
                    }),
                    h(
                        'button',
                        {
                            type: 'button',
                            className: 'dcr-btn d',
                            disabled: !confirmed || clearing,
                            onClick: onClear,
                        },
                        clearing ? '正在核验并解除…' : '解除恢复阻塞',
                    ),
                ),
            ),
        );
    };
}
