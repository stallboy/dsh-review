/** 中央连接面板「项目接入」Tab 子视图（含单工作副本本地执行配置覆盖）。 */

import { createNodeSettingsEditor } from './node-settings-card.js';
import type {
    ConnectionFailure,
    ConnectionStatus,
    NodeExecutionSettings,
    ReactLike,
} from './types.js';

export interface ConnectionProjectsTabProps {
    status: ConnectionStatus | null;
    disabled: boolean;
    registrationFailure: ConnectionFailure | null;
    renderFeedback(problem: ConnectionFailure): unknown;
    diagnosticDetails: unknown;
    onAddCandidate(candidateId: string): void;
    onToggleProject(workspaceId: string, enabled: boolean): void;
    onOpenProject(projectId: string, event: { preventDefault(): void }): void;
    onSaveWorkspaceSettings(
        workspaceId: string,
        settings: Partial<NodeExecutionSettings> | null,
    ): Promise<boolean>;
}

/** Windows 盘符路径忽略大小写与反斜杠差异，POSIX 路径保持精确区分。 */
function normalizeWorkspaceRootKey(raw: string): string {
    const unified = raw.trim().replaceAll('\\', '/').replace(/\/+$/, '');
    return /^[a-zA-Z]:(?:\/|$)/.test(unified) ? unified.toLowerCase() : unified;
}

