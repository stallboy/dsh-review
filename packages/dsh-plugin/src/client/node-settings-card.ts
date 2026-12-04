/** 节点与工作副本本地执行配置表单（AC-SETTINGS-01）。 */

import type { NodeExecutionSettings, ReactLike } from './types.js';

export interface NodeSettingsEditorProps {
    idPrefix: string;
    title: string;
    description: string;
    value: NodeExecutionSettings;
    disabled: boolean;
    hasOverride?: boolean;
    onSave(next: NodeExecutionSettings): Promise<boolean> | boolean;
    onReset?(): Promise<boolean> | boolean;
}

function parseStageExecutors(raw: string): string[] {
    return raw
        .split(/[,，\s]+/)
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0);
}

export function createNodeSettingsEditor(
    React: ReactLike,
): (props: NodeSettingsEditorProps) => unknown {
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;

    return function NodeSettingsEditor({
        idPrefix,
        title,
        description,
        value,
        disabled,
        hasOverride,
        onSave,
        onReset,
    }: NodeSettingsEditorProps) {
        const [draft, setDraft] = useState<NodeExecutionSettings>(value);
        const [stageText, setStageText] = useState((value.stageExecutors ?? []).join(', '));
        const [timeoutSec, setTimeoutSec] = useState(
            String(Math.round((value.gateTimeoutMs || 600_000) / 1000)),
        );
        const [dirty, setDirty] = useState(false);
        const lastKey = useRef(JSON.stringify(value));
        const mountedRef = useRef(true);

        useEffect(() => {
            mountedRef.current = true;
            return () => {
                mountedRef.current = false;
            };
        }, []);

        useEffect(() => {
            const nextKey = JSON.stringify(value);
            if (nextKey !== lastKey.current && !dirty) {
                lastKey.current = nextKey;
                setDraft(value);
                setStageText((value.stageExecutors ?? []).join(', '));
                setTimeoutSec(String(Math.round((value.gateTimeoutMs || 600_000) / 1000)));
            }
        }, [value, dirty]);

        const patch = (change: Partial<NodeExecutionSettings>): void => {
            setDirty(true);
            setDraft((prev) => ({ ...prev, ...change }));
        };

        const submit = async (): Promise<void> => {
            const parsedSec = Number(timeoutSec);
            const gateTimeoutMs =
                Number.isFinite(parsedSec) && parsedSec > 1
                    ? Math.min(Math.trunc(parsedSec * 1000), 3_600_000)
                    : 600_000;
            const next: NodeExecutionSettings = {
                ...draft,
                stageExecutors: parseStageExecutors(stageText),
                gateTimeoutMs,
            };
            const saved = await onSave(next);
            if (mountedRef.current && saved !== false) {
                setDirty(false);
                lastKey.current = JSON.stringify(next);
            }
        };

        const handleReset = async (): Promise<void> => {
            if (!onReset) return;
            const saved = await onReset();
            if (mountedRef.current && saved !== false) {
                setDirty(false);
            }
        };

        return h(
            'div',
            { className: 'dcr-settings-editor' },
            h(
                'div',
                { className: 'dcr-row' },
                h('h3', { className: 'dcr-grow' }, title),
                hasOverride ? h('span', { className: 'dcr-chip' }, '独立覆盖') : null,
            ),
            h('p', { className: 'dcr-muted' }, description),
            h(
                'div',
                { className: 'dcr-form-grid' },
                h(
                    'label',
                    { className: 'dcr-field', htmlFor: `${idPrefix}-runner` },
                    h('span', null, '主执行器（runner）'),
                    h(
                        'select',
                        {
                            id: `${idPrefix}-runner`,
                            className: 'dcr-input',
                            disabled,
                            value: draft.runner,
                            onChange: (event: { target: { value: string } }) =>
                                patch({
                                    runner: event.target.value as NodeExecutionSettings['runner'],
                                }),
                        },
                        h('option', { value: 'dsh' }, 'dsh（默认 headless）'),
                        h('option', { value: 'external' }, 'external（自定义外部命令）'),
                        h('option', { value: 'manual' }, 'manual（仅人工，不自动拉起）'),
                    ),
                ),
                h(
                    'label',
                    { className: 'dcr-field', htmlFor: `${idPrefix}-timeout` },
                    h('span', null, '门禁单命令超时（秒，2–3600）'),
                    h('input', {
                        id: `${idPrefix}-timeout`,
                        className: 'dcr-input',
                        type: 'number',
                        min: 2,
                        max: 3600,
                        disabled,
                        value: timeoutSec,
                        onChange: (event: { target: { value: string } }) => {
                            setDirty(true);
                            setTimeoutSec(event.target.value);
                        },
                    }),
                ),
                h(
                    'label',
                    { className: 'dcr-field', htmlFor: `${idPrefix}-stage-executors` },
                    h('span', null, '分阶段外部执行器（逗号分隔，留空直接使用本 Harness 子代理）'),
                    h('input', {
                        id: `${idPrefix}-stage-executors`,
                        className: 'dcr-input dcr-mono',
                        type: 'text',
                        placeholder: 'codex, claude',
                        disabled,
                        value: stageText,
                        onChange: (event: { target: { value: string } }) => {
                            setDirty(true);
                            setStageText(event.target.value);
                        },
                    }),
                ),
                h(
                    'label',
                    { className: 'dcr-field', htmlFor: `${idPrefix}-fallback-policy` },
                    h('span', null, '外部执行器降级策略（stageFallbackPolicy）'),
                    h(
                        'select',
                        {
                            id: `${idPrefix}-fallback-policy`,
                            className: 'dcr-input',
                            disabled,
                            value: draft.stageFallbackPolicy ?? 'on_failure',
                            onChange: (event: { target: { value: string } }) =>
                                patch({
                                    stageFallbackPolicy: event.target.value as NonNullable<
                                        NodeExecutionSettings['stageFallbackPolicy']
                                    >,
                                }),
                        },
                        h(
                            'option',
                            { value: 'on_failure' },
                            'on_failure（失败后降级为本 Harness 子代理，默认）',
                        ),
                        h('option', { value: 'direct' }, 'direct（直接降级使用本 Harness 子代理）'),
                        h('option', { value: 'never' }, 'never（禁止自动降级，失败直接报错）'),
                    ),
                ),
                h(
                    'label',
                    { className: 'dcr-field', htmlFor: `${idPrefix}-shadow-git` },
                    h('span', null, 'SVN 外部影子 Git 根目录（仅 SVN 生效，留空回落 DSH_HOME）'),
                    h('input', {
                        id: `${idPrefix}-shadow-git`,
                        className: 'dcr-input dcr-mono',
                        type: 'text',
                        placeholder: '例如 D:/dsh-shadow-git',
                        disabled,
                        value: draft.shadowGitRoot ?? '',
                        onChange: (event: { target: { value: string } }) =>
                            patch({ shadowGitRoot: event.target.value }),
                    }),
                ),
                h(
                    'label',
                    { className: 'dcr-field', htmlFor: `${idPrefix}-dsh-cmd` },
                    h('span', null, '自定义 dsh 命令前缀（留空自动探测）'),
                    h('input', {
                        id: `${idPrefix}-dsh-cmd`,
                        className: 'dcr-input dcr-mono',
                        type: 'text',
                        disabled,
                        value: draft.dshCommand ?? '',
                        onChange: (event: { target: { value: string } }) =>
                            patch({ dshCommand: event.target.value }),
                    }),
                ),
                draft.runner === 'external'
                    ? h(
                          'label',
                          { className: 'dcr-field', htmlFor: `${idPrefix}-external-cmd` },
                          h('span', null, '外部 Runner 命令（externalCommand，必填）'),
                          h('input', {
                              id: `${idPrefix}-external-cmd`,
                              className: 'dcr-input dcr-mono',
                              type: 'text',
                              disabled,
                              value: draft.externalCommand ?? '',
                              onChange: (event: { target: { value: string } }) =>
                                  patch({ externalCommand: event.target.value }),
                          }),
                      )
                    : null,
            ),
            h(
                'div',
                { className: 'dcr-check-row' },
                h(
                    'label',
                    { className: 'dcr-check' },
                    h('input', {
                        type: 'checkbox',
                        disabled,
                        checked: Boolean(draft.autoFixOnFailure),
                        onChange: (event: { target: { checked: boolean } }) =>
                            patch({ autoFixOnFailure: Boolean(event.target.checked) }),
                    }),
                    h(
                        'span',
                        null,
                        '合并冲突时自动唤起 Mode C 冲突解决（门禁失败绝不自动调 Agent）',
                    ),
                ),
                h(
                    'label',
                    { className: 'dcr-check' },
                    h('input', {
                        type: 'checkbox',
                        disabled,
                        checked: Boolean(draft.syncBeforeApprove),
                        onChange: (event: { target: { checked: boolean } }) =>
                            patch({ syncBeforeApprove: Boolean(event.target.checked) }),
                    }),
                    h('span', null, '批准前自动同步远端基线'),
                ),
            ),
            h(
                'div',
                { className: 'dcr-connection-actions' },
                h(
                    'button',
                    {
                        type: 'button',
                        className: 'dcr-btn p',
                        disabled,
                        onClick: () => {
                            void submit();
                        },
                    },
                    '保存执行配置',
                ),
                hasOverride && onReset
                    ? h(
                          'button',
                          {
                              type: 'button',
                              className: 'dcr-btn',
                              disabled,
                              onClick: () => {
                                  void handleReset();
                              },
                          },
                          '恢复继承节点默认',
                      )
                    : null,
            ),
        );
    };
}
