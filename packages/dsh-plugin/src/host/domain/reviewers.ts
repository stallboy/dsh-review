/**
 * `.ai-review/reviewers.yml` 解析器：
 * 复用 `@dsh-review/protocol` 的 `ShadowGitConfig` 与默认配置真源。
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
    DEFAULT_SHADOW_GIT_CONFIG,
    defaultShadowGitConfig,
    type ShadowGitConfig,
} from '@dsh-review/protocol';
import { readYamlDocument } from '../store/yaml.js';

export { DEFAULT_SHADOW_GIT_CONFIG, defaultShadowGitConfig };
export type { ShadowGitConfig };

export interface ReviewersConfig {
    staleDays: number;
    rejectionMemoryDays: number;
    autoFixMinConfidence: number;
    autoFixMaxItems: number;
    shadowGit: ShadowGitConfig;
    exists: boolean;
    valid: boolean;
    errors: string[];
    shadowGitErrors: string[];
}

export const DEFAULT_STALE_DAYS = 14;
export const DEFAULT_REJECTION_MEMORY_DAYS = 30;
export const DEFAULT_AUTO_FIX_MIN_CONFIDENCE = 0.9;
export const DEFAULT_AUTO_FIX_MAX_ITEMS = 10;

export function reviewersPath(repoRoot: string): string {
    return path.join(repoRoot, '.ai-review', 'reviewers.yml');
}

function positiveInt(value: unknown, fallback: number, field: string, errors: string[]): number {
    if (value === undefined) return fallback;
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
    errors.push(`${field} 必须是正整数（已回退默认值 ${String(fallback)}）`);
    return fallback;
}

function stringArray(value: unknown, field: string, errors: string[]): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
        errors.push(`${field} 必须是字符串数组`);
        return [];
    }
    const out: string[] = [];
    for (const item of value) {
        if (typeof item === 'string' && item.trim().length > 0) out.push(item.trim());
        else errors.push(`${field} 包含非字符串或空项`);
    }
    return out;
}

function confidenceThreshold(
    value: unknown,
    fallback: number,
    field: string,
    errors: string[],
): number {
    if (value === undefined) return fallback;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0.5 && value <= 1) {
        return value;
    }
    errors.push(`${field} 必须是 [0.5, 1] 内的有限数值（已回退默认值 ${String(fallback)}）`);
    return fallback;
}

/** AC-ROUTING-01：.ai-review/reviewers.yml 为纯可选配置，历史键（default_owner、rules、max_anti_patterns 等）向后忽略。 */
export function parseReviewersYaml(text: string): ReviewersConfig {
    const errors: string[] = [];
    const shadowGitErrors: string[] = [];
    let doc: unknown;
    try {
        doc = readYamlDocument(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        const msg = `reviewers.yml YAML 解析失败：${error instanceof Error ? error.message : String(error)}`;
        return {
            staleDays: DEFAULT_STALE_DAYS,
            rejectionMemoryDays: DEFAULT_REJECTION_MEMORY_DAYS,
            autoFixMinConfidence: DEFAULT_AUTO_FIX_MIN_CONFIDENCE,
            autoFixMaxItems: DEFAULT_AUTO_FIX_MAX_ITEMS,
            shadowGit: defaultShadowGitConfig(),
            exists: true,
            valid: false,
            errors: [msg],
            shadowGitErrors: [msg],
        };
    }
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
        const msg = 'reviewers.yml 顶层必须是对象';
        return {
            staleDays: DEFAULT_STALE_DAYS,
            rejectionMemoryDays: DEFAULT_REJECTION_MEMORY_DAYS,
            autoFixMinConfidence: DEFAULT_AUTO_FIX_MIN_CONFIDENCE,
            autoFixMaxItems: DEFAULT_AUTO_FIX_MAX_ITEMS,
            shadowGit: defaultShadowGitConfig(),
            exists: true,
            valid: false,
            errors: [msg],
            shadowGitErrors: [msg],
        };
    }
    const record = doc as Record<string, unknown>;

    const staleDays = positiveInt(record['stale_days'], DEFAULT_STALE_DAYS, 'stale_days', errors);
    const rejectionMemoryDays = positiveInt(
        record['rejection_memory_days'],
        DEFAULT_REJECTION_MEMORY_DAYS,
        'rejection_memory_days',
        errors,
    );
    const autoFixMinConfidence = confidenceThreshold(
        record['auto_fix_min_confidence'],
        DEFAULT_AUTO_FIX_MIN_CONFIDENCE,
        'auto_fix_min_confidence',
        errors,
    );
    const autoFixMaxItems = positiveInt(
        record['auto_fix_max_items'],
        DEFAULT_AUTO_FIX_MAX_ITEMS,
        'auto_fix_max_items',
        errors,
    );

    const shadowGit: ShadowGitConfig = defaultShadowGitConfig();
    if (record['shadow_git'] !== undefined) {
        const rawShadow = record['shadow_git'];
        if (typeof rawShadow !== 'object' || rawShadow === null || Array.isArray(rawShadow)) {
            const msg = 'shadow_git 必须是对象';
            errors.push(msg);
            shadowGitErrors.push(msg);
        } else {
            const sg = rawShadow as Record<string, unknown>;
            const beforeShadowCount = errors.length;
            const rawIncludes = stringArray(
                sg['include_paths'],
                'shadow_git.include_paths',
                errors,
            );
            const validIncludes: string[] = [];
            for (const item of rawIncludes) {
                const norm = item
                    .replaceAll('\\', '/')
                    .replace(/^(?:\.\/)+/, '')
                    .replace(/\/+$/, '');
                const bad =
                    !norm ||
                    norm.startsWith('/') ||
                    /^[A-Za-z]:/.test(norm) ||
                    norm
                        .split('/')
                        .some(
                            (seg) =>
                                seg === '' ||
                                seg === '.' ||
                                seg === '..' ||
                                /^(?:\.git|\.svn|\.ai-review|\.tmp|node_modules)$/i.test(seg),
                        );
                if (bad) errors.push(`shadow_git.include_paths 包含非法或受禁路径：${item}`);
                else validIncludes.push(norm);
            }
            shadowGit.includePaths = validIncludes;
            shadowGit.excludePaths = stringArray(
                sg['exclude_paths'],
                'shadow_git.exclude_paths',
                errors,
            );
            shadowGit.maxFileBytes = positiveInt(
                sg['max_file_bytes'],
                DEFAULT_SHADOW_GIT_CONFIG.maxFileBytes,
                'shadow_git.max_file_bytes',
                errors,
            );
            shadowGit.maxTotalFiles = positiveInt(
                sg['max_total_files'],
                DEFAULT_SHADOW_GIT_CONFIG.maxTotalFiles,
                'shadow_git.max_total_files',
                errors,
            );
            shadowGit.maxTotalBytes = positiveInt(
                sg['max_total_bytes'],
                DEFAULT_SHADOW_GIT_CONFIG.maxTotalBytes,
                'shadow_git.max_total_bytes',
                errors,
            );
            shadowGitErrors.push(...errors.slice(beforeShadowCount));
        }
    }

    return {
        staleDays,
        rejectionMemoryDays,
        autoFixMinConfidence,
        autoFixMaxItems,
        shadowGit,
        exists: true,
        valid: errors.length === 0,
        errors,
        shadowGitErrors,
    };
}

export async function loadReviewers(
    repoRoot: string,
    source?: { readReviewersText(): Promise<string | null> },
): Promise<ReviewersConfig> {
    let text: string | null;
    if (source) {
        text = await source.readReviewersText();
    } else {
        try {
            text = await readFile(reviewersPath(repoRoot), 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') text = null;
            else throw error;
        }
    }
    if (text === null) {
        return {
            staleDays: DEFAULT_STALE_DAYS,
            rejectionMemoryDays: DEFAULT_REJECTION_MEMORY_DAYS,
            autoFixMinConfidence: DEFAULT_AUTO_FIX_MIN_CONFIDENCE,
            autoFixMaxItems: DEFAULT_AUTO_FIX_MAX_ITEMS,
            shadowGit: defaultShadowGitConfig(),
            exists: false,
            valid: true,
            errors: [],
            shadowGitErrors: [],
        };
    }
    return parseReviewersYaml(text);
}
