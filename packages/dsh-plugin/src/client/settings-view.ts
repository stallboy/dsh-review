import type { Health, ReactLike, Settings, SettingsResponse } from './types.js';

export const MIN_GATE_TIMEOUT_SEC = 2;
export const MAX_GATE_TIMEOUT_SEC = 3600;
export const DEFAULT_GATE_TIMEOUT_SEC = 600;

/** 按契约 2s–3600s（2000–3600000ms）校验并夹取门禁超时；留空或非法输入回退默认 600s。 */
export function clampGateTimeoutMs(rawSeconds: string): number {
    const trimmed = rawSeconds.trim();
    if (!trimmed) return DEFAULT_GATE_TIMEOUT_SEC * 1000;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return DEFAULT_GATE_TIMEOUT_SEC * 1000;
    const clampedSec = Math.min(
        MAX_GATE_TIMEOUT_SEC,
        Math.max(MIN_GATE_TIMEOUT_SEC, Math.round(parsed)),
    );
    return clampedSec * 1000;
}

export interface SettingsViewProps {
    screen: 'setup' | 'settings';
    settings: Settings | null;
    setSettings(next: Settings): void;
    settingsResponse: SettingsResponse | null;
    health: Health | null;
    busy: boolean;
    error?: string;
    loading?: boolean;
    onSave(override?: Partial<Settings>): Promise<void>;
    onInitReviewers(): Promise<void>;
    onRetryLoad?(): Promise<void> | void;
    onBack(): void;
}

export type SettingsViewComponent = (props: SettingsViewProps) => unknown;

