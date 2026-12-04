/** 插件评审面板顶层组合入口与错误边界。 */

import {
    createCentralWorkbenchFrame,
    createClientErrorReporter,
    type PanelTab,
} from './central-workbench-frame.js';
import { createConnectionFeedback } from './connection-feedback.js';
import {
    createConnectionConfirmations,
    createConnectionForm,
    type DeleteConfirmationState,
} from './connection-form.js';
import { createConnectionProjectsTab } from './connection-projects-tab.js';
import {
    createConnectionSummaryCard,
    createRuntimeProgressCard,
} from './connection-summary-card.js';
import { createNodeSettingsEditor } from './node-settings-card.js';
import { createSavedConnectionsCard } from './saved-connections-card.js';
import type { ConnectionFailure, NodeExecutionSettings, ReactLike } from './types.js';
import { createConnectionControllerHook } from './use-connection-controller.js';

const FEEDBACK_ID = 'dcr-connection-feedback';

export function createReviewPanel(React: ReactLike): () => unknown {
    const h = React.createElement;
    const { renderCheckSteps, renderFeedback, renderDiagnostics } = createConnectionFeedback(React);
    const ConnectionProjectsTab = createConnectionProjectsTab(React);
    const renderConnectionConfirmations = createConnectionConfirmations(React);
    const ConnectionForm = createConnectionForm(React);
    const NodeSettingsEditor = createNodeSettingsEditor(React);
    const CentralWorkbenchFrame = createCentralWorkbenchFrame(React);
    const RuntimeProgressCard = createRuntimeProgressCard(React);
    const ConnectionSummaryCard = createConnectionSummaryCard(React);
    const SavedConnectionsCard = createSavedConnectionsCard(React);
    const useConnectionController = createConnectionControllerHook(React);

    // 共享实例级 token 引用给错误边界与 iframe 上报器（每个面板实例独立，不污染模块全局）。
    const controlTokenRef = { current: '' };
    const reportClientError = createClientErrorReporter(() => controlTokenRef.current);

    function ReviewPanelInner() {
        const ctrl = useConnectionController(controlTokenRef);
        const { state, patch } = ctrl;
        const { tab, status, draft } = state;

        const feedback = (problem: ConnectionFailure): unknown =>
            renderFeedback(problem, {
                feedbackId: FEEDBACK_ID,
                status,
                controlsLocked: ctrl.controlsLocked,
                onOpenBlocker: (centralId, projectId, commandId) => {
                    patch({ frameProject: { centralId, projectId, commandId }, tab: 'central' });
                },
            });

        const diagnosticDetails = renderDiagnostics(ctrl.diagnostics, state.copyNotice, () => {
            void ctrl.copyDiagnostics();
        });

        const projectRegistrationFailure =
            tab === 'projects' && ctrl.visibleFailure?.issue?.stage === 'registration'
                ? ctrl.visibleFailure
                : null;

        let content: unknown = null;
        if (tab === 'projects') {
            content = h(ConnectionProjectsTab, {
                status,
                disabled: ctrl.disabled,
                registrationFailure: projectRegistrationFailure,
                renderFeedback: feedback,
                diagnosticDetails,
                onAddCandidate: (candidateId: string) => {
                    void ctrl.write('/projects', { candidateId, enabled: true });
                },
                onToggleProject: (workspaceId: string, enabled: boolean) => {
                    void ctrl.write('/projects', { workspaceId, enabled });
                },
                onOpenProject: ctrl.openProject,
                onSaveWorkspaceSettings: (
                    workspaceId: string,
                    settings: Partial<NodeExecutionSettings> | null,
                ) => ctrl.write('/settings', { scope: 'workspace', workspaceId, settings }),
            });
        } else if (tab === 'connection') {
            content = h(
                'div',
                { className: 'dcr-body' },
                h(
                    'div',
                    { className: 'dcr-wrap dcr-connection' },
                    h(
                        'header',
                        { className: 'dcr-connection-head' },
                        h('h1', null, '中央连接'),
                        h(
                            'span',
                            {
                                'aria-live': 'polite',
                                className: `dcr-chip ${!ctrl.starting && status?.nodeOnline ? 'approved' : !ctrl.starting && status?.phase === 'error' ? 'rejected' : 'pending'}`,
                            },
                            ctrl.phaseTitle,
                        ),
                    ),
                    ...renderConnectionConfirmations({
                        confirmationPanel: ctrl.confirmationPanel,
                        downloadConfirmation: state.downloadConfirmation,
                        forceConfirmation: state.forceConfirmation,
                        deleteConfirmation: state.deleteConfirmation,
                        onCancelDownload: () => {
                            patch({
                                downloadConfirmation: null,
                                downloadNotice: '已取消，未开始下载。',
                            });
                        },
                        onConfirmForceStop: (centralId: string) => {
                            patch({ forceConfirmation: null });
                            void ctrl.write('/force-stop', { confirm: true, centralId });
                        },
                        onCancelForceStop: () => patch({ forceConfirmation: null }),
                        onConfirmDelete: (
                            centralId: string,
                            stopCurrent: boolean,
                            force?: boolean,
                        ) => {
                            patch({ deleteConfirmation: null });
                            void ctrl.write('/forget', {
                                centralId,
                                stopCurrent,
                                ...(force ? { force: true } : {}),
                            });
                        },
                        onCancelDelete: () => patch({ deleteConfirmation: null }),
                    }),
                    state.downloadNotice
                        ? h(
                              'p',
                              { className: 'dcr-banner info', role: 'status' },
                              state.downloadNotice,
                          )
                        : null,
                    h(RuntimeProgressCard, {
                        progress: ctrl.progress,
                        runningLocalStart: state.runningLocalStart,
                    }),
                    status && (ctrl.hasConnection || status.staticManaged)
                        ? h(ConnectionSummaryCard, {
                              status,
                              currentSaved: ctrl.currentSaved,
                              localIdentity: ctrl.localIdentity,
                              localDownload: ctrl.localDownload,
                              localUnavailable: ctrl.localUnavailable,
                              localStartLabel: ctrl.localStartLabel,
                              centralSession: state.centralSession,
                              showForm: ctrl.showForm,
                              busy: state.busy,
                              disabled: ctrl.disabled,
                              pendingAction: state.pendingAction,
                              visibleFailure: ctrl.visibleFailure,
                              formFailure: ctrl.formFailure,
                              forgetFailedCentralId: state.forgetFailedCentralId,
                              renderFeedback: feedback,
                              onSelectTab: (nextTab: PanelTab) => patch({ tab: nextTab }),
                              onOpenCentralHome: () =>
                                  patch({ frameProject: null, tab: 'central' }),
                              onRestartSaved: () =>
                                  ctrl.startConnection({
                                      mode: status.mode,
                                      reviewIdentity: status.reviewIdentity,
                                      ...(status.mode === 'external'
                                          ? {
                                                centerUrl: status.centerUrl,
                                                nodeId: status.nodeId,
                                                expectedCentralId: status.centralId || undefined,
                                            }
                                          : {}),
                                  }),
                              onEditConnection: ctrl.editConnection,
                              onStopConnection: () => {
                                  void ctrl.write('/stop', {});
                              },
                              onRequestForceStop: (centralId: string) =>
                                  patch({ forceConfirmation: centralId }),
                              onRequestDelete: (target: DeleteConfirmationState) =>
                                  patch({ deleteConfirmation: target }),
                          })
                        : ctrl.visibleFailure && !ctrl.showForm
                          ? feedback(ctrl.visibleFailure)
                          : null,
                    status?.configured && !status.staticManaged && !ctrl.showForm
                        ? h(SavedConnectionsCard, {
                              status,
                              localIdentity: ctrl.localIdentity,
                              localUnavailable: ctrl.localUnavailable,
                              disabled: ctrl.disabled,
                              forgetFailedCentralId: state.forgetFailedCentralId,
                              onSwitchSaved: (centralId: string) => {
                                  void ctrl.write('/apply', { savedCentralId: centralId });
                              },
                              onEditSaved: ctrl.editSavedConnection,
                              onRequestDelete: (target: DeleteConfirmationState) =>
                                  patch({ deleteConfirmation: target }),
                              onSwitchLocal: () =>
                                  ctrl.startConnection({
                                      mode: 'local',
                                      reviewIdentity: ctrl.localIdentity,
                                  }),
                          })
                        : null,
                    ctrl.showForm
                        ? h(ConnectionForm, {
                              status,
                              draft,
                              flags: {
                                  hasConnection: ctrl.hasConnection,
                                  working: ctrl.working,
                                  controlsLocked: ctrl.controlsLocked,
                                  disabled: ctrl.disabled,
                                  unchanged: ctrl.unchanged,
                                  editing: state.editing,
                                  pendingAction: state.pendingAction,
                                  applyLabel: ctrl.applyLabel,
                                  savedCredentials: ctrl.savedCredentials,
                                  hasSelectedSaved: Boolean(ctrl.selectedSaved),
                              },
                              local: {
                                  identity: ctrl.localIdentity,
                                  download: ctrl.localDownload,
                                  unavailable: ctrl.localUnavailable,
                              },
                              feedback: {
                                  feedbackId: FEEDBACK_ID,
                                  fieldError: ctrl.fieldError,
                                  visibleFailure: ctrl.visibleFailure,
                                  formFailure: ctrl.formFailure,
                                  check: state.check,
                                  renderFeedback: feedback,
                                  renderCheckSteps,
                              },
                              actions: {
                                  onEdit: ctrl.edit,
                                  onApply: ctrl.apply,
                                  onTest: () => {
                                      void ctrl.write('/test', ctrl.credentials, true);
                                  },
                                  onCancelEditing: ctrl.cancelEditing,
                              },
                          })
                        : null,
                    status?.configured &&
                        !status.staticManaged &&
                        !ctrl.showForm &&
                        status.executionSettings
                        ? h(
                              'section',
                              { className: 'dcr-card dcr-connection-card' },
                              h(
                                  'div',
                                  { className: 'dcr-row' },
                                  h('h2', { className: 'dcr-grow' }, '节点执行配置'),
                                  h(
                                      'button',
                                      {
                                          type: 'button',
                                          className: 'dcr-btn',
                                          disabled: ctrl.disabled,
                                          onClick: () =>
                                              patch({ showNodeSettings: !state.showNodeSettings }),
                                      },
                                      state.showNodeSettings ? '收起配置' : '展开配置',
                                  ),
                              ),
                              h(
                                  'p',
                                  { className: 'dcr-muted' },
                                  `Runner: ${status.executionSettings.runner} · 外部执行器: ${status.executionSettings.stageExecutors.join(', ') || '仅本 Harness 子代理'} · 门禁超时: ${String(Math.round(status.executionSettings.gateTimeoutMs / 1000))}s`,
                              ),
                              state.showNodeSettings
                                  ? h(NodeSettingsEditor, {
                                        idPrefix: 'dcr-node-default',
                                        title: '节点默认执行参数',
                                        description:
                                            '保存在本机节点配置（connection.json），应用于所有未单独覆盖的工作副本；修改后自动向中央更新执行配置哈希。',
                                        value: status.executionSettings,
                                        disabled: ctrl.disabled,
                                        onSave: (next: NodeExecutionSettings) =>
                                            ctrl.write('/settings', {
                                                scope: 'node',
                                                settings: next,
                                            }),
                                    })
                                  : null,
                          )
                        : null,
                    diagnosticDetails,
                ),
            );
        }

        return h(
            'div',
            { className: 'dcr dcr-workbench' },
            h(
                'nav',
                { className: 'dcr-central-nav', 'aria-label': '评审入口' },
                ...(
                    [
                        ['connection', '中央连接'],
                        ['projects', '项目接入'],
                        ['central', '中央工作台'],
                    ] as ReadonlyArray<readonly [PanelTab, string]>
                ).map(([key, label]) =>
                    h(
                        'button',
                        {
                            type: 'button',
                            className: 'dcr-btn',
                            key,
                            'aria-selected': tab === key,
                            onClick: () => {
                                patch({
                                    ...(key === 'central' ? { frameProject: null } : {}),
                                    tab: key,
                                });
                            },
                        },
                        label,
                    ),
                ),
                h('span', { className: 'dcr-grow' }),
                h(
                    'button',
                    {
                        type: 'button',
                        className: 'dcr-btn g',
                        disabled: state.busy,
                        onClick: () => {
                            void ctrl.refresh();
                            if (tab === 'projects') void ctrl.refreshCandidates();
                        },
                    },
                    '刷新连接',
                ),
            ),
            tab !== 'connection' && ctrl.visibleFailure && !projectRegistrationFailure
                ? h(
                      'div',
                      { className: 'dcr-banner err', role: 'alert' },
                      ctrl.visibleFailure.message,
                  )
                : null,
            status?.staticManaged
                ? h(
                      'div',
                      { className: 'dcr-banner info', role: 'status' },
                      '当前节点处于静态托管模式（managed-node.json）。如需改为桌面交互连接，请先在原中央处理未决任务，停用静态托管配置并重启插件。',
                  )
                : null,
            h(CentralWorkbenchFrame, {
                tab,
                status,
                starting: ctrl.starting,
                frameProject: state.frameProject,
                initialPersisted: ctrl.initialPersisted,
                reportClientError,
            }),
            content,
        );
    }

    return wrapWithPanelErrorBoundary(React, ReviewPanelInner, reportClientError);
}

