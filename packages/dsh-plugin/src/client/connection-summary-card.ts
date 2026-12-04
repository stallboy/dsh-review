/** 中央连接摘要与启动进度卡片子视图（从 connection-panel.ts 拆出）。 */

import { runtimeBytes } from './api.js';
import { RUNTIME_STAGE_LABELS } from './connection-feedback.js';
import type { DeleteConfirmationState } from './connection-form.js';
import type {
    ConnectionFailure,
    ConnectionStatus,
    ReactLike,
    RuntimeProgress,
    SavedConnection,
} from './types.js';

export interface ConnectionSummaryCardProps {
    status: ConnectionStatus;
    currentSaved?: SavedConnection;
    localIdentity: string;
    localDownload: ConnectionStatus['localRuntimeDownload'];
    localUnavailable: boolean;
    localStartLabel: string;
    centralSession: { generation: number; identity: string } | null;
    showForm: boolean;
    busy: boolean;
    disabled: boolean;
    pendingAction: string;
    visibleFailure: ConnectionFailure | null;
    formFailure: ConnectionFailure | null;
    forgetFailedCentralId: string | null;
    renderFeedback(problem: ConnectionFailure): unknown;
    onSelectTab(tab: 'projects' | 'central'): void;
    onOpenCentralHome(): void;
    onRestartSaved(): void;
    onEditConnection(): void;
    onStopConnection(): void;
    onRequestForceStop(centralId: string): void;
    onRequestDelete(target: DeleteConfirmationState): void;
}

export function createRuntimeProgressCard(
    React: ReactLike,
): (props: { progress?: RuntimeProgress | null; runningLocalStart: boolean }) => unknown {
    const h = React.createElement;
    return function RuntimeProgressCard({ progress, runningLocalStart }) {
        if (!progress && !runningLocalStart) return null;
        const showBytes =
            !progress?.error && progress?.received !== undefined && progress.total !== undefined;
        return h(
            'section',
            {
                className: 'dcr-card dcr-connection-card',
                'aria-label': '本机中央启动进度',
            },
            h(
                'h2',
                { role: 'status' },
                progress
                    ? `${progress.error ? '' : '正在'}${RUNTIME_STAGE_LABELS[progress.stage]}${progress.error ? '失败' : '…'}`
                    : '正在准备启动本机中央…',
            ),
            progress?.error
                ? null
                : h('progress', {
                      'aria-label': '运行包下载与启动进度',
                      ...(showBytes &&
                      progress?.received !== undefined &&
                      progress?.total !== undefined
                          ? { value: progress.received, max: progress.total }
                          : {}),
                  }),
            showBytes && progress?.received !== undefined && progress?.total !== undefined
                ? h(
                      'p',
                      null,
                      `已下载 ${runtimeBytes(progress.received, progress.total)} / ${runtimeBytes(progress.total, progress.total)}`,
                  )
                : null,
        );
    };
}

