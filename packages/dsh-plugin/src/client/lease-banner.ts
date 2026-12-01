/** 审查租约与 Mode B 提案会话占用横幅组件。 */

import { dateText, short } from './api.js';
import type { Queue, ReactLike } from './types.js';

export interface LeaseBannerProps {
    queue: Queue | null;
    busy: boolean;
    leaseBusy: boolean;
    finalizeArmed: boolean;
    releaseArmed: boolean;
    onFinalizeLease(): void;
    onReleaseLease(): void;
    onReleaseFixOccupancy(): void;
}

export function createLeaseBanner(React: ReactLike): (props: LeaseBannerProps) => unknown {
    const h = React.createElement;
    return function LeaseBanner({
        queue,
        busy,
        leaseBusy,
        finalizeArmed,
        releaseArmed,
        onFinalizeLease,
        onReleaseLease,
        onReleaseFixOccupancy,
    }: LeaseBannerProps) {
        const info = queue?.auditLease;
        const fixOcc = queue?.fixSessionOccupancy;
        if (!info && !fixOcc) return null;
        if (!info && fixOcc) {
            return h(
                'div',
                { className: 'dcr-card' },
                h(
                    'div',
                    { className: 'dcr-row' },
                    h(
                        'div',
                        { className: 'dcr-grow' },
                        h('h3', { style: { margin: 0 } }, '提案修订会话占用工作副本'),
                        h(
                            'div',
                            { className: 'dcr-small dcr-muted', style: { marginTop: 4 } },
                            `${fixOcc.candidateId}（${fixOcc.optionId} / patch #${String(fixOcc.patchId)}）· 会话 ${short(fixOcc.sessionId)} · 始于 ${dateText(fixOcc.createdAt)}`,
                        ),
                    ),
                    h(
                        'button',
                        {
                            className: 'dcr-btn',
                            disabled: busy,
                            onClick: onReleaseFixOccupancy,
                        },
                        '确认停止并释放占用',
                    ),
                ),
                h(
                    'div',
                    { className: 'dcr-banner warn', style: { marginTop: 8 } },
                    '交互式 Mode B 提案会话正在占用工作副本（阻塞其他共享写与审查）。完成后请回详情页收尾提交，或确认会话已停止后点击释放占用（Host 将核验停止并还原非 .ai-review/ 改动）。',
                ),
            );
        }
        if (!info) return null;
        const active = info.state === 'active' && !info.commitOutcomeUnknown;
        return h(
            'div',
            { className: 'dcr-card' },
            h(
                'div',
                { className: 'dcr-row' },
                h(
                    'div',
                    { className: 'dcr-grow' },
                    h(
                        'h3',
                        { style: { margin: 0 } },
                        info.commitOutcomeUnknown
                            ? '审查提交待核验'
                            : active
                              ? '仓库审查执行中（待收尾）'
                              : '审查待处理：执行租约等待确认',
                    ),
                    h(
                        'div',
                        { className: 'dcr-small dcr-muted', style: { marginTop: 4 } },
                        `${info.auditId} · 始于 ${dateText(info.createdAt)} · 基线 ${short(info.baseRevision)}${info.sessionId ? ` · 审查会话 ${short(info.sessionId)}` : ''}`,
                    ),
                ),
                info.commitOutcomeUnknown
                    ? null
                    : h(
                          'button',
                          {
                              className: 'dcr-btn p',
                              disabled: leaseBusy,
                              onClick: onFinalizeLease,
                              ...(active
                                  ? { title: '审查会话可能仍在执行：再次点击确认收尾' }
                                  : {}),
                          },
                          active
                              ? finalizeArmed
                                  ? '确认收尾（审查仍在执行）'
                                  : '收尾并提交候选'
                              : '收尾并提交候选',
                      ),
                active
                    ? null
                    : h(
                          'button',
                          { className: 'dcr-btn', disabled: leaseBusy, onClick: onReleaseLease },
                          info.commitOutcomeUnknown
                              ? releaseArmed
                                  ? '再次确认已核验并释放'
                                  : '确认已核验并释放'
                              : releaseArmed
                                ? '确认释放（不提交）'
                                : '释放租约',
                      ),
            ),
            h(
                'div',
                { className: `dcr-banner ${active ? 'info' : 'warn'}`, style: { marginTop: 8 } },
                info.commitOutcomeUnknown
                    ? '请核对版本历史和本轮评审文件，确认提交结果且外部执行已停止后，再释放租约。'
                    : active
                      ? 'Host 确认审查会话结束后会自动收尾。若未自动启动，请先确认会话已结束，再手动收尾。收尾前共享写保持互斥。'
                      : '执行租约仍在阻塞共享写（approve / AI 修复 / rebase / sync 均被拒绝）。若审查会话已完成并产出候选，「收尾并提交候选」会校验并提交它们；确认外部执行已停止且不需要提交时，才释放租约（本地候选保持未提交状态）。',
            ),
        );
    };
}
