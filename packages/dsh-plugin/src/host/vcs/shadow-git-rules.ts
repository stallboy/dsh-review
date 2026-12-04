/**
 * SVN 外部影子 Git 路径隔离、忽略规则生成与范围核验模块（AC-APPROVE-MERGE-01）：
 * - 校验外部影子目录严格位于 SVN 工作副本之外且无包含关系；
 * - 生成按深度有序的 `repo.git/info/exclude` 规则；
 * - 使用带强制排除哨兵的 `git check-ignore --no-index --stdin -z` 核验范围，
 *   确保正常路径退出码恒为 0（避免触发 Windows PcaSvc 非零退出探测）且 fail-closed。
 */

import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isAiReviewPath, isRepoRelativePath, type ShadowGitConfig } from '@dsh-review/protocol';
import { dshHome } from '../runtime/settings.js';
import { runProcess, type ProcessResult } from '../runtime/shell.js';
import { describeProcess, isFastLeafGitArgs, toRepoRelative, VCS_TIMEOUT_MS } from './types.js';

export const SHADOW_MAX_OUTPUT = 8 * 1024 * 1024;
export const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// 不带尾斜杠以同时覆盖 .git 目录与 worktree/submodule 的 .git 指针文件。
export const MANDATORY_EXCLUDES = [
    '.svn',
    '**/.svn',
    '.git',
    '**/.git',
    '.ai-review',
    '.tmp',
    'node_modules',
    '**/node_modules',
] as const;

const CHECK_IGNORE_SENTINEL = '.ai-review/__dsh_shadow_check_sentinel__';

const DEFAULT_MEDIA_BINARY_EXCLUDES = [
    '*.png',
    '*.jpg',
    '*.jpeg',
    '*.gif',
    '*.bmp',
    '*.tga',
    '*.psd',
    '*.dds',
    '*.webp',
    '*.ico',
    '*.mp3',
    '*.wav',
    '*.ogg',
    '*.flac',
    '*.aac',
    '*.mp4',
    '*.mov',
    '*.avi',
    '*.mkv',
    '*.webm',
    '*.fbx',
    '*.obj',
    '*.blend',
    '*.uasset',
    '*.umap',
    '*.upk',
    '*.pak',
    '*.unitypackage',
    '*.zip',
    '*.7z',
    '*.rar',
    '*.tar',
    '*.gz',
    '*.exe',
    '*.dll',
    '*.so',
    '*.dylib',
    '*.pdb',
] as const;