export function createSettingsView(React: ReactLike): SettingsViewComponent {
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    return function SettingsView(props: SettingsViewProps) {
        const {
            screen,
            settings,
            setSettings,
            settingsResponse,
            health,
            busy,
            error = '',
            loading = false,
            onSave,
            onInitReviewers,
            onRetryLoad,
            onBack,
        } = props;

        const [gateTimeoutText, setGateTimeoutText] = useState<string>(() =>
            settings ? String(Math.round(settings.gateTimeoutMs / 1000)) : '',
        );
        const lastSyncedTimeoutMs = useRef<number | null>(settings?.gateTimeoutMs ?? null);

        useEffect(() => {
            if (!settings) return;
            if (lastSyncedTimeoutMs.current !== settings.gateTimeoutMs) {
                lastSyncedTimeoutMs.current = settings.gateTimeoutMs;
                setGateTimeoutText(String(Math.round(settings.gateTimeoutMs / 1000)));
            }
        }, [settings?.gateTimeoutMs]);

        if (!settings) {
            return h(
                'div',
                { className: 'dcr-body' },
                h(
                    'div',
                    { className: 'dcr-wrap' },
                    error
                        ? h('div', { className: 'dcr-banner err', role: 'alert' }, error)
                        : h('div', { className: 'dcr-empty' }, '加载设置…'),
                    error || screen === 'settings'
                        ? h(
                              'div',
                              { className: 'dcr-card' },
                              h(
                                  'div',
                                  { className: 'dcr-row' },
                                  onRetryLoad
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn p',
                                                disabled: loading || busy,
                                                onClick: () => {
                                                    void onRetryLoad();
                                                },
                                            },
                                            loading ? '重试中…' : '重新加载设置',
                                        )
                                      : null,
                                  screen === 'settings'
                                      ? h(
                                            'button',
                                            {
                                                className: 'dcr-btn',
                                                disabled: busy,
                                                onClick: onBack,
                                            },
                                            '返回评审',
                                        )
                                      : null,
                              ),
                          )
                        : null,
                ),
            );
        }
        const update = (patch: Partial<Settings>): void => setSettings({ ...settings, ...patch });
        const commitGateTimeout = (): number => {
            const nextMs = clampGateTimeoutMs(gateTimeoutText);
            lastSyncedTimeoutMs.current = nextMs;
            setGateTimeoutText(String(Math.round(nextMs / 1000)));
            if (nextMs !== settings.gateTimeoutMs) {
                update({ gateTimeoutMs: nextMs });
            }
            return nextMs;
        };

        return h(
            'div',
            { className: 'dcr-body' },
            h(
                'div',
                { className: 'dcr-wrap' },
                error ? h('div', { className: 'dcr-banner err', role: 'alert' }, error) : null,
                h(
                    'div',
                    { className: 'dcr-card' },
                    h('h3', null, screen === 'setup' ? '首次配置' : '本地设置'),
                    h(
                        'div',
                        { className: 'dcr-grid' },
                        h(
                            'div',
                            { className: 'dcr-field', style: { gridColumn: '1 / -1' } },
                            h('label', { htmlFor: 'dcr-repo-root' }, '本地评审仓库'),
                            h('input', {
                                id: 'dcr-repo-root',
                                className: 'dcr-input',
                                value: settings.repoRoot,
                                placeholder: 'Git/SVN 工作副本目录',
                                onChange: (e: { target: { value: string } }) =>
                                    update({ repoRoot: e.target.value }),
                            }),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field' },
                            h('label', null, '审核者（owner）'),
                            h('input', {
                                className: 'dcr-input',
                                value: settings.owner,
                                placeholder: settingsResponse?.suggestedOwner ?? '',
                                onChange: (e: { target: { value: string } }) =>
                                    update({ owner: e.target.value }),
                            }),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field' },
                            h('label', null, 'VCS'),
                            h(
                                'select',
                                {
                                    className: 'dcr-select',
                                    value: settings.vcsType,
                                    onChange: (e: { target: { value: string } }) =>
                                        update({ vcsType: e.target.value as Settings['vcsType'] }),
                                },
                                h('option', { value: 'auto' }, '自动检测'),
                                h('option', { value: 'git' }, 'Git'),
                                h('option', { value: 'svn' }, 'SVN'),
                            ),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field' },
                            h('label', null, '基准分支（Git baseBranch，留空取当前分支）'),
                            h('input', {
                                className: 'dcr-input',
                                value: settings.baseBranch ?? '',
                                placeholder: 'main 或 master',
                                onChange: (e: { target: { value: string } }) =>
                                    update({ baseBranch: e.target.value }),
                            }),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field', style: { gridColumn: '1 / -1' } },
                            h(
                                'label',
                                null,
                                'SVN 影子 Git 存储根目录（shadowGitRoot，仅 SVN 生效，留空回落 DSH_HOME）',
                            ),
                            h('input', {
                                className: 'dcr-input',
                                value: settings.shadowGitRoot ?? '',
                                placeholder: '版本机大容量数据盘目录（例如 D:\\dsh-shadow-git）',
                                onChange: (e: { target: { value: string } }) =>
                                    update({ shadowGitRoot: e.target.value }),
                            }),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field' },
                            h('label', null, 'AI 修复执行器'),
                            h(
                                'select',
                                {
                                    className: 'dcr-select',
                                    value: settings.runner,
                                    onChange: (e: { target: { value: string } }) =>
                                        update({ runner: e.target.value as Settings['runner'] }),
                                },
                                ...(
                                    settingsResponse?.runners ?? [
                                        { value: 'dsh', label: 'DSH headless（默认）' },
                                        { value: 'manual', label: '手动修复' },
                                        { value: 'external', label: '外部命令' },
                                    ]
                                ).map((r) =>
                                    h('option', { key: r.value, value: r.value }, r.label),
                                ),
                            ),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field' },
                            h('label', null, '门禁超时（秒，2–3600）'),
                            h('input', {
                                className: 'dcr-input',
                                type: 'number',
                                min: MIN_GATE_TIMEOUT_SEC,
                                max: MAX_GATE_TIMEOUT_SEC,
                                value: gateTimeoutText,
                                onChange: (e: { target: { value: string } }) =>
                                    setGateTimeoutText(e.target.value),
                                onBlur: () => {
                                    commitGateTimeout();
                                },
                            }),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field' },
                            h('label', null, 'DSH CLI 路径（留空自动检测）'),
                            h('input', {
                                className: 'dcr-input',
                                value: settings.dshCommand,
                                placeholder: '…\\runtime\\cli\\bin\\dsh.cmd',
                                onChange: (e: { target: { value: string } }) =>
                                    update({ dshCommand: e.target.value }),
                            }),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field', style: { gridColumn: '1 / -1' } },
                            h('label', null, '外部修复命令（prompt 从 stdin 传入）'),
                            h('input', {
                                className: 'dcr-input',
                                value: settings.externalCommand,
                                placeholder: 'codex exec -',
                                onChange: (e: { target: { value: string } }) =>
                                    update({ externalCommand: e.target.value }),
                            }),
                        ),
                        h(
                            'div',
                            { className: 'dcr-field', style: { gridColumn: '1 / -1' } },
                            h(
                                'label',
                                null,
                                '审查子阶段优先外部执行器（逗号分隔，例如 codex, claude；不可用或留空时自动降级为本 Harness 独立子代理）',
                            ),
                            h('input', {
                                className: 'dcr-input',
                                value: (settings.stageExecutors ?? []).join(', '),
                                placeholder: 'codex, claude',
                                onChange: (e: { target: { value: string } }) =>
                                    update({
                                        stageExecutors: String(e.target.value)
                                            .split(',')
                                            .map((s) => s.trim())
                                            .filter(Boolean),
                                    }),
                            }),
                        ),
                    ),
                    h(
                        'div',
                        { className: 'dcr-checks' },
                        h(
                            'label',
                            { className: 'dcr-check' },
                            h('input', {
                                type: 'checkbox',
                                checked: settings.autoFixOnFailure,
                                onChange: (e: { target: { checked: boolean } }) =>
                                    update({ autoFixOnFailure: Boolean(e.target.checked) }),
                            }),
                            h(
                                'span',
                                null,
                                '批准阶段程序应用冲突时允许 Mode C 修复 Agent 辅助（门禁失败绝不自动修复）',
                            ),
                        ),
                        h(
                            'label',
                            { className: 'dcr-check' },
                            h('input', {
                                type: 'checkbox',
                                checked: settings.syncBeforeApprove,
                                onChange: (e: { target: { checked: boolean } }) =>
                                    update({ syncBeforeApprove: Boolean(e.target.checked) }),
                            }),
                            h('span', null, '批准前同步最新基线'),
                        ),
                    ),
                    h(
                        'div',
                        { className: 'dcr-row', style: { marginTop: 12 } },
                        h(
                            'button',
                            {
                                className: 'dcr-btn p',
                                disabled: busy,
                                onClick: () => {
                                    const nextMs = commitGateTimeout();
                                    void onSave({ gateTimeoutMs: nextMs });
                                },
                            },
                            busy ? '保存中…' : '保存',
                        ),
                        h(
                            'button',
                            {
                                className: 'dcr-btn',
                                disabled: busy,
                                onClick: () => {
                                    void onInitReviewers();
                                },
                            },
                            '初始化 reviewers.yml',
                        ),
                        screen === 'settings' && health?.configured
                            ? h(
                                  'button',
                                  { className: 'dcr-btn', disabled: busy, onClick: onBack },
                                  '返回评审',
                              )
                            : null,
                    ),
                    settingsResponse && !settingsResponse.validation.ok
                        ? h(
                              'div',
                              { className: 'dcr-banner err', style: { marginTop: 10 } },
                              settingsResponse.validation.errors.join('；') || '配置不完整',
                          )
                        : null,
                ),
                h(
                    'div',
                    { className: 'dcr-card dcr-small dcr-muted' },
                    '本地评审使用此处保存的 Git/SVN 工作副本。owner 用于乐观锁与操作隔离；AI 修复默认调用本机 DSH headless profile。',
                ),
            ),
        );
    };
}
