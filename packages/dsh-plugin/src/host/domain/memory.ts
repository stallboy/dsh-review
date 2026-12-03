/**
 * 负向记忆（SPEC §4.6 / AC-MEMORY-01）：
 * 完全由共享事实中各问题的 rejection 与 decisions[] 的 accept_as_is 实时计算，无独立持久化记忆文件；
 * 仅提供确定性指纹查重与与 queryAuditHistory 同源的拒绝记录提取，禁止向提示词预注入拒绝列表。
 */

import type { ReviewCandidate, ReviewFrontmatter } from './types.js';

export const KNOWN_REJECTION_CATEGORIES = new Set([
    'false_positive',
    'intentional_design',
    'high_risk',
    'out_of_scope',
]);

export interface NegativeMemoryEntry {
    candidateId: string;
    findingId: string;
    module: string;
    title: string;
    targetFiles: string[];
    auditType: string;
    fingerprint: string;
    actor: string;
    rejectedAt: string;
    rejectedAtMs: number;
    reason: string;
    category: string;
    relatedSymbols: string[];
    /** 当前问题是否仍处于 rejected 状态（resume_review 恢复后为 false，但历史拒绝记忆仍保留）。 */
    active: boolean;
}

function utf8Compare(left: string, right: string): number {
    return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

export function normalizeTitleForFingerprint(title: string): string {
    return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** AC-MEMORY-01：规范 JSON 数组指纹，target_files 按 UTF-8 字节序排序，杜绝拼接碰撞。 */
export function computeRejectionFingerprint(
    meta: Pick<ReviewFrontmatter, 'module' | 'targetFiles' | 'auditType' | 'title'>,
): string {
    const sortedFiles = [...new Set(meta.targetFiles)].sort(utf8Compare);
    return JSON.stringify([
        meta.module.trim().toLowerCase(),
        sortedFiles,
        meta.auditType,
        normalizeTitleForFingerprint(meta.title),
    ]);
}

export function normalizeCategory(raw: string | undefined): string {
    const trimmed = raw?.trim().toLowerCase();
    if (!trimmed || !KNOWN_REJECTION_CATEGORIES.has(trimmed)) return 'unspecified';
    return trimmed;
}

/** 从单个共享问题中提取其最近一次有效拒绝记忆（来自当前 rejection 或历史 accept_as_is 决定）。 */
export function entryFromCandidate(input: {
    candidateId: string;
    meta: ReviewFrontmatter;
}): NegativeMemoryEntry | null {
    const { candidateId, meta } = input;
    let actor = '';
    let rejectedAt = '';
    let reason = '';
    let category: string | undefined;
    let relatedSymbols: string[] = [];
    const active = meta.status === 'rejected' && meta.rejection !== null;

    if (meta.rejection !== null) {
        actor = meta.rejection.rejectedBy;
        rejectedAt = meta.rejection.rejectedAt;
        reason = meta.rejection.reason;
        category = meta.rejection.category;
        relatedSymbols = meta.rejection.relatedSymbols ?? [];
    } else {
        const latestAcceptAsIs = [...meta.decisions]
            .reverse()
            .find((d) => d.action === 'accept_as_is');
        if (!latestAcceptAsIs) return null;
        actor = latestAcceptAsIs.actor;
        rejectedAt = latestAcceptAsIs.at;
        reason = latestAcceptAsIs.reason;
        category = latestAcceptAsIs.category;
        relatedSymbols = latestAcceptAsIs.relatedSymbols ?? [];
    }

    const rejectedAtMs = Date.parse(rejectedAt);
    if (!Number.isFinite(rejectedAtMs)) return null;

    return {
        candidateId,
        findingId: meta.findingId,
        module: meta.module.trim().toLowerCase(),
        title: meta.title,
        targetFiles: [...meta.targetFiles],
        auditType: meta.auditType,
        fingerprint: computeRejectionFingerprint(meta),
        actor,
        rejectedAt,
        rejectedAtMs,
        reason,
        category: normalizeCategory(category),
        relatedSymbols: [...relatedSymbols],
        active,
    };
}

export function withinWindow(
    entry: NegativeMemoryEntry,
    windowDays: number,
    nowMs: number = Date.now(),
): boolean {
    const windowMs = Math.max(1, windowDays) * 24 * 60 * 60 * 1000;
    return nowMs - entry.rejectedAtMs <= windowMs;
}

/**
 * AC-MEMORY-01：在窗口内查找同指纹拒绝记录。
 * 自问题合法恢复豁免：同一问题（相同 candidateId 或 findingId）自身历史 accept_as_is 不阻断自己恢复后的审批，
 * 但若存在其他问题的窗口内同指纹拒绝记录，仍照常拦截。
 */
export function findDuplicateRejection(
    target: {
        id: string;
        meta: Pick<
            ReviewFrontmatter,
            'findingId' | 'module' | 'targetFiles' | 'auditType' | 'title'
        >;
    },
    allCandidates: readonly Pick<ReviewCandidate, 'id' | 'meta' | 'parseError'>[],
    windowDays: number,
    nowMs: number = Date.now(),
): NegativeMemoryEntry | null {
    const targetFingerprint = computeRejectionFingerprint(target.meta);
    let match: NegativeMemoryEntry | null = null;
    for (const other of allCandidates) {
        if (other.parseError) continue;
        if (
            (target.id && other.id === target.id) ||
            (target.meta.findingId && other.meta.findingId === target.meta.findingId)
        ) {
            continue;
        }
        const entry = entryFromCandidate({ candidateId: other.id, meta: other.meta });
        if (!entry || entry.fingerprint !== targetFingerprint) continue;
        if (!withinWindow(entry, windowDays, nowMs)) continue;
        if (!match || entry.rejectedAtMs > match.rejectedAtMs) {
            match = entry;
        }
    }
    return match;
}
