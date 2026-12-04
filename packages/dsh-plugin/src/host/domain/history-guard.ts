/**
 * 问题历史只追加防篡改守卫（I4 / I14 / I16）：
 * 同时守护 Mode B 提案修订收尾与仓库审查跨轮合并收尾，复用 `computeRetiredOptionIds` 单一真源。
 */

import { computeRetiredOptionIds } from './issue-review.js';
import type { ReviewFrontmatter } from './types.js';

function stableSerialize(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(',')}}`;
}

function sameValue(left: unknown, right: unknown): boolean {
    return stableSerialize(left) === stableSerialize(right);
}

export interface AppendOnlyGuardOptions {
    mode: 'mode_b' | 'audit';
    targetOptionId?: string;
    targetBase?: string;
}

export function assertAppendOnlyHistory(
    oldMeta: ReviewFrontmatter,
    newMeta: ReviewFrontmatter,
    options: AppendOnlyGuardOptions,
): string[] {
    const errors: string[] = [];

    if (newMeta.findingId !== oldMeta.findingId) {
        errors.push(`finding_id 不得变更（原：${oldMeta.findingId}，现：${newMeta.findingId}）`);
    }
    if (newMeta.createdAt !== oldMeta.createdAt) {
        errors.push(`created_at 不得篡改（原：${oldMeta.createdAt}，现：${newMeta.createdAt}）`);
    }
    if (newMeta.owner !== oldMeta.owner) {
        errors.push(
            `不能改写既有共享问题的负责人（当前共享负责人：${oldMeta.owner}，提交值：${newMeta.owner}）`,
        );
    }
    if (newMeta.recordRevision !== oldMeta.recordRevision + 1) {
        errors.push(
            `record_revision 必须推进为 ${String(oldMeta.recordRevision + 1)}，当前为 ${String(newMeta.recordRevision)}`,
        );
    }

    const oldMs = Date.parse(oldMeta.updatedAt);
    const newMs = Date.parse(newMeta.updatedAt);
    if (!Number.isFinite(newMs) || (Number.isFinite(oldMs) && newMs <= oldMs)) {
        errors.push(
            `updated_at（${newMeta.updatedAt}）必须严格大于旧记录时间（${oldMeta.updatedAt}）`,
        );
    }

    if (oldMeta.extra && Object.keys(oldMeta.extra).length > 0) {
        for (const [key, val] of Object.entries(oldMeta.extra)) {
            if (!newMeta.extra || !sameValue(newMeta.extra[key], val)) {
                errors.push(`顶层未知扩展键 ${key} 被删改`);
            }
        }
    }

    for (const oldDecision of oldMeta.humanDecisions) {
        if (!oldDecision.extra || Object.keys(oldDecision.extra).length === 0) continue;
        const nextDecision = newMeta.humanDecisions.find((item) => item.id === oldDecision.id);
        if (!nextDecision) continue;
        for (const [key, val] of Object.entries(oldDecision.extra)) {
            if (!nextDecision.extra || !sameValue(nextDecision.extra[key], val)) {
                errors.push(`human_decisions[${oldDecision.id}] 嵌套未知键 ${key} 被删改`);
            }
        }
    }

    if (newMeta.patches.length < oldMeta.patches.length) {
        errors.push('历史补丁账本 patches[] 不得删减');
    } else {
        for (let i = 0; i < oldMeta.patches.length; i += 1) {
            if (!sameValue(oldMeta.patches[i], newMeta.patches[i])) {
                errors.push(`历史补丁 #${String(oldMeta.patches[i]?.id)} 被修改或篡改`);
            }
        }
    }

    if (newMeta.repairAttempts.length < oldMeta.repairAttempts.length) {
        errors.push('历史修复尝试 repair_attempts[] 不得删减');
    } else {
        for (let i = 0; i < oldMeta.repairAttempts.length; i += 1) {
            if (!sameValue(oldMeta.repairAttempts[i], newMeta.repairAttempts[i])) {
                errors.push(`历史修复尝试 repair_attempts[${String(i)}] 被篡改`);
            }
        }
    }

    if (newMeta.observations.length < oldMeta.observations.length) {
        errors.push('历史审查观察 observations[] 不得删减');
    } else {
        for (let i = 0; i < oldMeta.observations.length; i += 1) {
            if (!sameValue(oldMeta.observations[i], newMeta.observations[i])) {
                errors.push(`历史审查观察 observations[${String(i)}] 被篡改`);
            }
        }
    }

    if (newMeta.decisions.length < oldMeta.decisions.length) {
        errors.push('历史人工处置 decisions[] 不得删减');
    } else {
        for (let i = 0; i < oldMeta.decisions.length; i += 1) {
            if (!sameValue(oldMeta.decisions[i], newMeta.decisions[i])) {
                errors.push(`历史人工处置 decisions[${String(i)}] 被篡改`);
            }
        }
    }

    if (newMeta.comments.length < oldMeta.comments.length) {
        errors.push('历史人类评论 comments[] 不得删减');
    } else if (newMeta.comments.length > oldMeta.comments.length) {
        errors.push('禁止在审查合并或 Mode B 修订中新增伪造人类评论 comments[]');
    }
    const nextById = new Map(newMeta.comments.map((c) => [c.id, c]));
    for (const oldC of oldMeta.comments) {
        const nextC = nextById.get(oldC.id);
        if (!nextC) {
            errors.push(`历史人类评论 ${oldC.id} 被删除`);
            continue;
        }
        const { status: _oldStatus, ...oldImmutable } = oldC;
        const { status: _nextStatus, ...nextImmutable } = nextC;
        if (!sameValue(oldImmutable, nextImmutable)) {
            errors.push(`历史人类评论 ${oldC.id} 原文或元数据被篡改`);
        }
        if (options.mode === 'audit' && oldC.status !== nextC.status) {
            errors.push(`审查合并不得修改既有评论 ${oldC.id} 的状态`);
        }
        if (options.mode === 'mode_b' && oldC.status !== nextC.status) {
            const isGeneral = oldC.file === '' && oldC.line === 0 && oldC.optionId === undefined;
            const belongsToTarget =
                options.targetOptionId !== undefined && oldC.optionId === options.targetOptionId;
            if (!isGeneral && !belongsToTarget) {
                errors.push(
                    `Mode B 修订目标方案 ${options.targetOptionId ?? '(未指定)'} 不得修改非目标方案评论 ${oldC.id} 的状态`,
                );
            }
        }
    }

    if (newMeta.approvalHistory.length < oldMeta.approvalHistory.length) {
        errors.push('历史批准记录 approval_history[] 不得删减');
    } else {
        for (let i = 0; i < oldMeta.approvalHistory.length; i += 1) {
            if (!sameValue(oldMeta.approvalHistory[i], newMeta.approvalHistory[i])) {
                errors.push(`历史批准记录 approval_history[${String(i)}] 被篡改`);
            }
        }
    }

    if (options.mode === 'mode_b') {
        if (newMeta.status !== 'open') {
            errors.push(`Mode B 必须保持 status 为 open（实际为 ${newMeta.status}）`);
        }
        if (!sameValue(newMeta.pause, oldMeta.pause)) {
            errors.push('Mode B 严禁篡改或解除人工暂停（pause）');
        }
        if (newMeta.verification !== null) errors.push('Mode B 不得设置 verification');
        if (newMeta.resolution !== null) errors.push('Mode B 不得设置 resolution');
        if (newMeta.approval !== null || newMeta.rejection !== null) {
            errors.push('Mode B 不得写入 approval 或 rejection');
        }
        if (newMeta.approvalHistory.length !== oldMeta.approvalHistory.length) {
            errors.push('Mode B 不得新增或改动 approval_history[]');
        }
        if (newMeta.repairAttempts.length !== oldMeta.repairAttempts.length) {
            errors.push('Mode B 不得新增 repair_attempts[]');
        }
        if (newMeta.observations.length !== oldMeta.observations.length) {
            errors.push('Mode B 不得新增 observations[]');
        }
        if (newMeta.decisions.length !== oldMeta.decisions.length) {
            errors.push('Mode B 不得新增 decisions[]');
        }
        if (newMeta.options.length !== oldMeta.options.length) {
            errors.push(
                `Mode B 不得增删方案 options[]（原 ${String(oldMeta.options.length)} 项，现 ${String(newMeta.options.length)} 项）`,
            );
        }
        const oldOptionIds = new Set(oldMeta.options.map((o) => o.id));
        for (const nextOpt of newMeta.options) {
            if (!oldOptionIds.has(nextOpt.id)) {
                errors.push(`Mode B 禁止新增或复活既有活跃方案外的方案 ${nextOpt.id}`);
            }
        }
        for (const oldOpt of oldMeta.options) {
            if (oldOpt.id === options.targetOptionId) continue;
            const nextOpt = newMeta.options.find((o) => o.id === oldOpt.id);
            if (!nextOpt || !sameValue(oldOpt, nextOpt)) {
                errors.push(`非目标方案 ${oldOpt.id} 被意外修改或移除`);
            }
        }
        if (options.targetBase && newMeta.patches.length === oldMeta.patches.length + 1) {
            const addedPatch = newMeta.patches[newMeta.patches.length - 1];
            if (addedPatch && addedPatch.baseRevision !== options.targetBase) {
                errors.push(
                    `新补丁 ${addedPatch.patch} 的 base_revision（${addedPatch.baseRevision}）必须等于目标基线 ${options.targetBase}`,
                );
            }
        }
    }

    if (options.mode === 'audit') {
        const retired = computeRetiredOptionIds(oldMeta, {
            reopeningClosed: oldMeta.status === 'closed',
        });
        for (const opt of newMeta.options) {
            if (retired.has(opt.id)) {
                errors.push(`方案 option_id（${opt.id}）已在历史周期退役，不得复用`);
            }
        }
        if (oldMeta.status === 'open' && oldMeta.pause !== null) {
            if (newMeta.status !== 'open' || !sameValue(newMeta.pause, oldMeta.pause)) {
                errors.push(
                    '既有暂停中的 open 问题审查更新不得修改 status 或解除 pause，请交人工显式 resume_review',
                );
            }
        }
        if (oldMeta.status === 'rejected') {
            if (newMeta.status !== 'rejected' || !sameValue(newMeta.rejection, oldMeta.rejection)) {
                errors.push(
                    '既有 rejected 问题审查更新不得改写 status 或 rejection，请交人工显式 resume_review',
                );
            }
            if (
                newMeta.module !== oldMeta.module ||
                newMeta.auditType !== oldMeta.auditType ||
                newMeta.title !== oldMeta.title ||
                !sameValue(newMeta.targetFiles, oldMeta.targetFiles)
            ) {
                errors.push(
                    '既有 rejected 问题审查更新不得改写负向记忆指纹字段（module / target_files / audit_type / title）',
                );
            }
            if (
                !sameValue(newMeta.options, oldMeta.options) ||
                !sameValue(newMeta.patches, oldMeta.patches)
            ) {
                errors.push(
                    '既有 rejected 问题审查更新必须冻结既有 options 与 patches，仅可追加观察记录',
                );
            }
        }
    }

    return errors;
}
