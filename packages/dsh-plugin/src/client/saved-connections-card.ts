/** 已保存中央连接列表与切换管理卡片子视图（含 forget 强制删除触发入口）。 */

import type { DeleteConfirmationState } from './connection-form.js';
import type { ConnectionStatus, ReactLike, SavedConnection } from './types.js';

export interface SavedConnectionsCardProps {
    status: ConnectionStatus;
    localIdentity: string;
    localUnavailable: boolean;
    disabled: boolean;
    forgetFailedCentralId: string | null;
    onSwitchSaved(centralId: string): void;
    onEditSaved(connection?: SavedConnection): void;
    onRequestDelete(target: DeleteConfirmationState): void;
    onSwitchLocal(): void;
}

export function createSavedConnectionsCard(
    React: ReactLike,
): (props: SavedConnectionsCardProps) => unknown {
    const h = React.createElement;
    return function SavedConnectionsCard({
        status,
        localIdentity,
        localUnavailable,
        disabled,
        forgetFailedCentralId,
        onSwitchSaved,
        onEditSaved,
        onRequestDelete,
        onSwitchLocal,
    }: SavedConnectionsCardProps) {
        const others = (status.savedConnections ?? []).filter(
            (connection) => connection.centralId !== status.centralId,
        );

        return h(
            'section',
            { className: 'dcr-card dcr-connection-card' },
            h('h2', null, '管理连接'),
            ...others.map((connection) =>
                h(
                    'div',
                    {
                        className: 'dcr-saved-connection',
                        key: connection.centralId,
                    },
                    h(
                        'div',
                        null,
                        h('strong', null, connection.label || '已有中央'),
                        h('small', { className: 'dcr-muted' }, connection.centerUrl),
                    ),
                    h(
                        'div',
                        { className: 'dcr-connection-actions' },
                        h(
                            'button',
                            {
                                type: 'button',
                                className: 'dcr-btn p',
                                'aria-label': `切换到 ${connection.label || connection.centerUrl}`,
                                disabled,
                                onClick: () => onSwitchSaved(connection.centralId),
                            },
                            '切换',
                        ),
                        h(
                            'button',
                            {
                                type: 'button',
                                className: 'dcr-btn',
                                'aria-label': `编辑连接 ${connection.label || connection.centerUrl}`,
                                disabled,
                                onClick: () => onEditSaved(connection),
                            },
                            '编辑',
                        ),
                        h(
                            'button',
                            {
                                type: 'button',
                                className: 'dcr-btn d',
                                'aria-label': `删除连接 ${connection.label || connection.centerUrl}`,
                                disabled,
                                onClick: () =>
                                    onRequestDelete({
                                        centralId: connection.centralId,
                                        name: connection.label || connection.centerUrl,
                                        stopCurrent: false,
                                    }),
                            },
                            '删除',
                        ),
                        forgetFailedCentralId === connection.centralId
                            ? h(
                                  'button',
                                  {
                                      type: 'button',
                                      className: 'dcr-btn d',
                                      'aria-label': `强制删除连接 ${connection.label || connection.centerUrl}`,
                                      disabled,
                                      onClick: () =>
                                          onRequestDelete({
                                              centralId: connection.centralId,
                                              name: connection.label || connection.centerUrl,
                                              stopCurrent: false,
                                              force: true,
                                          }),
                                  },
                                  '强制删除',
                              )
                            : null,
                    ),
                ),
            ),
            status.mode !== 'local' && localIdentity
                ? h(
                      'div',
                      { className: 'dcr-saved-connection' },
                      h(
                          'div',
                          null,
                          h('strong', null, '本机托管'),
                          h('small', { className: 'dcr-muted' }, localIdentity),
                      ),
                      h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn p',
                              'aria-label': '切换到本机托管',
                              disabled: disabled || localUnavailable,
                              onClick: onSwitchLocal,
                          },
                          '切换',
                      ),
                  )
                : null,
            h(
                'div',
                { className: 'dcr-connection-actions' },
                h(
                    'button',
                    {
                        type: 'button',
                        className: 'dcr-btn',
                        disabled,
                        onClick: () => onEditSaved(),
                    },
                    '添加连接',
                ),
            ),
        );
    };
}
