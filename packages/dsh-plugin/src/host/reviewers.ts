import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readYamlDocument } from './yaml.js';

export interface ShadowGitConfig {
    includePaths: string[];
    excludePaths: string[];
    maxFileBytes: number;
    maxTotalFiles: number;
    maxTotalBytes: number;
}

export const DEFAULT_SHADOW_GIT_CONFIG: Readonly<ShadowGitConfig> = {
    includePaths: [],
    excludePaths: [],
    maxFileBytes: 5 * 1024 * 1024,
    maxTotalFiles: 50_000,
    maxTotalBytes: 512 * 1024 * 1024,
};

export function defaultShadowGitConfig(): ShadowGitConfig {
    return {
        includePaths: [],
        excludePaths: [],
        maxFileBytes: DEFAULT_SHADOW_GIT_CONFIG.maxFileBytes,
        maxTotalFiles: DEFAULT_SHADOW_GIT_CONFIG.maxTotalFiles,
        maxTotalBytes: DEFAULT_SHADOW_GIT_CONFIG.maxTotalBytes,
    };
}

export interface ReviewersConfig {
    staleDays: number;
    rejectionMemoryDays: number;
    shadowGit: ShadowGitConfig;
    exists: boolean;
    valid: boolean;
    errors: string[];
}

export const DEFAULT_STALE_DAYS = 14;
export const DEFAULT_REJECTION_MEMORY_DAYS = 30;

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

/** AC-ROUTING-01：.ai-review/reviewers.yml 为纯可选配置，历史键（default_owner、rules、max_anti_patterns 等）向后忽略。 */
export function parseReviewersYaml(text: string): ReviewersConfig {
    const errors: string[] = [];
    let doc: unknown;
    try {
        doc = readYamlDocument(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        return {
            staleDays: DEFAULT_STALE_DAYS,
            rejectionMemoryDays: DEFAULT_REJECTION_MEMORY_DAYS,
            shadowGit: defaultShadowGitConfig(),
            exists: true,
            valid: false,
            errors: [
                `reviewers.yml YAML 解析失败：${error instanceof Error ? error.message : String(error)}`,
            ],
        };
    }
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
        return {
            staleDays: DEFAULT_STALE_DAYS,
            rejectionMemoryDays: DEFAULT_REJECTION_MEMORY_DAYS,
            shadowGit: defaultShadowGitConfig(),
            exists: true,
            valid: false,
            errors: ['reviewers.yml 顶层必须是对象'],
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

    const shadowGit: ShadowGitConfig = defaultShadowGitConfig();
    if (record['shadow_git'] !== undefined) {
        const rawShadow = record['shadow_git'];
        if (typeof rawShadow !== 'object' || rawShadow === null || Array.isArray(rawShadow)) {
            errors.push('shadow_git 必须是对象');
        } else {
            const sg = rawShadow as Record<string, unknown>;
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
        }
    }

    return {
        staleDays,
        rejectionMemoryDays,
        shadowGit,
        exists: true,
        valid: errors.length === 0,
        errors,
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
            shadowGit: defaultShadowGitConfig(),
            exists: false,
            valid: true,
            errors: [],
        };
    }
    return parseReviewersYaml(text);
}
