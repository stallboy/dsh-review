/** 中央连接配置表单与二次确认卡片子视图（分组 Props）。 */

import { runtimeBytes } from './api.js';
import { compatibilityStep, type CheckStep } from './connection-feedback.js';
import type {
    ConnectionCheck,
    ConnectionDraft,
    ConnectionFailure,
    ConnectionStatus,
    ReactLike,
} from './types.js';

export interface DeleteConfirmationState {
    centralId: string;
    name: string;
    stopCurrent: boolean;
    force?: boolean;
}

export interface ConnectionConfirmationsProps {
    confirmationPanel: { current: HTMLElement | null };
    downloadConfirmation: {
        source: NonNullable<ConnectionStatus['localRuntimeDownload']>;
        submit: () => void;
    } | null;
    forceConfirmation: string | null;
    deleteConfirmation: DeleteConfirmationState | null;
    onCancelDownload(): void;
    onConfirmForceStop(centralId: string): void;
    onCancelForceStop(): void;
    onConfirmDelete(centralId: string, stopCurrent: boolean, force?: boolean): void;
    onCancelDelete(): void;
}

export interface ConnectionFormProps {
    status: ConnectionStatus | null;
    draft: ConnectionDraft;
    flags: {
        hasConnection: boolean;
        working: boolean;
        controlsLocked: boolean;
        disabled: boolean;
        unchanged: boolean;
        editing: boolean;
        pendingAction: string;
        applyLabel: string;
        savedCredentials: boolean;
        hasSelectedSaved: boolean;
    };
    local: {
        identity: string;
        download: ConnectionStatus['localRuntimeDownload'];
        unavailable: boolean;
    };
    feedback: {
        feedbackId: string;
        fieldError: 'centerUrl' | 'nodeId' | 'token' | undefined;
        visibleFailure: ConnectionFailure | null;
        formFailure: ConnectionFailure | null;
        check: ConnectionCheck | null;
        renderFeedback(problem: ConnectionFailure): unknown;
        renderCheckSteps(items: CheckStep[]): unknown;
    };
    actions: {
        onEdit(change: Partial<ConnectionDraft>): void;
        onApply(): void;
        onTest(): void;
        onCancelEditing(): void;
    };
}

