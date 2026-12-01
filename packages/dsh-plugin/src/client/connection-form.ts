/** 中央连接配置表单与二次确认卡片子视图。 */

import { runtimeBytes } from './api.js';
import { compatibilityStep, type CheckStep } from './connection-feedback.js';
import type {
    ConnectionCheck,
    ConnectionDraft,
    ConnectionFailure,
    ConnectionStatus,
    ReactLike,
} from './types.js';

export interface ConnectionConfirmationsProps {
    confirmationPanel: { current: HTMLElement | null };
    downloadConfirmation: {
        source: NonNullable<ConnectionStatus['localRuntimeDownload']>;
        submit: () => void;
    } | null;
    forceConfirmation: string | null;
    deleteConfirmation: { centralId: string; name: string; stopCurrent: boolean } | null;
    onCancelDownload(): void;
    onConfirmForceStop(centralId: string): void;
    onCancelForceStop(): void;
    onConfirmDelete(centralId: string, stopCurrent: boolean): void;
    onCancelDelete(): void;
}

export interface ConnectionFormProps {
    status: ConnectionStatus | null;
    draft: ConnectionDraft;
    hasConnection: boolean;
    working: boolean;
    controlsLocked: boolean;
    disabled: boolean;
    unchanged: boolean;
    editing: boolean;
    pendingAction: string;
    applyLabel: string;
    localIdentity: string;
    localDownload: ConnectionStatus['localRuntimeDownload'];
    localUnavailable: boolean;
    savedCredentials: boolean;
    hasSelectedSaved: boolean;
    feedbackId: string;
    fieldError: 'centerUrl' | 'nodeId' | 'token' | undefined;
    visibleFailure: ConnectionFailure | null;
    formFailure: ConnectionFailure | null;
    check: ConnectionCheck | null;
    renderFeedback(problem: ConnectionFailure): unknown;
    renderCheckSteps(items: CheckStep[]): unknown;
    onEdit(change: Partial<ConnectionDraft>): void;
    onApply(): void;
    onTest(): void;
    onCancelEditing(): void;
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
                              { className: 'dcr-btn p', onClick: downloadConfirmation.submit },
                              '下载并启动',
                          ),
                          h('button', { className: 'dcr-btn', onClick: onCancelDownload }, '取消'),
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
                                  className: 'dcr-btn d',
                                  onClick: () => onConfirmForceStop(forceConfirmation),
                              },
                              '确认强制退出',
                          ),
                          h('button', { className: 'dcr-btn', onClick: onCancelForceStop }, '取消'),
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
                          `删除连接「${deleteConfirmation.name}」`,
                      ),
                      h(
                          'p',
                          null,
                          `${deleteConfirmation.stopCurrent ? '此操作会先停止插件连接。' : ''}本机保存的地址、名称和节点凭据将被移除。审核历史和项目绑定会保留。`,
                      ),
                      h(
                          'div',
                          { className: 'dcr-connection-actions' },
                          h(
                              'button',
                              {
                                  className: 'dcr-btn d',
                                  onClick: () =>
                                      onConfirmDelete(
                                          deleteConfirmation.centralId,
                                          deleteConfirmation.stopCurrent,
                                      ),
                              },
                              deleteConfirmation.stopCurrent ? '确认停止并删除' : '确认删除',
                          ),
                          h('button', { className: 'dcr-btn', onClick: onCancelDelete }, '取消'),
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
        hasConnection,
        working,
        controlsLocked,
        disabled,
        unchanged,
        editing,
        pendingAction,
        applyLabel,
        localIdentity,
        localDownload,
        localUnavailable,
        savedCredentials,
        hasSelectedSaved,
        feedbackId,
        fieldError,
        visibleFailure,
        formFailure,
        check,
        renderFeedback,
        renderCheckSteps,
        onEdit,
        onApply,
        onTest,
        onCancelEditing,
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
                    'aria-invalid': fieldError === key || undefined,
                    'aria-describedby': fieldError === key ? feedbackId : undefined,
                    value: draft[key] ?? '',
                    disabled: controlsLocked,
                    maxLength: key === 'label' ? 80 : undefined,
                    onChange: (event: { target: { value: string } }) =>
                        onEdit({ [key]: event.target.value }),
                }),
            );

        const modeOption = (
            mode: ConnectionDraft['mode'],
            label: string,
            description: string,
        ): unknown => {
            const id = `${feedbackId}-${mode}`;
            return h(
                'button',
                {
                    className: 'dcr-connection-mode',
                    'aria-label': label,
                    'aria-pressed': draft.mode === mode,
                    'aria-describedby': id,
                    disabled: controlsLocked,
                    onClick: () => onEdit({ mode }),
                },
                h('strong', null, label),
                h('span', { id, className: 'dcr-muted' }, description),
            );
        };

        return h(
            'section',
            { className: 'dcr-card dcr-connection-card', 'aria-busy': working },
            h('h2', null, hasConnection ? '修改配置' : '选择连接方式'),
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
                      savedCredentials
                          ? h(
                                'p',
                                { className: 'dcr-muted' },
                                'Token 留空时使用为此节点保存的凭据。',
                            )
                          : hasSelectedSaved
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
                      localIdentity
                          ? h(
                                'dl',
                                { className: 'dcr-connection-meta' },
                                h('dt', null, '本机审核身份'),
                                h('dd', null, localIdentity),
                            )
                          : h(
                                'div',
                                { className: 'dcr-connection-fields' },
                                field('审核身份', 'reviewIdentity'),
                            ),
                      localDownload
                          ? h('p', { className: 'dcr-muted' }, '首次启动需确认下载本机中央运行包。')
                          : localUnavailable
                            ? h(
                                  'p',
                                  { className: 'dcr-muted' },
                                  '此插件包未包含本机中央服务。请使用本机整合包，或连接已有中央。',
                              )
                            : null,
                  ),
            visibleFailure && (formFailure || !status?.configured)
                ? renderFeedback(visibleFailure)
                : null,
            check
                ? h(
                      'div',
                      { className: 'dcr-connection-feedback', role: 'status' },
                      renderCheckSteps([
                          ['服务器可访问', 'passed'],
                          check.authenticated
                              ? ['节点凭据有效', 'passed']
                              : ['节点凭据未验证', 'waiting'],
                          compatibilityStep(check.registrationCompatibility),
                      ]),
                      check.registrationCompatibility === 'incompatible'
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
                        className: 'dcr-btn p',
                        disabled:
                            disabled ||
                            (status?.phase === 'ready' && unchanged) ||
                            (draft.mode === 'local'
                                ? localUnavailable ||
                                  (!localIdentity && !draft.reviewIdentity.trim())
                                : !draft.centerUrl.trim() ||
                                  check?.registrationCompatibility === 'incompatible'),
                        onClick: onApply,
                    },
                    applyLabel,
                ),
                draft.mode === 'external'
                    ? h(
                          'button',
                          {
                              className: 'dcr-btn',
                              disabled: disabled || !draft.centerUrl.trim(),
                              onClick: onTest,
                          },
                          pendingAction === '/test' ? '正在检查…' : '检查连接',
                      )
                    : null,
                editing && status?.configured
                    ? h(
                          'button',
                          {
                              className: 'dcr-btn g',
                              disabled: controlsLocked,
                              onClick: onCancelEditing,
                          },
                          '取消修改',
                      )
                    : null,
            ),
        );
    };
}