export function createConnectionProjectsTab(
    React: ReactLike,
): (props: ConnectionProjectsTabProps) => unknown {
    const h = React.createElement;
    const { useState } = React;
    const NodeSettingsEditor = createNodeSettingsEditor(React);

    return function ConnectionProjectsTab({
        status,
        disabled,
        registrationFailure,
        renderFeedback,
        diagnosticDetails,
        onAddCandidate,
        onToggleProject,
        onOpenProject,
        onSaveWorkspaceSettings,
    }: ConnectionProjectsTabProps) {
        const [expandedSettings, setExpandedSettings] = useState<string | null>(null);

        return h(
            'div',
            { className: 'dcr-body' },
            h(
                'div',
                { className: 'dcr-wrap' },
                registrationFailure
                    ? h(
                          'section',
                          { className: 'dcr-card dcr-connection-card' },
                          renderFeedback(registrationFailure),
                          diagnosticDetails,
                      )
                    : null,
                h(
                    'div',
                    { className: 'dcr-card' },
                    h('h2', null, '选择接入项目'),
                    h(
                        'p',
                        { className: 'dcr-muted' },
                        '按工作副本目录独立接入；接入后不会自动发起审查。',
                    ),
                ),
                ...(status?.candidates ?? []).map((candidate) => {
                    const candidateKey = normalizeWorkspaceRootKey(candidate.root);
                    const project = status?.projects.find(
                        (value) => normalizeWorkspaceRootKey(value.root) === candidateKey,
                    );
                    return h(
                        'section',
                        { className: 'dcr-card', key: candidate.id },
                        h('strong', null, candidate.label),
                        h('p', { className: 'dcr-mono dcr-central-path' }, candidate.root),
                        h(
                            'p',
                            { className: 'dcr-muted' },
                            `${candidate.vcsType?.toUpperCase() ?? '未识别 VCS'} · ${candidate.target ?? '目标未确定'}`,
                        ),
                        candidate.error
                            ? h('div', { className: 'dcr-banner err' }, candidate.error)
                            : null,
                        project
                            ? h(
                                  'span',
                                  { className: 'dcr-chip' },
                                  project.enabled ? '已接入' : '已停用',
                              )
                            : h(
                                  'button',
                                  {
                                      type: 'button',
                                      className: 'dcr-btn p',
                                      disabled:
                                          disabled ||
                                          Boolean(candidate.error) ||
                                          status?.phase !== 'ready',
                                      onClick: () => onAddCandidate(candidate.id),
                                  },
                                  '接入项目',
                              ),
                    );
                }),
                !status?.candidates.length
                    ? h(
                          'div',
                          { className: 'dcr-empty' },
                          '未发现可接入的工作副本。请将仓库目录添加到 DSH 工作区后刷新。',
                      )
                    : null,
                h('h2', null, '已保存的项目'),
                ...(status?.projects ?? []).map((project) => {
                    const hasOverride = Boolean(
                        project.settings && Object.keys(project.settings).length > 0,
                    );
                    const editingThis = expandedSettings === project.workspaceId;
                    const effective = project.effectiveSettings ?? status?.executionSettings;
                    const projectId = project.projectId;
                    return h(
                        'section',
                        { className: 'dcr-card', key: project.workspaceId },
                        h(
                            'div',
                            { className: 'dcr-row' },
                            h('strong', { className: 'dcr-grow' }, project.label),
                            hasOverride
                                ? h('span', { className: 'dcr-chip' }, '自定义执行参数')
                                : null,
                            h(
                                'span',
                                { className: 'dcr-chip' },
                                project.workspaceIssue
                                    ? '不可执行'
                                    : project.enabled
                                      ? '已启用'
                                      : '已停用',
                            ),
                        ),
                        h('p', { className: 'dcr-mono dcr-central-path' }, project.root),
                        h(
                            'p',
                            { className: 'dcr-muted' },
                            `${project.vcsType.toUpperCase()} · ${project.target}`,
                        ),
                        project.workspaceIssue
                            ? h(
                                  'p',
                                  { className: 'dcr-banner warn', role: 'status' },
                                  project.workspaceIssue,
                              )
                            : null,
                        h(
                            'div',
                            { className: 'dcr-row' },
                            h(
                                'button',
                                {
                                    type: 'button',
                                    className: 'dcr-btn',
                                    disabled,
                                    onClick: () =>
                                        onToggleProject(project.workspaceId, !project.enabled),
                                },
                                project.enabled ? '停用项目' : '启用项目',
                            ),
                            effective && !status?.staticManaged
                                ? h(
                                      'button',
                                      {
                                          type: 'button',
                                          className: 'dcr-btn',
                                          disabled,
                                          onClick: () =>
                                              setExpandedSettings(
                                                  editingThis ? null : project.workspaceId,
                                              ),
                                      },
                                      editingThis ? '收起执行配置' : '执行配置',
                                  )
                                : null,
                            projectId
                                ? h(
                                      'a',
                                      {
                                          className: 'dcr-btn',
                                          href: `/dsh-code-review/central/projects/${encodeURIComponent(projectId)}`,
                                          onClick: (event: { preventDefault(): void }) =>
                                              onOpenProject(projectId, event),
                                      },
                                      '打开项目',
                                  )
                                : h('span', { className: 'dcr-muted' }, '等待中央绑定'),
                        ),
                        editingThis && effective && !status?.staticManaged
                            ? h(NodeSettingsEditor, {
                                  idPrefix: `dcr-ws-${project.workspaceId}`,
                                  title: '工作副本执行配置覆盖',
                                  description:
                                      '仅对当前工作副本生效（如为大型 SVN 仓库指定独立 shadowGitRoot 或门禁超时）；保存在本机节点配置，不由中央下发。',
                                  value: effective,
                                  disabled,
                                  hasOverride,
                                  onSave: (next: NodeExecutionSettings) => {
                                      const base = status?.executionSettings;
                                      if (!base) {
                                          return onSaveWorkspaceSettings(project.workspaceId, next);
                                      }
                                      const diff: Partial<NodeExecutionSettings> = {};
                                      for (const key of Object.keys(next) as Array<
                                          keyof NodeExecutionSettings
                                      >) {
                                          if (
                                              JSON.stringify(next[key]) !==
                                              JSON.stringify(base[key])
                                          ) {
                                              (diff as Record<string, unknown>)[key] = next[key];
                                          }
                                      }
                                      return onSaveWorkspaceSettings(
                                          project.workspaceId,
                                          Object.keys(diff).length > 0 ? diff : null,
                                      );
                                  },
                                  onReset: () => onSaveWorkspaceSettings(project.workspaceId, null),
                              })
                            : null,
                    );
                }),
            ),
        );
    };
}