export function createConnectionConfirmations(
    React: ReactLike,
): (props: ConnectionConfirmationsProps) => unknown[] {
    const h = React.createElement;
    return function renderConnectionConfirmations({
        confirmationPanel,
        downloadConfirmation,
        forceConfirmation,
        deleteConfirmation,
        onCancelDownload,
        onConfirmForceStop,
        onCancelForceStop,
        onConfirmDelete,
        onCancelDelete,
    }: ConnectionConfirmationsProps): unknown[] {
        return [
            downloadConfirmation
                ? h(
                      'section',
                      {
                          key: 'download-confirm',
                          className: 'dcr-card dcr-connection-card',
                          ref: confirmationPanel,
                          tabIndex: -1,
                          'aria-labelledby': 'dcr-download-title',
                      },
                      h('h2', { id: 'dcr-download-title' }, '下载本机中央运行包'),
                      h(
                          'p',
                          null,
                          `版本 ${downloadConfirmation.source.version} · ${runtimeBytes(downloadConfirmation.source.size, downloadConfirmation.source.size)}`,
                      ),
                      h('p', { className: 'dcr-muted dcr-mono' }, downloadConfirmation.source.url),
                      h(
                          'div',
                          { className: 'dcr-connection-actions' },
                          h(
                              'button',
                              {
                                  type: 'button',
                                  className: 'dcr-btn p',
                                  onClick: downloadConfirmation.submit,
                              },
                              '下载并启动',
                          ),
                          h(
                              'button',
                              { type: 'button', className: 'dcr-btn', onClick: onCancelDownload },
                              '取消',
                          ),
                      ),
                  )
                : null,
            forceConfirmation
                ? h(
                      'section',
                      {
                          key: 'force-confirm',
                          className: 'dcr-card dcr-connection-card',
                          ref: confirmationPanel,
                          tabIndex: -1,
                          'aria-labelledby': 'dcr-force-stop-title',
                      },
                      h('h2', { id: 'dcr-force-stop-title' }, '强制退出当前连接'),
                      h(
                          'p',
                          null,
                          '本机节点将停止。未决任务、执行记录和待确认事件会保留，再次接入原中央后继续核验或补报。已启动的 DSH 会话或外部工具可能继续运行，恢复前须确认它们已经停止。',
                      ),
                      h(
                          'div',
                          { className: 'dcr-connection-actions' },
                          h(
                              'button',
                              {
                                  type: 'button',
                                  className: 'dcr-btn d',
                                  onClick: () => onConfirmForceStop(forceConfirmation),
                              },
                              '确认强制退出',
                          ),
                          h(
                              'button',
                              { type: 'button', className: 'dcr-btn', onClick: onCancelForceStop },
                              '取消',
                          ),
                      ),
                  )
                : null,
            deleteConfirmation
                ? h(
                      'section',
                      {
                          key: 'delete-confirm',
                          className: 'dcr-card dcr-connection-card',
                          ref: confirmationPanel,
                          tabIndex: -1,
                          'aria-labelledby': 'dcr-delete-connection-title',
                      },
                      h(
                          'h2',
                          { id: 'dcr-delete-connection-title' },
                          `${deleteConfirmation.force ? '强制删除连接' : '删除连接'}「${deleteConfirmation.name}」`,
                      ),
                      h(
                          'p',
                          null,
                          deleteConfirmation.force
                              ? '原中央暂不可达或常规核验失败。强制删除会跳过远端核验并移除本机保存的地址、名称与节点凭据，仅在确认原中央已下线或无未决任务时使用。'
                              : `${deleteConfirmation.stopCurrent ? '此操作会先停止插件连接。' : ''}本机保存的地址、名称和节点凭据将被移除。审核历史和项目绑定会保留。`,
                      ),
                      h(
                          'div',
                          { className: 'dcr-connection-actions' },
                          h(
                              'button',
                              {
                                  type: 'button',
                                  className: 'dcr-btn d',
                                  onClick: () =>
                                      onConfirmDelete(
                                          deleteConfirmation.centralId,
                                          deleteConfirmation.stopCurrent,
                                          deleteConfirmation.force,
                                      ),
                              },
                              deleteConfirmation.force
                                  ? '确认强制删除'
                                  : deleteConfirmation.stopCurrent
                                    ? '确认停止并删除'
                                    : '确认删除',
                          ),
                          h(
                              'button',
                              { type: 'button', className: 'dcr-btn', onClick: onCancelDelete },
                              '取消',
                          ),
                      ),
                  )
                : null,
        ];
    };
}

