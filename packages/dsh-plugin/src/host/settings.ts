import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
    AppSettings,
    NodeExecutionSettings,
    RunnerType,
    StageFallbackPolicy,
    VcsType,
} from './types.js';

/** 原子写入 JSON 文件（UUID 临时文件防同毫秒碰撞，失败自动清理）。 */
export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    const temp = `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
    try {
        await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
        await rename(temp, filePath);
    } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
    }
}

export const DEFAULT_STAGE_EXECUTORS = ['codex', 'claude'] as const;
export const DEFAULT_STAGE_FALLBACK_POLICY: StageFallbackPolicy = 'on_failure';

export const DEFAULT_EXECUTION_SETTINGS: NodeExecutionSettings = {
    shadowGitRoot: '',
    runner: 'dsh',
    dshCommand: '',
    externalCommand: '',
    stageExecutors: [...DEFAULT_STAGE_EXECUTORS],
    stageFallbackPolicy: DEFAULT_STAGE_FALLBACK_POLICY,
    autoFixOnFailure: true,
    gateTimeoutMs: 600_000,
    syncBeforeApprove: true,
};

export const DEFAULT_SETTINGS: AppSettings = {
    ...DEFAULT_EXECUTION_SETTINGS,
    repoRoot: '',
    owner: '',
    vcsType: 'auto',
    baseBranch: '',
};

export function dshHome(): string {
    const fromEnv = process.env['DSH_HOME']?.trim();
    return fromEnv && fromEnv.length > 0 ? path.resolve(fromEnv) : path.join(homedir(), '.dsh');
}

export function normalizeStageExecutors(value: unknown): string[] {
    if (value === undefined) return [...DEFAULT_STAGE_EXECUTORS];
    if (!Array.isArray(value)) return [...DEFAULT_STAGE_EXECUTORS];
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const raw = item.trim().toLowerCase();
        if (!raw) continue;
        // 兼容用户填写 claude-code / claude 的常见写法，内部统一归一。
        const canonical = raw === 'claude-code' ? 'claude' : raw;
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        normalized.push(canonical);
    }
    return normalized;
}

function clampTimeout(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return DEFAULT_SETTINGS.gateTimeoutMs;
    }
    const truncated = Math.trunc(value);
    if (truncated <= 1000) return DEFAULT_SETTINGS.gateTimeoutMs;
    return Math.min(truncated, 3_600_000);
}

function normalizeVcs(value: unknown): 'auto' | VcsType {
    return value === 'git' || value === 'svn' ? value : 'auto';
}

export function normalizeStageFallbackPolicy(value: unknown): StageFallbackPolicy {
    return value === 'direct' || value === 'never' || value === 'on_failure'
        ? value
        : DEFAULT_STAGE_FALLBACK_POLICY;
}

function normalizeRunner(value: unknown): RunnerType {
    return value === 'dsh' || value === 'manual' || value === 'external' ? value : 'dsh';
}

export function normalizeNodeExecutionSettings(
    raw: Partial<NodeExecutionSettings> | Record<string, unknown> | null | undefined,
    fallback: NodeExecutionSettings = DEFAULT_EXECUTION_SETTINGS,
): NodeExecutionSettings {
    const input = (raw ?? {}) as Record<string, unknown>;
    const shadowGitRoot =
        typeof input['shadowGitRoot'] === 'string'
            ? input['shadowGitRoot'].trim()
            : fallback.shadowGitRoot;
    const dshCommand =
        typeof input['dshCommand'] === 'string' ? input['dshCommand'].trim() : fallback.dshCommand;
    const externalCommand =
        typeof input['externalCommand'] === 'string'
            ? input['externalCommand'].trim()
            : fallback.externalCommand;
    return {
        shadowGitRoot: shadowGitRoot.length > 0 ? path.resolve(shadowGitRoot) : '',
        runner: input['runner'] === undefined ? fallback.runner : normalizeRunner(input['runner']),
        dshCommand,
        externalCommand,
        stageExecutors:
            input['stageExecutors'] === undefined
                ? [...fallback.stageExecutors]
                : normalizeStageExecutors(input['stageExecutors']),
        stageFallbackPolicy:
            input['stageFallbackPolicy'] === undefined
                ? (fallback.stageFallbackPolicy ?? DEFAULT_STAGE_FALLBACK_POLICY)
                : normalizeStageFallbackPolicy(input['stageFallbackPolicy']),
        autoFixOnFailure:
            typeof input['autoFixOnFailure'] === 'boolean'
                ? input['autoFixOnFailure']
                : fallback.autoFixOnFailure,
        gateTimeoutMs:
            input['gateTimeoutMs'] === undefined
                ? fallback.gateTimeoutMs
                : clampTimeout(input['gateTimeoutMs']),
        syncBeforeApprove:
            typeof input['syncBeforeApprove'] === 'boolean'
                ? input['syncBeforeApprove']
                : fallback.syncBeforeApprove,
    };
}

/** 仅归一化用户显式提供的覆盖键，未提供的键保持省略以便继承节点默认值。 */
export function normalizePartialNodeExecutionSettings(
    raw: Partial<NodeExecutionSettings> | Record<string, unknown> | null | undefined,
): Partial<NodeExecutionSettings> {
    if (!raw || typeof raw !== 'object') return {};
    const input = raw as Record<string, unknown>;
    const result: Partial<NodeExecutionSettings> = {};
    if (typeof input['shadowGitRoot'] === 'string') {
        const trimmed = input['shadowGitRoot'].trim();
        result.shadowGitRoot = trimmed.length > 0 ? path.resolve(trimmed) : '';
    }
    if (input['runner'] !== undefined) result.runner = normalizeRunner(input['runner']);
    if (typeof input['dshCommand'] === 'string') result.dshCommand = input['dshCommand'].trim();
    if (typeof input['externalCommand'] === 'string') {
        result.externalCommand = input['externalCommand'].trim();
    }
    if (input['stageExecutors'] !== undefined) {
        result.stageExecutors = normalizeStageExecutors(input['stageExecutors']);
    }
    if (input['stageFallbackPolicy'] !== undefined) {
        result.stageFallbackPolicy = normalizeStageFallbackPolicy(input['stageFallbackPolicy']);
    }
    if (typeof input['autoFixOnFailure'] === 'boolean') {
        result.autoFixOnFailure = input['autoFixOnFailure'];
    }
    if (input['gateTimeoutMs'] !== undefined) {
        result.gateTimeoutMs = clampTimeout(input['gateTimeoutMs']);
    }
    if (typeof input['syncBeforeApprove'] === 'boolean') {
        result.syncBeforeApprove = input['syncBeforeApprove'];
    }
    return result;
}

export async function validateShadowGitRootOutsideRepo(
    repoRoot: string,
    shadowGitRoot: string,
): Promise<string | null> {
    if (!repoRoot || !shadowGitRoot || shadowGitRoot.trim().length === 0) return null;
    const resolveNearest = async (input: string): Promise<string> => {
        const abs = path.resolve(input);
        const tail: string[] = [];
        let cur = abs;
        while (true) {
            try {
                const real = await realpath(cur);
                return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
            } catch {
                const parent = path.dirname(cur);
                if (parent === cur) return abs;
                tail.push(path.basename(cur));
                cur = parent;
            }
        }
    };
    const resolvedRepo = await resolveNearest(repoRoot);
    const resolvedShadow = await resolveNearest(shadowGitRoot);
    const norm = (p: string): string => {
        const s = p.replaceAll('\\', '/').replace(/\/+$/, '');
        return process.platform === 'win32' ? s.toLowerCase() : s;
    };
    const r = norm(resolvedRepo);
    const s = norm(resolvedShadow);
    if (s === r || s.startsWith(`${r}/`)) {
        return `shadowGitRoot 不能位于仓库工作副本内部（${shadowGitRoot}）。`;
    }
    return null;
}

export async function validateNodeExecutionSettings(
    settings: NodeExecutionSettings,
    repoRoots: readonly string[] = [],
): Promise<string[]> {
    const errors: string[] = [];
    if (settings.runner === 'external' && !settings.externalCommand.trim()) {
        errors.push('runner 为 external 时必须配置 externalCommand。');
    }
    if (settings.shadowGitRoot.trim().length > 0) {
        for (const root of repoRoots) {
            const problem = await validateShadowGitRootOutsideRepo(root, settings.shadowGitRoot);
            if (problem) errors.push(problem);
        }
    }
    return errors;
}

export function normalizeSettings(
    raw: Partial<AppSettings> | Record<string, unknown> | null | undefined,
): AppSettings {
    const input = (raw ?? {}) as Record<string, unknown>;
    const repoRoot = typeof input['repoRoot'] === 'string' ? input['repoRoot'].trim() : '';
    const owner = typeof input['owner'] === 'string' ? input['owner'].trim() : '';
    const baseBranch = typeof input['baseBranch'] === 'string' ? input['baseBranch'].trim() : '';
    return {
        ...normalizeNodeExecutionSettings(input),
        repoRoot: repoRoot.length > 0 ? path.resolve(repoRoot) : '',
        owner,
        vcsType: normalizeVcs(input['vcsType']),
        baseBranch,
    };
}

export interface VcsDirectoryInspection {
    vcsType: VcsType | null;
    ambiguous: boolean;
    hasGit: boolean;
    hasSvn: boolean;
}

/** 探测仓库 VCS 类型；同一工作副本目录同时存在 .svn 与 .git 时标记 ambiguous，要求显式指定 vcsType。 */
export function inspectVcsDirectory(repoRoot: string): VcsDirectoryInspection {
    if (!repoRoot) return { vcsType: null, ambiguous: false, hasGit: false, hasSvn: false };
    let current = path.resolve(repoRoot);
    for (;;) {
        const hasGit = existsSync(path.join(current, '.git'));
        const hasSvn = existsSync(path.join(current, '.svn'));
        if (hasGit && hasSvn) return { vcsType: null, ambiguous: true, hasGit: true, hasSvn: true };
        if (hasGit) return { vcsType: 'git', ambiguous: false, hasGit: true, hasSvn: false };
        if (hasSvn) return { vcsType: 'svn', ambiguous: false, hasGit: false, hasSvn: true };
        const parent = path.dirname(current);
        if (parent === current)
            return { vcsType: null, ambiguous: false, hasGit: false, hasSvn: false };
        current = parent;
    }
}

export function detectVcsType(repoRoot: string): VcsType | null {
    return inspectVcsDirectory(repoRoot).vcsType;
}

export interface SettingsValidation {
    ok: boolean;
    errors: string[];
    vcsType: VcsType | null;
}

export async function validateSettings(settings: AppSettings): Promise<SettingsValidation> {
    const errors: string[] = [];
    let vcsType: VcsType | null = null;
    if (!settings.repoRoot) {
        errors.push('未配置目标仓库路径（repoRoot）。');
    } else {
        try {
            const info = await stat(settings.repoRoot);
            if (!info.isDirectory()) errors.push(`仓库路径不是目录：${settings.repoRoot}`);
            else {
                const inspected = inspectVcsDirectory(settings.repoRoot);
                if (inspected.ambiguous) {
                    if (settings.vcsType === 'auto') {
                        errors.push(
                            `工作副本目录同时存在 .svn 与 .git（${settings.repoRoot}），请在设置中显式指定 vcsType 为 "svn" 或 "git"。`,
                        );
                    } else {
                        vcsType = settings.vcsType;
                    }
                } else if (!inspected.vcsType) {
                    errors.push(`目录不在 Git 或 SVN 仓库内：${settings.repoRoot}`);
                } else if (settings.vcsType !== 'auto' && settings.vcsType !== inspected.vcsType) {
                    errors.push(
                        `配置的 VCS 类型为 ${settings.vcsType}，但检测到仓库为 ${inspected.vcsType}。`,
                    );
                } else {
                    vcsType = inspected.vcsType;
                }
            }
        } catch {
            errors.push(`仓库路径不存在：${settings.repoRoot}`);
        }
    }
    if (settings.repoRoot && settings.shadowGitRoot && settings.shadowGitRoot.trim().length > 0) {
        const resolveNearest = async (input: string): Promise<string> => {
            const abs = path.resolve(input);
            const tail: string[] = [];
            let cur = abs;
            while (true) {
                try {
                    const real = await realpath(cur);
                    return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
                } catch {
                    const parent = path.dirname(cur);
                    if (parent === cur) return abs;
                    tail.push(path.basename(cur));
                    cur = parent;
                }
            }
        };
        const resolvedRepo = await resolveNearest(settings.repoRoot);
        const resolvedShadow = await resolveNearest(settings.shadowGitRoot);
        const norm = (p: string): string => {
            const s = p.replaceAll('\\', '/').replace(/\/+$/, '');
            return process.platform === 'win32' ? s.toLowerCase() : s;
        };
        const r = norm(resolvedRepo);
        const s = norm(resolvedShadow);
        if (s === r || s.startsWith(`${r}/`)) {
            errors.push(`shadowGitRoot 不能位于仓库工作副本内部（${settings.shadowGitRoot}）。`);
        }
    }
    if (!settings.owner) {
        errors.push('未配置当前操作者账号（owner）。');
    }
    if (settings.runner === 'external' && !settings.externalCommand) {
        errors.push('runner 为 external 时必须配置 externalCommand。');
    }
    return { ok: errors.length === 0, errors, vcsType };
}
