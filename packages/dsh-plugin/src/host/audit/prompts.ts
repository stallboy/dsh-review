/**
 * 审查提示词单一真源模板渲染器（AC-PROMPT-01）：
 * - 消除 `CONTRACT` 与 `.md` 模板双写，各子阶段纯方法论统一维护于 `assets/audit/<stage>/SKILL.md`；
 * - 仅允许单次 `{{taskJson}}` 变量展开，严禁用户输入或上游输出触发二次模板替换。
 */

import { readFile } from 'node:fs/promises';

export type AuditStage = 'history_review' | 'scan' | 'verify' | 'patch';
export type AuditSubStage = AuditStage | 'auto_fix_triage';
export type AuditTemplate = AuditStage | 'orchestrator';

const COMMON = ['auditId', 'baseRevision', 'scope', 'vcsType'] as const;
const STAGE_COMMON = [...COMMON, 'taskId'];

export const AUDIT_PROMPT_FIELDS: Readonly<Record<AuditTemplate, readonly string[]>> = {
    orchestrator: [
        ...COMMON,
        'trigger',
        'deadlineAt',
        'reportPath',
        'executionMode',
        'ownerRouting',
        'history',
        'focus',
        'extraRequirements',
    ],
    history_review: [...STAGE_COMMON, 'items'],
    scan: [...STAGE_COMMON, 'taskScope', 'scenarios', 'questions', 'constraints'],
    verify: [...STAGE_COMMON, 'items'],
    patch: [...STAGE_COMMON, 'artifactDir', 'artifactRelDir', 'ownerRouting', 'items'],
};

const TEMPLATE_ASSET_PATH: Readonly<Record<AuditTemplate, string>> = {
    orchestrator: 'orchestrator.md',
    history_review: 'history-review/SKILL.md',
    scan: 'scan/SKILL.md',
    verify: 'verify/SKILL.md',
    patch: 'patch/SKILL.md',
};

const PLACEHOLDER = /\{\{([^{}]+)\}\}/g;

export function renderPromptText(
    body: string,
    fields: readonly string[],
    values: Readonly<Record<string, string>>,
): string {
    if (
        Object.keys(values).length !== fields.length ||
        fields.some((key) => !Object.hasOwn(values, key) || typeof values[key] !== 'string')
    ) {
        throw new Error('审查模板收到缺失或越界的变量');
    }
    const tokens = new Set([...body.matchAll(PLACEHOLDER)].map((match) => match[1]));
    if (tokens.size !== fields.length || fields.some((key) => !tokens.has(key))) {
        throw new Error('审查模板的占位符与契约不符');
    }
    return body
        .replaceAll('\r\n', '\n')
        .replace(PLACEHOLDER, (_, name: string) => values[name] ?? '');
}

export async function renderAuditTemplate(
    phase: AuditTemplate,
    input: Readonly<Record<string, unknown>>,
): Promise<string> {
    const fields = AUDIT_PROMPT_FIELDS[phase];
    if (
        Object.keys(input).length !== fields.length ||
        fields.some((key) => !Object.hasOwn(input, key) || input[key] === undefined)
    ) {
        throw new Error(`审查模板 ${phase} 收到缺失或越界的变量`);
    }
    const asset = TEMPLATE_ASSET_PATH[phase];
    const raw = await readFile(new URL(`../../../assets/audit/${asset}`, import.meta.url), 'utf8');
    const body = phase === 'orchestrator' ? raw : raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    if ([...body.matchAll(PLACEHOLDER)].length !== 1) {
        throw new Error(`审查模板 ${phase} 的占位符与契约不符`);
    }
    return renderPromptText(body, ['taskJson'], {
        taskJson: JSON.stringify(input, null, 2),
    }).trim();
}