function wrapWithPanelErrorBoundary(
    React: ReactLike,
    Inner: () => unknown,
    reportClientError: ReturnType<typeof createClientErrorReporter>,
): () => unknown {
    const h = React.createElement;
    if (typeof React.Component !== 'function') {
        return Inner;
    }

    interface BoundaryState {
        error: string | null;
    }
    class PanelErrorBoundary extends React.Component<Record<string, unknown>, BoundaryState> {
        override state: BoundaryState = { error: null };

        static getDerivedStateFromError(error: unknown): BoundaryState {
            return { error: error instanceof Error ? error.message : String(error) };
        }

        componentDidCatch(error: unknown, info?: { componentStack?: string }): void {
            const msg = error instanceof Error ? error.message : String(error);
            const stack = [error instanceof Error ? error.stack : '', info?.componentStack ?? '']
                .filter(Boolean)
                .join('\n');
            console.error('[dsh-code-review] 评审面板渲染异常:', error, info);
            reportClientError({
                source: 'plugin-panel',
                message: msg,
                ...(stack ? { stack } : {}),
            });
        }

        override render(): unknown {
            if (this.state.error) {
                return h(
                    'div',
                    { className: 'dcr dcr-workbench' },
                    h(
                        'div',
                        { className: 'dcr-body' },
                        h(
                            'section',
                            { className: 'dcr-card dcr-connection-card', role: 'alert' },
                            h('h2', null, '评审面板渲染出现异常'),
                            h(
                                'p',
                                { className: 'dcr-banner err' },
                                `错误信息：${this.state.error}（已尝试写入 plugin-debug.log）`,
                            ),
                            h(
                                'div',
                                { className: 'dcr-connection-actions' },
                                h(
                                    'button',
                                    {
                                        type: 'button',
                                        className: 'dcr-btn p',
                                        onClick: () => this.setState({ error: null }),
                                    },
                                    '重试加载面板',
                                ),
                            ),
                        ),
                    ),
                );
            }
            return h(Inner);
        }
    }

    return function ReviewPanel() {
        return h(PanelErrorBoundary);
    };
}
