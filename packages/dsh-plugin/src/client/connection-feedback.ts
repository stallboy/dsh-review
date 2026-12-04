/** 中央连接检查步骤、故障引导反馈与诊断日志折叠渲染辅助模块。 */

import type {
    ConnectionFailure,
    ConnectionStatus,
    ReactLike,
    RegistrationCompatibility,
    RuntimeProgress,
} from './types.js';

export type CheckStep = [string, 'passed' | 'failed' | 'waiting'];

export const RUNTIME_STAGE_LABELS: Record<RuntimeProgress['stage'], string> = {
    preparing: '准备本机运行包',
    requesting: '请求下载',
    downloading: '下载运行包',
    verifying: '校验运行包',
    unpacking: '解包运行包',
    switching: '检查原连接状态',
    starting: '启动本机中央并连接节点',
};

export function compatibilityStep(compatibility?: RegistrationCompatibility): CheckStep {
    return compatibility === 'supported'
        ? ['支持工作副本注册协议', 'passed']
        : compatibility === 'incompatible'
          ? ['不支持工作副本注册协议', 'failed']
          : compatibility === 'unknown'
            ? ['注册兼容性将在连接时验证', 'waiting']
            : ['节点注册未开始', 'waiting'];
}

export function createConnectionFeedback(React: ReactLike) {
    const h = React.createElement;

    const renderCheckSteps = (items: CheckStep[]): unknown =>
        h(
            'ul',
            { className: 'dcr-connection-checks', 'aria-label': '连接检查结果' },
            ...items.map(([label, state]) =>
                h(
                    'li',
                    { key: label, className: state },
                    h(
                        'span',
                        { 'aria-hidden': true },
                        { passed: '✓', failed: '!', waiting: '·' }[state],
                    ),
                    label,
                ),
            ),
        );

    const renderFeedback = (
        problem: ConnectionFailure,
        options: {
            feedbackId: string;
            status: ConnectionStatus | null;
            controlsLocked: boolean;
            onOpenBlocker(centralId: string, projectId: string, commandId: string): void;
        },
    ): unknown => {
        const stage = problem.issue?.stage;
        const code = problem.issue?.code;
        const guidance =
            code === 'workspace_rejected'
                ? '中央版本可能较旧。请管理员核对中央服务与插件的构建版本，然后重试。'
                : code === 'registration_incompatible' || code === 'protocol_mismatch'
                  ? '请管理员升级中央服务，使它与插件兼容。'
                  : code === 'instance_conflict'
                    ? '确认使用此节点凭据的旧实例已停止，再重试。'
                    : code === 'binding_mismatch'
                      ? '请核对原工作副本及其分支，恢复原目标后重试。'
                      : code === 'connection_busy'
                        ? '在原中央处理未决任务。事件未确认时，保持原连接在线以便自动补报。'
                        : code === 'project_busy'
                          ? '请先到中央工作台处理该项目的未决任务，再重试。'
                          : code === 'configuration_required'
                            ? '请管理员核对中央服务与插件的构建版本，并检查节点执行配置。'
                            : code === 'registration_field_invalid'
                              ? '展开诊断详情查看被拒绝的字段，请管理员核对节点配置后重试。'
                              : stage === 'registration'
                                ? '请在中央工作台确认此节点的状态，核对后重试。'
                                : stage === 'server'
                                  ? '请核对中央地址、服务状态和网络，再重新检查。'
                                  : code === 'credential_check_failed'
                                    ? '请确认中央服务正常，再重新检查。'
                                    : stage === 'credentials'
                                      ? '请核对中央管理员签发的节点 ID 和 Token。'
                                      : code === 'local_start_failed'
                                        ? '展开诊断详情，检查本机中央的运行包和数据目录。'
                                        : '';
        const states: Record<string, string> = {
            queued: '排队中',
            dispatched: '已分派',
            accepted: '已受理',
            executing: '执行中',
            recovery_required: '待核验',
        };
        const { feedbackId, status, controlsLocked, onOpenBlocker } = options;
        return h(
            'div',
            { className: 'dcr-connection-feedback' },
            stage === 'registration'
                ? renderCheckSteps([
                      ['服务器可访问', 'passed'],
                      ['节点凭据有效', 'passed'],
                      code === 'registration_incompatible'
                          ? compatibilityStep('incompatible')
                          : ['节点注册失败', 'failed'],
                  ])
                : null,
            stage === 'credentials'
                ? renderCheckSteps([
                      ['服务器可访问', 'passed'],
                      ['凭据验证失败', 'failed'],
                      compatibilityStep(problem.issue?.registrationCompatibility),
                  ])
                : null,
            h(
                'div',
                { className: 'dcr-banner err', role: 'alert', id: feedbackId },
                h('strong', null, problem.message),
                guidance ? h('p', null, guidance) : null,
            ),
            problem.issue?.blockers?.length
                ? h(
                      'ul',
                      { 'aria-label': '阻塞任务' },
                      ...problem.issue.blockers.map((blocker) =>
                          h(
                              'li',
                              { key: blocker.commandId },
                              h('strong', null, blocker.project || blocker.projectId || '项目未知'),
                              h(
                                  'div',
                                  null,
                                  [
                                      blocker.operation,
                                      blocker.state && states[blocker.state],
                                      blocker.commandId,
                                  ]
                                      .filter(Boolean)
                                      .join(' · '),
                              ),
                              blocker.detail ? h('p', null, blocker.detail) : null,
                              blocker.events
                                  ? h(
                                        'p',
                                        null,
                                        `${blocker.events.count} 条事件待中央确认（序号 ${blocker.events.first}${blocker.events.last === blocker.events.first ? '' : `–${blocker.events.last}`}）`,
                                    )
                                  : null,
                              status?.phase === 'ready' && blocker.projectId
                                  ? (() => {
                                        const blockerProjectId = blocker.projectId;
                                        return h(
                                            'button',
                                            {
                                                type: 'button',
                                                className: 'dcr-btn',
                                                disabled: controlsLocked,
                                                onClick: () =>
                                                    onOpenBlocker(
                                                        status.centralId,
                                                        blockerProjectId,
                                                        blocker.commandId,
                                                    ),
                                            },
                                            '查看原任务',
                                        );
                                    })()
                                  : null,
                          ),
                      ),
                  )
                : null,
        );
    };

    const renderDiagnostics = (
        diagnostics: string,
        copyNotice: string,
        onCopy: () => void,
    ): unknown =>
        diagnostics
            ? h(
                  'details',
                  { className: 'dcr-connection-diagnostics' },
                  h('summary', null, '诊断详情'),
                  h('pre', { className: 'dcr-log' }, diagnostics),
                  h(
                      'div',
                      { className: 'dcr-connection-actions' },
                      h(
                          'button',
                          { type: 'button', className: 'dcr-btn', onClick: onCopy },
                          '复制诊断',
                      ),
                      h('span', { role: 'status' }, copyNotice),
                  ),
              )
            : null;

    return { renderCheckSteps, renderFeedback, renderDiagnostics };
}