export function canonicalPath(p: string): string {
    const normalized = path.resolve(p).replaceAll('\\', '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 沿最近现存祖先解析真实路径，避免尚未创建的 shadowGitRoot 绕过工作副本包含检查。 */
async function resolveCanonicalMaybeMissing(targetPath: string): Promise<string> {
    const resolved = path.resolve(targetPath);
    const tail: string[] = [];
    let cursor = resolved;
    for (;;) {
        const real = await realpath(cursor).catch(() => null);
        if (real !== null) {
            return canonicalPath(tail.length > 0 ? path.join(real, ...tail.reverse()) : real);
        }
        const parent = path.dirname(cursor);
        if (parent === cursor) return canonicalPath(resolved);
        tail.push(path.basename(cursor));
        cursor = parent;
    }
}

function sanitizeDirName(name: string): string {
    const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
    return cleaned || 'svn-repo';
}

export interface ResolvedShadowGitDir {
    canonicalRoot: string;
    shadowDir: string;
    repoGitDir: string;
    metaPath: string;
}

/** 校验外部影子 Git 存储目录严格位于项目工作副本之外且不包含项目目录本身。 */
export async function validateExternalShadowGitPath(
    svnRoot: string,
    shadowGitRoot?: string,
): Promise<({ ok: true } & ResolvedShadowGitDir) | { ok: false; detail: string }> {
    const realRoot = await realpath(svnRoot).catch(() => path.resolve(svnRoot));
    const canonRoot = canonicalPath(realRoot);
    const hash16 = createHash('sha256').update(canonRoot).digest('hex').slice(0, 16);
    const baseName = sanitizeDirName(path.basename(realRoot));
    const rawParent =
        shadowGitRoot && shadowGitRoot.trim().length > 0
            ? path.resolve(shadowGitRoot.trim())
            : path.join(dshHome(), 'dsh-code-review', 'shadow-git');
    const canonParent = await resolveCanonicalMaybeMissing(rawParent);
    const shadowDir = path.join(rawParent, `${baseName}-${hash16}`);
    const canonShadow = canonicalPath(path.join(canonParent, `${baseName}-${hash16}`));

    if (canonParent === canonRoot || canonParent.startsWith(`${canonRoot}/`)) {
        return {
            ok: false,
            detail: `shadowGitRoot（${rawParent}）不能位于项目工作副本（${realRoot}）内部`,
        };
    }
    if (
        canonShadow === canonRoot ||
        canonShadow.startsWith(`${canonRoot}/`) ||
        canonRoot.startsWith(`${canonShadow}/`)
    ) {
        return {
            ok: false,
            detail: `外部影子 Git 目录（${shadowDir}）与项目工作副本（${realRoot}）路径存在包含冲突`,
        };
    }
    return {
        ok: true,
        canonicalRoot: canonRoot,
        shadowDir,
        repoGitDir: path.join(shadowDir, 'repo.git'),
        metaPath: path.join(shadowDir, 'meta.json'),
    };
}

export async function resolveShadowGitDir(
    svnRoot: string,
    shadowGitRoot?: string,
): Promise<ResolvedShadowGitDir> {
    const checked = await validateExternalShadowGitPath(svnRoot, shadowGitRoot);
    if (!checked.ok) throw new Error(checked.detail);
    return {
        canonicalRoot: checked.canonicalRoot,
        shadowDir: checked.shadowDir,
        repoGitDir: checked.repoGitDir,
        metaPath: checked.metaPath,
    };
}

function normalizeWhitelistPath(raw: string): string | null {
    const normalized = toRepoRelative(raw);
    if (!normalized || !isRepoRelativePath(normalized) || isAiReviewPath(normalized)) return null;
    if (normalized.split('/').some((seg) => /^(?:\.git|\.svn|\.tmp|node_modules)$/i.test(seg))) {
        return null;
    }
    return normalized;
}

/** 转义 gitignore 路径字面量中的元字符，防止 `[id]`、`*`、`?`、`#`、`!` 或尾空格产生误匹配。 */
function escapeGitignoreLiteral(relPath: string): string {
    return relPath
        .split('/')
        .map((seg) => {
            let escaped = seg.replace(/([\\*?[\]])/g, '\\$1');
            if (escaped.startsWith('#') || escaped.startsWith('!')) escaped = `\\${escaped}`;
            if (escaped.endsWith(' ')) escaped = `${escaped.slice(0, -1)}\\ `;
            return escaped;
        })
        .join('/');
}

function isCoveredByTargetDir(candidate: string, targetDirSet: ReadonlySet<string>): boolean {
    if (targetDirSet.has(candidate)) return true;
    const parts = candidate.split('/');
    for (let i = 1; i < parts.length; i += 1) {
        if (targetDirSet.has(parts.slice(0, i).join('/'))) return true;
    }
    return false;
}

/**
 * 为 repo.git/info/exclude 生成按深度有序的私有忽略规则：
 * - 先裁剪已被父白名单目录覆盖的冗余子路径；
 * - 按深度逐级反选父目录并再忽略非白名单祖先的兄弟目录；
 * - 强制排除（.svn/.git/.ai-review/.tmp/node_modules）始终置于末尾，不可被覆盖。
 */
export async function buildShadowExcludeContent(
    svnRoot: string,
    config: ShadowGitConfig,
): Promise<string> {
    const lines: string[] = ['# Auto-generated by dsh-code-review (SVN external shadow Git)'];
    const normalizedIncludes = [
        ...new Set(
            config.includePaths.map(normalizeWhitelistPath).filter((p): p is string => p !== null),
        ),
    ];

    if (normalizedIncludes.length > 0) {
        lines.push('/*');
        interface TargetInfo {
            path: string;
            segments: string[];
            kind: 'file' | 'dir' | 'missing';
        }
        const rawTargets: TargetInfo[] = [];
        for (const rel of normalizedIncludes) {
            const abs = path.join(svnRoot, rel);
            const st = await stat(abs).catch(() => null);
            const kind: TargetInfo['kind'] = st === null ? 'missing' : st.isFile() ? 'file' : 'dir';
            rawTargets.push({ path: rel, segments: rel.split('/'), kind });
        }
        const allDirTargets = new Set(
            rawTargets.filter((t) => t.kind !== 'file').map((t) => t.path),
        );
        const targets = rawTargets.filter((t) => {
            for (let i = 1; i < t.segments.length; i += 1) {
                if (allDirTargets.has(t.segments.slice(0, i).join('/'))) return false;
            }
            return true;
        });
        const targetDirSet = new Set(targets.filter((t) => t.kind !== 'file').map((t) => t.path));
        const maxDepth = Math.max(...targets.map((t) => t.segments.length));

        for (let depth = 1; depth <= maxDepth; depth += 1) {
            const ancestorsAtDepth = new Set<string>();
            for (const target of targets) {
                if (target.segments.length > depth) {
                    ancestorsAtDepth.add(target.segments.slice(0, depth).join('/'));
                }
            }
            for (const ancestor of [...ancestorsAtDepth].sort()) {
                lines.push(`!/${escapeGitignoreLiteral(ancestor)}/`);
            }
            const targetsAtDepth = targets
                .filter((t) => t.segments.length === depth)
                .sort((a, b) => a.path.localeCompare(b.path));
            for (const target of targetsAtDepth) {
                const escaped = escapeGitignoreLiteral(target.path);
                if (target.kind === 'file') {
                    lines.push(`!/${escaped}`);
                } else if (target.kind === 'dir') {
                    lines.push(`!/${escaped}/`);
                    lines.push(`!/${escaped}/**`);
                } else {
                    lines.push(`!/${escaped}`);
                    lines.push(`!/${escaped}/**`);
                }
            }
            for (const ancestor of [...ancestorsAtDepth].sort()) {
                if (!isCoveredByTargetDir(ancestor, targetDirSet)) {
                    lines.push(`/${escapeGitignoreLiteral(ancestor)}/*`);
                }
            }
        }
    } else {
        lines.push(...DEFAULT_MEDIA_BINARY_EXCLUDES);
    }

    for (const extra of config.excludePaths) {
        const trimmed = extra.trim();
        if (trimmed) lines.push(trimmed);
    }

    lines.push(...MANDATORY_EXCLUDES);
    return `${lines.join('\n')}\n`;
}

export function configDigest(config: ShadowGitConfig): string {
    return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

export function shadowGitEnv(
    repoGitDir: string,
    svnRoot: string,
    extra?: Record<string, string>,
): Record<string, string> {
    return {
        GIT_DIR: repoGitDir,
        GIT_WORK_TREE: svnRoot,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(repoGitDir, 'dsh-no-global-config'),
        GIT_ATTR_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'dsh-review',
        GIT_AUTHOR_EMAIL: 'dsh-review@local',
        GIT_COMMITTER_NAME: 'dsh-review',
        GIT_COMMITTER_EMAIL: 'dsh-review@local',
        LC_ALL: 'C',
        ...(extra ?? {}),
    };
}

export async function runShadowGit(
    repoGitDir: string,
    svnRoot: string,
    args: string[],
    options?: {
        signal?: AbortSignal;
        env?: Record<string, string>;
        cwd?: string;
        input?: string | Buffer;
    },
): Promise<ProcessResult> {
    return runProcess(
        'git',
        [
            '--no-optional-locks',
            `--git-dir=${repoGitDir}`,
            `--work-tree=${svnRoot}`,
            '-c',
            'core.quotepath=false',
            '-c',
            'color.ui=false',
            '-c',
            'core.excludesFile=',
            '-c',
            'diff.noprefix=false',
            ...args,
        ],
        {
            cwd: options?.cwd ?? svnRoot,
            timeoutMs: VCS_TIMEOUT_MS,
            maxBytes: SHADOW_MAX_OUTPUT,
            env: shadowGitEnv(repoGitDir, svnRoot, options?.env),
            killTreeOnExit: true,
            ...(isFastLeafGitArgs(args) ? { fastLeafProcess: true } : {}),
            ...(options?.input !== undefined ? { input: options.input } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
        },
    );
}

interface CompiledExcludeRule {
    negated: boolean;
    dirOnly: boolean;
    anchored: boolean;
    regex: RegExp;
}

function compileGitignoreGlob(pattern: string): RegExp {
    const build = (allowCharClass: boolean): RegExp => {
        let regex = '^';
        for (let i = 0; i < pattern.length; i += 1) {
            const ch = pattern[i] ?? '';
            if (ch === '\\' && i + 1 < pattern.length) {
                const next = pattern[i + 1] ?? '';
                regex += next.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                i += 1;
                continue;
            }
            if (ch === '*' && pattern[i + 1] === '*') {
                const atStart = i === 0 || pattern[i - 1] === '/';
                const after = pattern[i + 2];
                const atEnd = after === undefined || after === '/';
                if (atStart && atEnd) {
                    if (after === '/') {
                        regex += '(?:.*/)?';
                        i += 2;
                    } else {
                        regex += '.*';
                        i += 1;
                    }
                } else {
                    regex += '[^/]*';
                    i += 1;
                }
                continue;
            }
            if (ch === '*') {
                regex += '[^/]*';
                continue;
            }
            if (ch === '?') {
                regex += '[^/]';
                continue;
            }
            if (allowCharClass && ch === '[') {
                const close = pattern.indexOf(']', i + 1);
                if (close > i + 1) {
                    const cls = pattern.slice(i + 1, close);
                    if (cls.startsWith('!') || cls.startsWith('^')) {
                        regex += `[^/${cls.slice(1)}]`;
                    } else {
                        regex += `(?!/)[${cls}]`;
                    }
                    i = close;
                    continue;
                }
            }
            regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
        regex += '$';
        return new RegExp(regex);
    };
    try {
        return build(true);
    } catch {
        return build(false);
    }
}

function parseExcludeRules(excludePaths: readonly string[]): CompiledExcludeRule[] {
    const rules: CompiledExcludeRule[] = [];
    for (const raw of excludePaths) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        let body = trimmed;
        let negated = false;
        if (body.startsWith('!')) {
            negated = true;
            body = body.slice(1);
        } else if (body.startsWith('\\#') || body.startsWith('\\!')) {
            body = body.slice(1);
        }
        if (!body) continue;
        const dirOnly = body.endsWith('/');
        if (dirOnly) body = body.replace(/\/+$/, '');
        if (!body) continue;
        const anchored = body.startsWith('/') || body.includes('/');
        if (body.startsWith('/')) body = body.slice(1);
        if (!body) continue;
        rules.push({ negated, dirOnly, anchored, regex: compileGitignoreGlob(body) });
    }
    return rules;
}

function isPathExcludedByRules(relPath: string, rules: readonly CompiledExcludeRule[]): boolean {
    const parts = relPath.split('/');
    const evaluate = (targetPath: string, basename: string, isDir: boolean): boolean => {
        let ignored = false;
        for (const rule of rules) {
            if (rule.dirOnly && !isDir) continue;
            const matched = rule.anchored ? rule.regex.test(targetPath) : rule.regex.test(basename);
            if (matched) ignored = !rule.negated;
        }
        return ignored;
    };
    for (let i = 1; i < parts.length; i += 1) {
        const dirPath = parts.slice(0, i).join('/');
        const dirName = parts[i - 1] ?? '';
        if (evaluate(dirPath, dirName, true)) return true;
    }
    return evaluate(relPath, parts[parts.length - 1] ?? relPath, false);
}

/**
 * 纯配置路径范围核验（AC-APPROVE-MERGE-01）：不创建外部影子 Git 目录、不扫描工作区。
 */
export function checkShadowWhitelist(
    config: ShadowGitConfig,
    approvedPatchPaths: readonly string[],
): { ok: true } | { ok: false; detail: string } {
    if (config.includePaths.length > 0) {
        const normalizedIncludes = config.includePaths
            .map(normalizeWhitelistPath)
            .filter((p): p is string => p !== null);
        if (normalizedIncludes.length === 0) {
            return { ok: false, detail: 'shadow_git.include_paths 未包含任何有效的仓库内路径' };
        }
        const missing = approvedPatchPaths.filter((raw) => {
            const p = toRepoRelative(raw);
            return !normalizedIncludes.some((inc) => p === inc || p.startsWith(`${inc}/`));
        });
        if (missing.length > 0) {
            return {
                ok: false,
                detail: `待批补丁触及 shadow_git.include_paths 白名单之外的文件：${missing.join(', ')}`,
            };
        }
    }

    if (config.excludePaths.length > 0) {
        const rules = parseExcludeRules(config.excludePaths);
        if (rules.length > 0) {
            const excluded = approvedPatchPaths
                .map((raw) => toRepoRelative(raw))
                .filter((p) => Boolean(p) && isPathExcludedByRules(p, rules));
            if (excluded.length > 0) {
                return {
                    ok: false,
                    detail: `待批补丁触及被 shadow_git 排除规则忽略的文件：${excluded.join(', ')}`,
                };
            }
        }
    }

    return { ok: true };
}

/**
 * 校验待批补丁路径是否全部落在 shadow_git 白名单与非排除范围内（--no-index 且 fail-closed）。
 * 通过附加强制排除哨兵路径保证正常路径下 `git check-ignore` 退出码恒为 0，
 * 避免 Windows 非零退出探测触发 PcaSvc，并同时核验 `info/exclude` 已生效。
 */
export async function checkPatchInsideShadowScope(
    repoGitDir: string,
    svnRoot: string,
    config: ShadowGitConfig,
    approvedPatchPaths: readonly string[],
    signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; detail: string; processTreeNotStopped?: boolean }> {
    const whitelistCheck = checkShadowWhitelist(config, approvedPatchPaths);
    if (!whitelistCheck.ok) return whitelistCheck;

    const normalizedInputs = approvedPatchPaths.map(toRepoRelative).filter(Boolean);
    const stdinPayload = `${[...normalizedInputs, CHECK_IGNORE_SENTINEL].join('\0')}\0`;
    const ignoreCheck = await runShadowGit(
        repoGitDir,
        svnRoot,
        ['check-ignore', '--no-index', '--stdin', '-z'],
        {
            input: stdinPayload,
            ...(signal ? { signal } : {}),
        },
    );
    if (ignoreCheck.processTreeStopped === false) {
        return {
            ok: false,
            processTreeNotStopped: true,
            detail: `核验 shadow_git 排除规则退出后无法确认进程树完全停止，已保留现场：${describeProcess(ignoreCheck)}`,
        };
    }
    if (ignoreCheck.timedOut || ignoreCheck.aborted || ignoreCheck.truncated) {
        return {
            ok: false,
            detail: `核验 shadow_git 排除规则中断或超限：${describeProcess(ignoreCheck)}`,
        };
    }
    if (ignoreCheck.code !== 0) {
        return {
            ok: false,
            detail: `核验 shadow_git 排除规则失败：${describeProcess(ignoreCheck)}`,
        };
    }
    const matched = ignoreCheck.stdout
        .split('\0')
        .map((s) => toRepoRelative(s))
        .filter(Boolean);
    if (!matched.includes(CHECK_IGNORE_SENTINEL)) {
        return {
            ok: false,
            detail: '核验 shadow_git 排除规则失败：强制排除哨兵未命中，info/exclude 可能未生效',
        };
    }
    const ignored = matched.filter((p) => p !== CHECK_IGNORE_SENTINEL);
    if (ignored.length > 0) {
        return {
            ok: false,
            detail: `待批补丁触及被 shadow_git 排除规则忽略的文件：${ignored.join(', ')}`,
        };
    }
    return { ok: true };
}
