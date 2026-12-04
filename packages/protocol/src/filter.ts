/**
 * 前后端与中央服务共享的队列 / 发现筛选及 4 业务状态聚合统计工具（SPEC §6.2 / §6.5）。
 */

import {
    REVIEW_STATUSES,
    type IssueResolution,
    type IssueVerification,
    type ReviewStatus,
} from './domain.js';
import type { CandidateSummary, IssueFindingView } from './views.js';

export interface QueueFilterParams {
    owner?: string;
    statuses?: string | readonly string[];
    resolution?: IssueResolution | string;
    tag?: string;
    dir?: string;
    text?: string;
    createdAfter?: string;
    createdBefore?: string;
}

export interface FindingsFilterParams {
    scope?: string;
    statuses?: string | readonly string[];
    paused?: boolean | string;
    verification?: IssueVerification | string;
    resolution?: IssueResolution | string;
    owner?: string;
    text?: string;
    findingId?: string;
}

export function emptyReviewCounts(): Record<ReviewStatus, number> {
    return {
        open: 0,
        human_takeover: 0,
        rejected: 0,
        closed: 0,
    };
}

import { normalizeRepoPath } from './paths.js';

function normalizeScope(scope: string): string {
    const cleaned = normalizeRepoPath(scope);
    return cleaned === '' || cleaned === '.' ? '.' : cleaned;
}

export interface ScopeMatchOptions {
    caseInsensitive?: boolean;
}

/** 读侧目录匹配：统一按路径段前缀判定且采用有交集即命中（some），自动规范化 ./ 前缀，可选大小写不敏感。 */
export function scopeMatchesPaths(
    scope: string,
    paths: readonly string[],
    options: ScopeMatchOptions = {},
): boolean {
    const rawNormalized = normalizeScope(scope);
    if (rawNormalized === '.') return true;
    const caseInsensitive = options.caseInsensitive === true;
    const normalized = caseInsensitive ? rawNormalized.toLowerCase() : rawNormalized;
    const prefix = `${normalized}/`;
    return paths.some((raw) => {
        const cleaned = normalizeRepoPath(raw);
        const p = caseInsensitive ? cleaned.toLowerCase() : cleaned;
        return p === normalized || p.startsWith(prefix);
    });
}

function parseList(value: string | readonly string[] | undefined): string[] {
    if (!value) return [];
    if (Array.isArray(value)) return value.map((s) => s.trim()).filter(Boolean);
    return String(value)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

function parseOptionalBoolean(value: boolean | string | undefined): boolean | undefined {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const lowered = value.trim().toLowerCase();
        if (lowered === 'true') return true;
        if (lowered === 'false') return false;
    }
    return undefined;
}

/** 按负责人、4 业务状态、标签、目录（路径段前缀）、全文与创建时间区间筛选队列项，同时产出负责人维度全量 4 状态统计。 */
export function filterQueueItems<T extends Partial<CandidateSummary>>(
    items: readonly T[],
    params: QueueFilterParams = {},
): { items: T[]; counts: Record<ReviewStatus, number> } {
    const owner = (params.owner ?? '').trim();
    const statuses = new Set(parseList(params.statuses));
    const resolution = (params.resolution ?? '').trim();
    const tag = (params.tag ?? '').trim().toLowerCase();
    const dirRaw = (params.dir ?? '').trim();
    const dirNormalized = normalizeScope(dirRaw).toLowerCase();
    const hasDir = Boolean(dirRaw) && dirNormalized !== '.';
    const matchDirPaths = (paths: readonly string[]): boolean =>
        scopeMatchesPaths(dirRaw, paths, { caseInsensitive: true });
    const text = (params.text ?? '').trim().toLowerCase();
    const afterMs = params.createdAfter ? Date.parse(params.createdAfter) : Number.NaN;
    const beforeMs = params.createdBefore ? Date.parse(params.createdBefore) : Number.NaN;

    const counts = emptyReviewCounts();
    const filtered: T[] = [];

    for (const item of items) {
        if (owner && item.owner !== owner) continue;
        const isBroken = item.health === 'broken';
        const status = item.status;
        if (
            !item.local &&
            !item.localOnly &&
            !isBroken &&
            status &&
            REVIEW_STATUSES.includes(status)
        ) {
            counts[status] += 1;
        }

        // 保留 health === 'broken' 诊断条目，避免用户开启状态/关闭原因筛选后丢失损坏记录告警。
        if (statuses.size > 0 && !isBroken && (!status || !statuses.has(status))) continue;
        if (resolution && !isBroken && item.resolution !== resolution) continue;
        if (tag && !(item.tags ?? []).some((t) => t.toLowerCase() === tag)) continue;
        if (hasDir) {
            const matchedPath =
                matchDirPaths(item.targetFiles ?? []) ||
                matchDirPaths((item.patchStats?.entries ?? []).map((entry) => entry.path)) ||
                (item.options ?? []).some((opt) =>
                    matchDirPaths((opt.patchStats?.entries ?? []).map((entry) => entry.path)),
                ) ||
                (item.module ?? '').trim().toLowerCase() === dirNormalized;
            if (!matchedPath) continue;
        }
        if (text) {
            const tagsText = (item.tags ?? []).join(' ');
            const hay =
                `${item.id ?? ''} ${item.findingId ?? ''} ${item.title ?? ''} ${item.ticket ?? ''} ${item.module ?? ''} ${item.owner ?? ''} ${tagsText}`.toLowerCase();
            if (!hay.includes(text)) continue;
        }
        if (Number.isFinite(afterMs) || Number.isFinite(beforeMs)) {
            const createdMs = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
            if (!Number.isFinite(createdMs)) continue;
            if (Number.isFinite(afterMs) && createdMs < afterMs) continue;
            if (Number.isFinite(beforeMs) && createdMs > beforeMs) continue;
        }
        filtered.push(item);
    }

    return { items: filtered, counts };
}

/** 按范围（some 交集）、4 业务态与专属子态、负责人、关键词与 findingId 筛选问题发现列表。 */
export function filterFindingViews<T extends Partial<IssueFindingView>>(
    findings: readonly T[],
    params: FindingsFilterParams = {},
): T[] {
    const scope = params.scope?.trim() || '.';
    const statuses = new Set(parseList(params.statuses) as ReviewStatus[]);
    const paused = parseOptionalBoolean(params.paused);
    const verification = (params.verification ?? '').trim();
    const resolution = (params.resolution ?? '').trim();
    const owner = (params.owner ?? '').trim();
    const text = (params.text ?? '').trim().toLowerCase();
    const findingId = (params.findingId ?? '').trim();

    return findings.filter((item) => {
        if (findingId && item.findingId !== findingId) return false;
        if (owner && item.owner !== owner) return false;
        if (scope !== '.' && !scopeMatchesPaths(scope, item.targetFiles ?? [])) return false;
        if (statuses.size > 0 && (!item.status || !statuses.has(item.status))) return false;
        if (paused !== undefined && Boolean(item.pause) !== paused) return false;
        if (verification && item.verification !== verification) return false;
        if (resolution && item.resolution !== resolution) return false;
        if (text) {
            const hay =
                `${item.id ?? ''} ${item.findingId ?? ''} ${item.title ?? ''} ${item.summary ?? ''}`.toLowerCase();
            if (!hay.includes(text)) return false;
        }
        return true;
    });
}