export function createConnectionForm(React: ReactLike): (props: ConnectionFormProps) => unknown {
    const h = React.createElement;
    return function ConnectionForm({
        status,
        draft,
        flags,
        local,
        feedback,
        actions,
    }: ConnectionFormProps) {
        const field = (
            label: string,
            key: 'centerUrl' | 'nodeId' | 'token' | 'reviewIdentity' | 'label',
        ): unknown =>
            h(
                'label',
                { className: 'dcr-field' },
                h('span', null, label),
                h('input', {
                    className: 'dcr-input',
                    'aria-label': label,
                    type: key === 'token' ? 'password' : 'text',
                    autoComplete: key === 'token' ? 'new-password' : 'off',
                    inputMode: key === 'centerUrl' ? 'url' : undefined,
                    placeholder: key === 'centerUrl' ? 'https://review.example.com' : undefined,
                    'aria-invalid': feedback.fieldError === key || undefined,
                    'aria-describedby':
                        feedback.fieldError === key ? feedback.feedbackId : undefined,
                    value: draft[key] ?? '',
                    disabled: flags.controlsLocked,
                    maxLength: key === 'label' ? 80 : undefined,
                    onChange: (event: { target: { value: string } }) =>
                        actions.onEdit({ [key]: event.target.value }),
                }),
            );

        const modeOption = (
            mode: ConnectionDraft['mode'],
            label: string,
            description: string,
        ): unknown => {
            const id = `${feedback.feedbackId}-${mode}`;
            return h(
                'button',
                {
                    type: 'button',
                    className: 'dcr-connection-mode',
                    'aria-label': label,
                    'aria-pressed': draft.mode === mode,
                    'aria-describedby': id,
                    disabled: flags.controlsLocked,
                    onClick: () => actions.onEdit({ mode }),
                },
                h('strong', null, label),
                h('span', { id, className: 'dcr-muted' }, description),
            );
        };

        return h(
            'section',
            { className: 'dcr-card dcr-connection-card', 'aria-busy': flags.working },
            h('h2', null, flags.hasConnection ? '修改配置' : '选择连接方式'),
            h(
                'div',
                { className: 'dcr-connection-modes', role: 'group', 'aria-label': '连接方式' },
                modeOption('local', '本机托管', '由插件在这台机器上启动中央服务。'),
                modeOption('external', '连接已有中央', '使用管理员提供的地址和节点凭据。'),
            ),
            draft.mode === 'external'
                ? h(
                      'div',
                      { className: 'dcr-connection-section' },
                      h(
                          'div',
                          { className: 'dcr-connection-fields' },
                          field('中央地址', 'centerUrl'),
                          field('节点 ID', 'nodeId'),
                          field('节点 Token', 'token'),
                          field('连接名称（可选）', 'label'),
                      ),
                      flags.savedCredentials
                          ? h(
                                'p',
                                { className: 'dcr-muted' },
                                'Token 留空时使用为此节点保存的凭据。',
                            )
                          : flags.hasSelectedSaved
                            ? h(
                                  'p',
                                  { className: 'dcr-muted' },
                                  '修改地址时，请填写节点 Token 以核验原中央。',
                              )
                            : null,
                  )
                : h(
                      'div',
                      { className: 'dcr-connection-section' },
                      local.identity
                          ? h(
                                'dl',
                                { className: 'dcr-connection-meta' },
                                h('dt', null, '本机审核身份'),
                                h('dd', null, local.identity),
                            )
                          : h(
                                'div',
                                { className: 'dcr-connection-fields' },
                                field('审核身份', 'reviewIdentity'),
                            ),
                      local.download
                          ? h('p', { className: 'dcr-muted' }, '首次启动需确认下载本机中央运行包。')
                          : local.unavailable
                            ? h(
                                  'p',
                                  { className: 'dcr-muted' },
                                  '此插件包未包含本机中央服务。请使用本机整合包，或连接已有中央。',
                              )
                            : null,
                  ),
            feedback.visibleFailure && (feedback.formFailure || !status?.configured)
                ? feedback.renderFeedback(feedback.visibleFailure)
                : null,
            feedback.check
                ? h(
                      'div',
                      { className: 'dcr-connection-feedback', role: 'status' },
                      feedback.renderCheckSteps([
                          ['服务器可访问', 'passed'],
                          feedback.check.authenticated
                              ? ['节点凭据有效', 'passed']
                              : ['节点凭据未验证', 'waiting'],
                          compatibilityStep(feedback.check.registrationCompatibility),
                      ]),
                      feedback.check.registrationCompatibility === 'incompatible'
                          ? h(
                                'p',
                                { className: 'dcr-banner warn' },
                                '请管理员升级中央服务，再重新检查。',
                            )
                          : null,
                  )
                : null,
            h(
                'div',
                { className: 'dcr-connection-actions' },
                h(
                    'button',
                    {
                        type: 'button',
                        className: 'dcr-btn p',
                        disabled:
                            flags.disabled ||
                            (status?.phase === 'ready' && flags.unchanged) ||
                            (draft.mode === 'local'
                                ? local.unavailable ||
                                  (!local.identity && !draft.reviewIdentity.trim())
                                : !draft.centerUrl.trim() ||
                                  feedback.check?.registrationCompatibility === 'incompatible'),
                        onClick: actions.onApply,
                    },
                    flags.applyLabel,
                ),
                draft.mode === 'external'
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn',
                              disabled: flags.disabled || !draft.centerUrl.trim(),
                              onClick: actions.onTest,
                          },
                          flags.pendingAction === '/test' ? '正在检查…' : '检查连接',
                      )
                    : null,
                flags.editing && status?.configured
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn g',
                              disabled: flags.controlsLocked,
                              onClick: actions.onCancelEditing,
                          },
                          '取消修改',
                      )
                    : null,
            ),
        );
    };
}
