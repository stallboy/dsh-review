/** 后台任务卡片渲染器：展示审批 6 步进度条、评审文件校验结果、实时日志与提示词。 */

import { approvalStageLabel, approvalStageStatusLabel, outcomeLabel } from '@dsh-review/protocol';
import { dateText, short } from './api.js';
import type { Job, ReactLike, ReviewDataFileValidation } from './types.js';

export interface JobPanelProps {
    job: Job | null;
    onCancel(): void;
    onClose(jobId: string): void;
}

export function createJobPanel(React: ReactLike): (props: JobPanelProps) => unknown {
    const h = React.createElement;
    return function JobPanel({ job, onCancel, onClose }: JobPanelProps) {
        if (!job) return null;
        const result = job.result;
        const validation: ReviewDataFileValidation[] =
            job.type === 'audit' && Array.isArray(result?.dataValidation)
                ? result.dataValidation
                : [];
        const running = job.status === 'running';
        const failed = job.status === 'failed';
        const lastLine = job.log.length > 0 ? job.log[job.log.length - 1] : '等待输出…';
        // 业务结果（如 ABORTED / REPAIR_FAILED / RECOVERY_REQUIRED）可能伴随 succeeded 态的 Job 返回。
        const outcome = typeof result?.status === 'string' ? result.status : null;
        const outcomeChip =
            outcome === 'COMMITTED'
                ? 'approved'
                : outcome && outcome !== 'MANUAL_REQUIRED'
                  ? 'rejected'
                  : 'pending';
        const outcomeIsErr =
            outcome !== null && outcome !== 'COMMITTED' && outcome !== 'MANUAL_REQUIRED';
        // ApprovalOutcome 使用 manualPrompt，而 AiFixOutcome.MANUAL_REQUIRED 与 AuditOutcome 使用 prompt。
        const promptText = result?.manualPrompt || result?.prompt || '';
        const stages = Array.isArray(job.stages) ? job.stages : [];

        return h(
            'div',
            { className: `dcr-card dcr-job ${failed || outcomeIsErr ? 'failed' : ''}` },
            h(
                'div',
                { className: 'dcr-row' },
                h(
                    'strong',
                    null,
                    job.type === 'approve'
                        ? '批准与验证'
                        : job.type === 'audit'
                          ? '仓库审查'
                          : 'AI 修复',
                ),
                h(
                    'span',
                    {
                        className: `dcr-chip ${running ? 'pending' : outcome ? outcomeChip : job.status === 'succeeded' ? 'approved' : failed ? 'rejected' : 'pending'}`,
                    },
                    running
                        ? '执行中'
                        : outcome
                          ? outcomeLabel(outcome)
                          : job.status === 'succeeded'
                            ? '完成'
                            : '失败',
                ),
                h('span', { className: 'dcr-small dcr-muted' }, dateText(job.startedAt)),
                h('span', { className: 'dcr-grow' }),
                running
                    ? h(
                          'button',
                          {
                              className: 'dcr-btn d',
                              onClick: onCancel,
                          },
                          '取消任务',
                      )
                    : null,
                !running
                    ? h(
                          'button',
                          {
                              className: 'dcr-btn g',
                              onClick: () => onClose(job.id),
                          },
                          '关闭',
                      )
                    : null,
            ),
            stages.length > 0
                ? h(
                      'div',
                      {
                          className: 'dcr-row',
                          style: { marginTop: 8, gap: 6, flexWrap: 'wrap' },
                          'aria-label': '审批阶段进度',
                      },
                      ...stages.map((entry, idx) =>
                          h(
                              'span',
                              {
                                  key: entry.stage,
                                  className: `dcr-chip ${
                                      entry.status === 'completed'
                                          ? 'approved'
                                          : entry.status === 'failed'
                                            ? 'rejected'
                                            : entry.status === 'running'
                                              ? 'pending'
                                              : ''
                                  }`,
                                  title: entry.detail ?? approvalStageStatusLabel(entry.status),
                              },
                              `${String(idx + 1)}. ${approvalStageLabel(entry.stage)} · ${approvalStageStatusLabel(entry.status)}`,
                          ),
                      ),
                  )
                : null,
            running
                ? h(
                      'div',
                      {
                          className: 'dcr-small dcr-muted dcr-mono',
                          style: {
                              marginTop: 6,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                          },
                      },
                      lastLine,
                  )
                : null,
            job.error
                ? h('div', { className: 'dcr-banner err', style: { marginTop: 8 } }, job.error)
                : null,
            result?.reason
                ? h(
                      'div',
                      { className: 'dcr-small dcr-muted', style: { marginTop: 6 } },
                      `reason：${String(result.reason)}`,
                  )
                : null,
            result?.message
                ? h(
                      'div',
                      {
                          className: `dcr-banner ${outcomeIsErr ? 'err' : 'info'}`,
                          style: { marginTop: 8 },
                      },
                      result.message,
                  )
                : null,
            validation.length > 0
                ? h(
                      'div',
                      {
                          className:
                              'dcr-banner ' +
                              (validation.some((file) => file.errors.length > 0) ? 'err' : 'info'),
                          style: { marginTop: 8 },
                      },
                      h(
                          'strong',
                          null,
                          `评审文件校验 · ${String(validation.filter((file) => file.errors.length === 0).length)}/${String(validation.length)} 个文件通过`,
                      ),
                      ...validation
                          .filter((file) => file.errors.length > 0)
                          .map((file) =>
                              h(
                                  'div',
                                  { key: file.path, style: { marginTop: 8 } },
                                  h('code', { style: { overflowWrap: 'anywhere' } }, file.path),
                                  h(
                                      'ul',
                                      null,
                                      ...file.errors.map((err, index) =>
                                          h(
                                              'li',
                                              {
                                                  key: index,
                                                  style: {
                                                      whiteSpace: 'pre-wrap',
                                                      overflowWrap: 'anywhere',
                                                  },
                                              },
                                              err,
                                          ),
                                      ),
                                  ),
                              ),
                          ),
                  )
                : null,
            result?.commitRevision
                ? h(
                      'div',
                      { className: 'dcr-small dcr-mono dcr-muted', style: { marginTop: 6 } },
                      `commit ${short(result.commitRevision)}`,
                  )
                : null,
            h(
                'details',
                { className: 'dcr-joblog', open: running ? true : undefined },
                h(
                    'summary',
                    null,
                    `${running ? '实时日志' : '运行日志'}（${String(job.log.length)} 行）`,
                ),
                h(
                    'div',
                    { className: 'dcr-log' },
                    job.log.length ? job.log.join('\n') : '等待输出…',
                ),
            ),
            promptText
                ? h(
                      'details',
                      { className: 'dcr-joblog' },
                      h('summary', null, '修复提示词'),
                      h('textarea', {
                          className: 'dcr-textarea',
                          style: { minHeight: 180, marginTop: 6 },
                          readOnly: true,
                          value: String(promptText),
                      }),
                  )
                : null,
        );
    };
}
