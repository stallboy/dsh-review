/** 中央连接面板「项目接入」Tab 子视图。 */

import type { ConnectionFailure, ConnectionStatus, ReactLike } from './types.js';

export interface ConnectionProjectsTabProps {
    status: ConnectionStatus | null;
    disabled: boolean;
    registrationFailure: ConnectionFailure | null;
    renderFeedback(problem: ConnectionFailure): unknown;
    diagnosticDetails: unknown;
    onAddCandidate(candidateId: string): void;
    onToggleProject(workspaceId: string, enabled: boolean): void;
    onOpenProject(projectId: string, event: { preventDefault(): void }): void;
}

export function createConnectionProjectsTab(
    React: ReactLike,
): (props: ConnectionProjectsTabProps) => unknown {
    const h = React.createElement;
    return function ConnectionProjectsTab({
        status,
        disabled,
        registrationFailure,
        renderFeedback,
        diagnosticDetails,
        onAddCandidate,
        onToggleProject,
        onOpenProject,
    }: ConnectionProjectsTabProps) {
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
                    const project = status?.projects.find((value) => value.root === candidate.root);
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
                ...(status?.projects ?? []).map((project) =>
                    h(
                        'section',
                        { className: 'dcr-card', key: project.workspaceId },
                        h(
                            'div',
                            { className: 'dcr-row' },
                            h('strong', { className: 'dcr-grow' }, project.label),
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
                                    className: 'dcr-btn',
                                    disabled,
                                    onClick: () =>
                                        onToggleProject(project.workspaceId, !project.enabled),
                                },
                                project.enabled ? '停用项目' : '启用项目',
                            ),
                            project.projectId
                                ? h(
                                      'a',
                                      {
                                          className: 'dcr-btn',
                                          href: `/dsh-code-review/central/projects/${encodeURIComponent(project.projectId)}`,
                                          onClick: (event: { preventDefault(): void }) =>
                                              onOpenProject(project.projectId!, event),
                                      },
                                      '打开项目',
                                  )
                                : h('span', { className: 'dcr-muted' }, '等待中央绑定'),
                        ),
                    ),
                ),
            ),
        );
    };
}