export function createConnectionSummaryCard(
    React: ReactLike,
): (props: ConnectionSummaryCardProps) => unknown {
    const h = React.createElement;
    return function ConnectionSummaryCard({
        status,
        currentSaved,
        localIdentity,
        localDownload,
        localUnavailable,
        localStartLabel,
        centralSession,
        showForm,
        busy,
        disabled,
        pendingAction,
        visibleFailure,
        formFailure,
        forgetFailedCentralId,
        renderFeedback,
        onSelectTab,
        onOpenCentralHome,
        onRestartSaved,
        onEditConnection,
        onStopConnection,
        onRequestForceStop,
        onRequestDelete,
    }: ConnectionSummaryCardProps) {
        const hasProjects = status.projects.some((project) => project.enabled);
        const canEnterWorkbench = status.staticManaged || status.phase === 'ready';
        const firstProject = status.phase === 'ready' && status.nodeOnline && !hasProjects;
        const canForceForgetCurrent =
            !status.staticManaged &&
            !showForm &&
            status.mode === 'external' &&
            forgetFailedCentralId === status.centralId;

        return h(
            'section',
            { className: 'dcr-card dcr-connection-card' },
            h(
                'h2',
                null,
                currentSaved?.label || (status.mode === 'local' ? '本机托管' : '已有中央'),
            ),
            h(
                'dl',
                { className: 'dcr-connection-meta' },
                h('dt', null, '中央地址'),
                h('dd', { className: 'dcr-mono' }, status.centerUrl || '等待中央启动'),
                h('dt', null, '节点 ID'),
                h('dd', { className: 'dcr-mono' }, status.nodeId || '未分配'),
                h('dt', null, '审核身份'),
                h(
                    'dd',
                    null,
                    status.mode === 'local'
                        ? localIdentity || status.reviewIdentity || '未设置'
                        : centralSession?.generation === status.generation
                          ? centralSession.identity
                          : '由中央工作台的登录账号决定',
                ),
            ),
            visibleFailure && !formFailure ? renderFeedback(visibleFailure) : null,
            status.localRuntimeUpdate
                ? h(
                      'p',
                      { className: 'dcr-banner info', role: 'status' },
                      `中央运行包有新版本 ${status.localRuntimeUpdate.latestVersion}，当前运行 ${status.localRuntimeUpdate.currentVersion}。`,
                  )
                : null,
            status.phase === 'ready' && !status.nodeOnline
                ? h(
                      'p',
                      { className: 'dcr-banner info', role: 'status' },
                      status.serverReachable === false
                          ? '无法确认中央服务可用。请检查服务和网络，再刷新连接状态。'
                          : '中央服务可访问，节点暂时离线。节点恢复后可继续执行评审。',
                  )
                : null,
            firstProject && !showForm
                ? h('p', { className: 'dcr-muted' }, '选择要接入中央评审的工作副本。')
                : null,
            h(
                'div',
                { className: 'dcr-connection-actions' },
                firstProject && !showForm
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn p',
                              onClick: () => onSelectTab('projects'),
                          },
                          '接入项目',
                      )
                    : null,
                canEnterWorkbench && !showForm
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: `dcr-btn${firstProject ? '' : ' p'}`,
                              onClick: () => onSelectTab('central'),
                          },
                          '进入中央工作台',
                      )
                    : null,
                status.phase === 'ready' && hasProjects && !showForm
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn',
                              onClick: () => onSelectTab('projects'),
                          },
                          '管理项目',
                      )
                    : null,
                !status.staticManaged && (status.phase === 'error' || status.phase === 'stopped')
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: `dcr-btn${showForm ? '' : ' p'}`,
                              disabled: disabled || (status.mode === 'local' && localUnavailable),
                              onClick: onRestartSaved,
                          },
                          busy &&
                              pendingAction === '/apply' &&
                              status.mode === 'local' &&
                              localDownload
                              ? localStartLabel
                              : status.phase === 'error'
                                ? '重试已保存连接'
                                : '启动已保存连接',
                      )
                    : null,
                !status.staticManaged &&
                    (!showForm || visibleFailure?.issue?.code === 'connection_busy') &&
                    canEnterWorkbench &&
                    (status.mode === 'external' ||
                        visibleFailure?.issue?.code === 'connection_busy')
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn',
                              onClick: onOpenCentralHome,
                          },
                          visibleFailure?.issue?.code === 'connection_busy'
                              ? '返回原中央处理任务'
                              : '前往工作台切换账号',
                      )
                    : null,
                !status.staticManaged && !showForm
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn',
                              disabled,
                              onClick: onEditConnection,
                          },
                          '修改连接',
                      )
                    : null,
                status.configured && !status.staticManaged && !showForm
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn d',
                              disabled: disabled || !status.enabled,
                              onClick: onStopConnection,
                          },
                          busy && (pendingAction === '/stop' || pendingAction === '/force-stop')
                              ? '正在停止…'
                              : '停止连接',
                      )
                    : null,
                status.enabled && !status.staticManaged && !showForm && visibleFailure?.stopFailed
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn d',
                              disabled,
                              onClick: () => onRequestForceStop(status.centralId),
                          },
                          '强制退出连接',
                      )
                    : null,
                !status.staticManaged && !showForm && status.mode === 'external'
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn d',
                              disabled,
                              onClick: () =>
                                  onRequestDelete({
                                      centralId: status.centralId,
                                      name: currentSaved?.label || status.centerUrl,
                                      stopCurrent: status.enabled,
                                  }),
                          },
                          '删除当前配置',
                      )
                    : null,
                canForceForgetCurrent
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn d',
                              disabled,
                              onClick: () =>
                                  onRequestDelete({
                                      centralId: status.centralId,
                                      name: currentSaved?.label || status.centerUrl,
                                      stopCurrent: status.enabled,
                                      force: true,
                                  }),
                          },
                          '强制删除当前配置',
                      )
                    : null,
            ),
        );
    };
}
