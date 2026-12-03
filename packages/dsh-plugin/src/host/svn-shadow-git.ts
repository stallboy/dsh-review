/**
 * 原生 SVN 外部纯元数据影子 Git 引擎（SPEC §5.2.1）：
 * - 在项目工作副本外仅存储纯 Git 元数据（repo.git/ 与 meta.json），严禁向 SVN 工作副本内写入 .git/；
 * - 私有 repo.git/info/exclude 支持嵌套 include_paths 反选、默认大资源排除与建库/同步体积护栏；
 * - 支持常规增量同步与目录删除/跨机后按 svn_approval_source + svn cat 按需重建合成 Base；
 * - 全部 Git 命令强制携带 --git-dir + --work-tree 并隔离全局 gitconfig，物理无视项目内可能并存的 .git；
 * - 提供按归属精确还原句柄（仅撤销/删除本次尝试归属路径，绝不误删并发草稿）。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    realpath,
    rm,
    rmdir,
    stat,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SvnApprovalSource } from '@dsh-review/protocol';
import { detectPatchStrip, hasConflictMarkers } from './approval-merge.js';
import { readSvnApprovalBinding, svnApprovalBinding } from './approval-merge-snapshots.js';
import { hasSymlinkEscape } from './approval-preconditions.js';
import { isRepoRelativePath } from './invariants.js';
import { isAiReviewPath } from './patch.js';
import { defaultShadowGitConfig, loadReviewers, type ShadowGitConfig } from './reviewers.js';
import { atomicWriteJson, dshHome } from './settings.js';
import { runProcess, runProcessBuffer, tailLines } from './shell.js';
import {
    decodeXmlEntities,
    describeProcess,
    normalizeCommitPath,
    svn,
    svnLocaleEnv,
    toRepoRelative,
    VCS_TIMEOUT_MS,
} from './vcs-types.js';

const MAX_OUTPUT = 8 * 1024 * 1024;
const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// 不带尾斜杠以同时覆盖 .git 目录与 worktree/submodule 的 .git 指针文件。
const MANDATORY_EXCLUDES = [
    '.svn',
    '**/.svn',
    '.git',
    '**/.git',
    '.ai-review',
    '.tmp',
    'node_modules',
    '**/node_modules',
] as const;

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

export interface ShadowGitMeta {
    version: 1;
    svnRoot: string;
    svnUuid: string;
    relativeUrl: string;
    revMap: Record<string, string>;
    lastSvnRev: string | null;
    lastGitHead: string | null;
    configHash: string;
}

export interface ShadowGitHandle {
    readonly shadowDir: string;
    readonly repoGitDir: string;
    readonly ownedPaths: readonly string[];
    getHead(): Promise<string | null>;
    clearMergeState(): Promise<void>;
    /** 中止合并并仅还原/删除本次尝试归属的业务路径（动态计算新建文件含 Mode C 产物，绝不误删范围外并发草稿）。 */
    restoreOwned(): Promise<void>;
    /** 原生 svn commit 成功后推进影子 Git 主分支并记录新 svnRev 映射。 */
    advanceAfterCommit(newSvnRev: string): Promise<void>;
}

export type SvnShadowMergeResult =
    | { status: 'merged'; changedPaths: string[]; handle: ShadowGitHandle }
    | { status: 'conflict'; conflictPaths: string[]; detail: string; handle: ShadowGitHandle }
    | { status: 'invalid_candidate'; detail: string }
    | { status: 'source_mismatch'; detail: string }
    | { status: 'sync_failed'; detail: string }
    | { status: 'process_tree_not_stopped'; detail: string }
    | { status: 'restore_failed'; detail: string }
    | { status: 'unavailable'; detail: string };

/** 影子 Git 内部子进程退出后未能确认整个后代进程树停止时抛出，用于跨层 fail-closed 并保留现场。 */
class ShadowProcessTreeNotStoppedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ShadowProcessTreeNotStoppedError';
    }
}

function canonicalPath(p: string): string {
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

/** 校验外部影子 Git 存储目录严格位于项目工作副本之外且不包含项目目录本身。 */
export async function validateExternalShadowGitPath(
    svnRoot: string,
    shadowGitRoot?: string,
): Promise<
    | { ok: true; canonicalRoot: string; shadowDir: string; repoGitDir: string; metaPath: string }
    | { ok: false; detail: string }
> {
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
): Promise<{
    canonicalRoot: string;
    shadowDir: string;
    repoGitDir: string;
    metaPath: string;
}> {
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
    if (normalized.split('/').some((seg) => /^(?:\.git|\.svn|\.tmp|node_modules)$/i.test(seg)))
        return null;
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
 * - 先裁剪已被父白名单目录覆盖的冗余子路径，避免深度差 >= 2 时误发 `/parent/sub/*` 覆盖父目录白名单；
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
        // 裁剪已被更浅白名单目录完整覆盖的子目标（如 ["Assets", "Assets/Scripts/Core"] -> 保留 "Assets"）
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
                    // 路径尚未落盘时无尾斜杠规则同时匹配未来新增的文件或目录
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

function configDigest(config: ShadowGitConfig): string {
    return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

function shadowGitEnv(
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

async function runShadowGit(
    repoGitDir: string,
    svnRoot: string,
    args: string[],
    options?: { signal?: AbortSignal; env?: Record<string, string>; cwd?: string; input?: string },
) {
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
            maxBytes: MAX_OUTPUT,
            env: shadowGitEnv(repoGitDir, svnRoot, options?.env),
            killTreeOnExit: true,
            ...(options?.input !== undefined ? { input: options.input } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
        },
    );
}

async function readMeta(metaPath: string): Promise<ShadowGitMeta | null> {
    try {
        const text = await readFile(metaPath, 'utf8');
        const parsed = JSON.parse(text) as Partial<ShadowGitMeta>;
        if (
            parsed.version !== 1 ||
            typeof parsed.svnRoot !== 'string' ||
            typeof parsed.svnUuid !== 'string' ||
            typeof parsed.relativeUrl !== 'string' ||
            !parsed.revMap ||
            typeof parsed.revMap !== 'object'
        ) {
            return null;
        }
        return {
            version: 1,
            svnRoot: parsed.svnRoot,
            svnUuid: parsed.svnUuid,
            relativeUrl: parsed.relativeUrl,
            revMap: parsed.revMap as Record<string, string>,
            lastSvnRev: typeof parsed.lastSvnRev === 'string' ? parsed.lastSvnRev : null,
            lastGitHead: typeof parsed.lastGitHead === 'string' ? parsed.lastGitHead : null,
            configHash: typeof parsed.configHash === 'string' ? parsed.configHash : '',
        };
    } catch {
        return null;
    }
}

async function initFreshShadowRepo(
    shadowDir: string,
    repoGitDir: string,
    excludeContent: string,
    signal?: AbortSignal,
): Promise<void> {
    await rm(shadowDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
        () => undefined,
    );
    await mkdir(repoGitDir, { recursive: true });
    const env = {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(repoGitDir, 'dsh-no-global-config'),
        LC_ALL: 'C',
    };
    const init = await runProcess('git', ['init', '--bare', '-q', repoGitDir], {
        cwd: shadowDir,
        timeoutMs: VCS_TIMEOUT_MS,
        env,
        killTreeOnExit: true,
        ...(signal ? { signal } : {}),
    });
    if (init.processTreeStopped === false) {
        throw new ShadowProcessTreeNotStoppedError(
            `初始化外部影子 Git 退出后无法确认进程树完全停止，已保留现场：${describeProcess(init)}`,
        );
    }
    if (init.code !== 0) {
        throw new Error(`初始化外部影子 Git 失败：${describeProcess(init)}`);
    }
    for (const [key, val] of [
        ['core.bare', 'false'],
        ['core.autocrlf', 'false'],
        ['core.quotepath', 'false'],
        ['core.fsmonitor', 'false'],
        ['core.filemode', process.platform === 'win32' ? 'false' : 'true'],
        ['commit.gpgsign', 'false'],
    ] as const) {
        const cfg = await runProcess('git', [`--git-dir=${repoGitDir}`, 'config', key, val], {
            cwd: shadowDir,
            timeoutMs: VCS_TIMEOUT_MS,
            env,
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        });
        if (cfg.processTreeStopped === false) {
            throw new ShadowProcessTreeNotStoppedError(
                `配置外部影子 Git（${key}）退出后无法确认进程树完全停止，已保留现场：${describeProcess(cfg)}`,
            );
        }
        if (cfg.code !== 0) {
            throw new Error(`配置外部影子 Git（${key}）失败：${describeProcess(cfg)}`);
        }
    }
    await writeFile(path.join(repoGitDir, 'info', 'exclude'), excludeContent, 'utf8');
}

async function openOrCreateShadowRepo(params: {
    svnRoot: string;
    shadowGitRoot?: string;
    config: ShadowGitConfig;
    binding: { uuid: string; relativeUrl: string };
    signal?: AbortSignal;
}): Promise<{
    shadowDir: string;
    repoGitDir: string;
    metaPath: string;
    meta: ShadowGitMeta;
    freshlyCreated: boolean;
    configChanged: boolean;
}> {
    const { svnRoot, shadowGitRoot, config, binding, signal } = params;
    const resolved = await resolveShadowGitDir(svnRoot, shadowGitRoot);
    const excludeContent = await buildShadowExcludeContent(svnRoot, config);
    const cfgHash = configDigest(config);

    const existing = await readMeta(resolved.metaPath);
    const repoValid =
        existing !== null &&
        existing.svnRoot === resolved.canonicalRoot &&
        existing.svnUuid === binding.uuid &&
        existing.relativeUrl === binding.relativeUrl &&
        existsSync(path.join(resolved.repoGitDir, 'HEAD'));

    if (repoValid) {
        const configChanged =
            existing.configHash !== cfgHash ||
            !existsSync(path.join(resolved.repoGitDir, 'info', 'exclude'));
        if (configChanged) {
            await writeFile(
                path.join(resolved.repoGitDir, 'info', 'exclude'),
                excludeContent,
                'utf8',
            );
            existing.configHash = cfgHash;
            // SPEC §5.2.1：忽略/白名单规则变更后旧 revMap 映射的影子提交可能缺少新纳入路径，失效历史映射以便按需通过 svn cat 重建。
            existing.revMap = {};
            await atomicWriteJson(resolved.metaPath, existing);
        }
        return { ...resolved, meta: existing, freshlyCreated: false, configChanged };
    }

    await initFreshShadowRepo(resolved.shadowDir, resolved.repoGitDir, excludeContent, signal);
    const meta: ShadowGitMeta = {
        version: 1,
        svnRoot: resolved.canonicalRoot,
        svnUuid: binding.uuid,
        relativeUrl: binding.relativeUrl,
        revMap: {},
        lastSvnRev: null,
        lastGitHead: null,
        configHash: cfgHash,
    };
    await atomicWriteJson(resolved.metaPath, meta);
    return { ...resolved, meta, freshlyCreated: true, configChanged: true };
}

/** 建库与增量同步前按单文件/总文件数/总体积护栏预检，杜绝把大资源目录静默纳入影子 Git。 */
export async function checkShadowVolumeGuardrails(
    repoGitDir: string,
    svnRoot: string,
    config: ShadowGitConfig,
    signal?: AbortSignal,
): Promise<
    | { ok: true; totalFiles: number; totalBytes: number }
    | { ok: false; detail: string; processTreeNotStopped?: boolean }
> {
    const listed = await runShadowGit(
        repoGitDir,
        svnRoot,
        ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        { ...(signal ? { signal } : {}) },
    );
    if (listed.processTreeStopped === false) {
        return {
            ok: false,
            processTreeNotStopped: true,
            detail: `枚举影子 Git 纳入范围文件退出后无法确认进程树完全停止，已保留现场：${describeProcess(listed)}`,
        };
    }
    if (listed.code !== 0 || listed.truncated || listed.timedOut || listed.aborted) {
        return { ok: false, detail: `无法枚举影子 Git 纳入范围文件：${describeProcess(listed)}` };
    }
    const files = [
        ...new Set(
            listed.stdout
                .split('\0')
                .map((s) => toRepoRelative(s))
                .filter(Boolean),
        ),
    ];
    if (files.length > config.maxTotalFiles) {
        return {
            ok: false,
            detail: `SVN 影子 Git 纳入文件数（${String(files.length)}）超过上限 ${String(config.maxTotalFiles)}，请在 .ai-review/reviewers.yml 配置 shadow_git.include_paths 限定源码目录`,
        };
    }
    let totalBytes = 0;
    for (const rel of files) {
        const abs = path.join(svnRoot, rel);
        const st = await lstat(abs).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink()) continue;
        if (st.size > config.maxFileBytes) {
            return {
                ok: false,
                detail: `SVN 影子 Git 检测到超大文件 ${rel}（${String(st.size)} 字节 > 上限 ${String(config.maxFileBytes)} 字节），请在 .ai-review/reviewers.yml 配置 shadow_git.include_paths 或 exclude_paths`,
            };
        }
        totalBytes += st.size;
        if (totalBytes > config.maxTotalBytes) {
            return {
                ok: false,
                detail: `SVN 影子 Git 纳入总体积（>${String(config.maxTotalBytes)} 字节）超限，请在 .ai-review/reviewers.yml 配置 shadow_git.include_paths 限定源码目录`,
            };
        }
    }
    return { ok: true, totalFiles: files.length, totalBytes };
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
                    // 非 / 边界的 ** 不跨目录，按单段通配处理以对齐 gitignore 语义。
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
    // 按 gitignore 语义自浅入深核验祖先目录：任一祖先目录被排除时，其下文件不可被单独反选。
    for (let i = 1; i < parts.length; i += 1) {
        const dirPath = parts.slice(0, i).join('/');
        const dirName = parts[i - 1] ?? '';
        if (evaluate(dirPath, dirName, true)) return true;
    }
    return evaluate(relPath, parts[parts.length - 1] ?? relPath, false);
}

/**
 * 纯配置路径范围核验（AC-APPROVE-MERGE-01）：不创建外部影子 Git 目录、不扫描工作区。
 * 用于 SVN 批准首次修改业务工作区前及三方合并前统一拦截白名单外或命中 exclude_paths 的补丁。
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

/** 校验待批补丁路径是否全部落在 shadow_git 白名单与非排除范围内（--no-index 且 fail-closed）。 */
export async function checkPatchInsideShadowScope(
    repoGitDir: string,
    svnRoot: string,
    config: ShadowGitConfig,
    approvedPatchPaths: readonly string[],
    signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; detail: string; processTreeNotStopped?: boolean }> {
    const whitelistCheck = checkShadowWhitelist(config, approvedPatchPaths);
    if (!whitelistCheck.ok) return whitelistCheck;

    // 必须使用 --no-index，防止历史已跟踪文件被新增 exclude_paths 排除后误放行；任何异常退出均 fail-closed。
    const ignoreCheck = await runShadowGit(
        repoGitDir,
        svnRoot,
        ['check-ignore', '--no-index', '--stdin', '-z'],
        {
            input: `${approvedPatchPaths.map(toRepoRelative).join('\0')}\0`,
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
    if (ignoreCheck.code === 0) {
        const ignored = ignoreCheck.stdout
            .split('\0')
            .map((s) => toRepoRelative(s))
            .filter(Boolean);
        return {
            ok: false,
            detail: `待批补丁触及被 shadow_git 排除规则忽略的文件：${ignored.join(', ') || '(命中忽略规则)'}`,
        };
    }
    if (ignoreCheck.code !== 1) {
        return {
            ok: false,
            detail: `核验 shadow_git 排除规则失败：${describeProcess(ignoreCheck)}`,
        };
    }
    return { ok: true };
}

async function clearShadowMergeFiles(repoGitDir: string): Promise<void> {
    for (const marker of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE']) {
        await rm(path.join(repoGitDir, marker), { force: true });
    }
    if (existsSync(path.join(repoGitDir, 'MERGE_HEAD'))) {
        throw new Error('清理外部影子 Git MERGE_HEAD 失败');
    }
}

async function ensureMainBranchSynced(params: {
    repoGitDir: string;
    metaPath: string;
    svnRoot: string;
    meta: ShadowGitMeta;
    config: ShadowGitConfig;
    currentSvnRev: string;
    signal?: AbortSignal;
}): Promise<
    | { ok: true; head: string }
    | {
          ok: false;
          kind: 'invalid_candidate' | 'unavailable' | 'process_tree_not_stopped';
          detail: string;
      }
> {
    const { repoGitDir, metaPath, svnRoot, meta, config, currentSvnRev, signal } = params;

    // 清除前序异常中断可能遗留的 MERGE_HEAD，防止后续 commit 生成损坏的双父合并提交。
    await clearShadowMergeFiles(repoGitDir).catch(() => undefined);

    // 每次同步前均执行体积护栏预检，覆盖首次建库、白名单放宽及后续版本新增大文件。
    const guardrail = await checkShadowVolumeGuardrails(repoGitDir, svnRoot, config, signal);
    if (!guardrail.ok) {
        return guardrail.processTreeNotStopped
            ? { ok: false, kind: 'process_tree_not_stopped', detail: guardrail.detail }
            : { ok: false, kind: 'invalid_candidate', detail: guardrail.detail };
    }

    const sym = await runShadowGit(
        repoGitDir,
        svnRoot,
        ['symbolic-ref', 'HEAD', 'refs/heads/main'],
        { ...(signal ? { signal } : {}) },
    );
    if (sym.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `恢复影子 Git 主分支引用退出后无法确认进程树完全停止，已保留现场：${describeProcess(sym)}`,
        };
    }
    if (sym.code !== 0) {
        return {
            ok: false,
            kind: 'unavailable',
            detail: `恢复影子 Git 主分支引用失败：${describeProcess(sym)}`,
        };
    }
    if (meta.lastGitHead) {
        const upd = await runShadowGit(
            repoGitDir,
            svnRoot,
            ['update-ref', 'refs/heads/main', meta.lastGitHead],
            { ...(signal ? { signal } : {}) },
        );
        if (upd.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `对齐影子 Git 主分支提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(upd)}`,
            };
        }
        if (upd.code !== 0) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `对齐影子 Git 主分支提交失败：${describeProcess(upd)}`,
            };
        }
        const rt = await runShadowGit(repoGitDir, svnRoot, ['read-tree', meta.lastGitHead], {
            ...(signal ? { signal } : {}),
        });
        if (rt.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `加载影子 Git 主分支索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(rt)}`,
            };
        }
        if (rt.code !== 0) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `加载影子 Git 主分支索引失败：${describeProcess(rt)}`,
            };
        }
    } else {
        await rm(path.join(repoGitDir, 'index'), { force: true }).catch(() => undefined);
    }

    const add = await runShadowGit(repoGitDir, svnRoot, ['add', '-A'], {
        ...(signal ? { signal } : {}),
    });
    if (add.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `同步影子 Git 索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(add)}`,
        };
    }
    if (add.code !== 0) {
        return {
            ok: false,
            kind: 'unavailable',
            detail: `同步影子 Git 索引失败：${describeProcess(add)}`,
        };
    }

    const hasHead = meta.lastGitHead !== null;
    let head = meta.lastGitHead;
    let needCommit = !hasHead;
    if (hasHead) {
        const diff = await runShadowGit(repoGitDir, svnRoot, ['diff', '--cached', '--quiet'], {
            ...(signal ? { signal } : {}),
        });
        if (diff.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `核对影子 Git 暂存区差异退出后无法确认进程树完全停止，已保留现场：${describeProcess(diff)}`,
            };
        }
        if (diff.code !== 0 && diff.code !== 1) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `核对影子 Git 暂存区差异失败：${describeProcess(diff)}`,
            };
        }
        needCommit = diff.code === 1;
    }

    if (needCommit) {
        const commit = await runShadowGit(
            repoGitDir,
            svnRoot,
            ['commit', '-q', '--no-verify', '--allow-empty', '-m', `svn sync r${currentSvnRev}`],
            { ...(signal ? { signal } : {}) },
        );
        if (commit.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `写入影子 Git 快照提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(commit)}`,
            };
        }
        if (commit.code !== 0) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `写入影子 Git 快照提交失败：${describeProcess(commit)}`,
            };
        }
        const revRes = await runShadowGit(repoGitDir, svnRoot, ['rev-parse', 'HEAD'], {
            ...(signal ? { signal } : {}),
        });
        if (revRes.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `读取影子 Git HEAD 退出后无法确认进程树完全停止，已保留现场：${describeProcess(revRes)}`,
            };
        }
        if (revRes.code !== 0 || !revRes.stdout.trim()) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `读取影子 Git HEAD 失败：${describeProcess(revRes)}`,
            };
        }
        head = revRes.stdout.trim();
    }

    if (!head) {
        return { ok: false, kind: 'unavailable', detail: '无法取得影子 Git 基线提交' };
    }

    meta.lastSvnRev = currentSvnRev;
    meta.lastGitHead = head;
    meta.revMap[currentSvnRev] = head;
    await atomicWriteJson(metaPath, meta);
    return { ok: true, head };
}

/** 审查起点在当前 SVN 基线建立/推进外部影子 Git 快照（受体积护栏保护，失败时由批准阶段报 INVALID_CANDIDATE）。 */
export async function ensureSvnShadowBaseline(params: {
    svnRoot: string;
    currentSvnRev: string;
    shadowGitRoot?: string;
    config?: ShadowGitConfig;
    signal?: AbortSignal;
}): Promise<
    { ok: true; gitCommit: string } | { ok: false; detail: string; processTreeNotStopped?: boolean }
> {
    const { svnRoot, currentSvnRev, shadowGitRoot, signal } = params;
    let binding: Awaited<ReturnType<typeof readSvnApprovalBinding>>;
    try {
        binding = await readSvnApprovalBinding(svnRoot, signal);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('进程树未确认停止')) {
            return { ok: false, processTreeNotStopped: true, detail: message };
        }
        return { ok: false, detail: '无法读取 SVN 工作副本绑定信息' };
    }
    if (!binding) return { ok: false, detail: '无法读取 SVN 工作副本绑定信息' };
    const config =
        params.config ??
        (await loadReviewers(svnRoot)
            .then((r) => r.shadowGit)
            .catch(() => defaultShadowGitConfig()));
    try {
        const repo = await openOrCreateShadowRepo({
            svnRoot,
            ...(shadowGitRoot ? { shadowGitRoot } : {}),
            config,
            binding,
            ...(signal ? { signal } : {}),
        });
        const synced = await ensureMainBranchSynced({
            repoGitDir: repo.repoGitDir,
            metaPath: repo.metaPath,
            svnRoot,
            meta: repo.meta,
            config,
            currentSvnRev,
            ...(signal ? { signal } : {}),
        });
        if (!synced.ok) {
            return synced.kind === 'process_tree_not_stopped'
                ? { ok: false, processTreeNotStopped: true, detail: synced.detail }
                : { ok: false, detail: synced.detail };
        }
        return { ok: true, gitCommit: synced.head };
    } catch (error) {
        if (error instanceof ShadowProcessTreeNotStoppedError) {
            return { ok: false, processTreeNotStopped: true, detail: error.message };
        }
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
}

async function hashBufferToGitBlob(
    repoGitDir: string,
    content: Buffer,
    signal?: AbortSignal,
): Promise<string> {
    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-shadow-blob-'));
    try {
        const file = path.join(scratch, 'blob.bin');
        await writeFile(file, content);
        const res = await runProcess(
            'git',
            [`--git-dir=${repoGitDir}`, 'hash-object', '-w', '--', file],
            {
                cwd: scratch,
                timeoutMs: VCS_TIMEOUT_MS,
                env: {
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_CONFIG_GLOBAL: path.join(repoGitDir, 'dsh-no-global-config'),
                    LC_ALL: 'C',
                },
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (res.processTreeStopped === false) {
            throw new ShadowProcessTreeNotStoppedError(
                `写入影子 Git blob 退出后无法确认进程树完全停止，已保留现场：${describeProcess(res)}`,
            );
        }
        const oid = res.stdout.trim();
        if (res.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(oid)) {
            throw new Error(`写入影子 Git blob 失败：${describeProcess(res)}`);
        }
        return oid;
    } finally {
        await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
}

async function buildTreeFromEntries(
    repoGitDir: string,
    entries: Array<{ path: string; mode: '100644' | '100755'; blob: string }>,
    signal?: AbortSignal,
): Promise<string> {
    if (entries.length === 0) return EMPTY_TREE_OID;
    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-shadow-tree-'));
    try {
        const tempIndex = path.join(scratch, 'index');
        const env = {
            GIT_DIR: repoGitDir,
            GIT_INDEX_FILE: tempIndex,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: path.join(repoGitDir, 'dsh-no-global-config'),
            LC_ALL: 'C',
        };
        for (const entry of entries) {
            const upd = await runProcess(
                'git',
                [
                    'update-index',
                    '--add',
                    '--cacheinfo',
                    `${entry.mode},${entry.blob},${entry.path}`,
                ],
                {
                    cwd: scratch,
                    timeoutMs: VCS_TIMEOUT_MS,
                    env,
                    killTreeOnExit: true,
                    ...(signal ? { signal } : {}),
                },
            );
            if (upd.processTreeStopped === false) {
                throw new ShadowProcessTreeNotStoppedError(
                    `构建合成树索引（${entry.path}）退出后无法确认进程树完全停止，已保留现场：${describeProcess(upd)}`,
                );
            }
            if (upd.code !== 0) {
                throw new Error(`构建合成树索引失败（${entry.path}）：${describeProcess(upd)}`);
            }
        }
        const treeRes = await runProcess('git', ['write-tree'], {
            cwd: scratch,
            timeoutMs: VCS_TIMEOUT_MS,
            env,
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        });
        if (treeRes.processTreeStopped === false) {
            throw new ShadowProcessTreeNotStoppedError(
                `写出合成树退出后无法确认进程树完全停止，已保留现场：${describeProcess(treeRes)}`,
            );
        }
        const oid = treeRes.stdout.trim();
        if (treeRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(oid)) {
            throw new Error(`写出合成树失败：${describeProcess(treeRes)}`);
        }
        return oid;
    } finally {
        await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
}

/**
 * 影子 Git 被删或跨机迁移时，按需通过 `svn cat -r <Base>` 拉取补丁触及文件构造合成 Base 与子提交 Current，
 * 确保 `merge-base(Current, P_k) == Base`。严格拦截祖先符号链接逃逸与 svn:special。
 */
async function buildSyntheticBaseAndCurrent(params: {
    repoGitDir: string;
    svnRoot: string;
    baseRevision: string;
    currentSvnRev: string;
    approvedPatchPaths: readonly string[];
    signal?: AbortSignal;
}): Promise<
    | { ok: true; baseCommit: string; currentCommit: string }
    | {
          ok: false;
          kind: 'invalid_candidate' | 'sync_failed' | 'unavailable' | 'process_tree_not_stopped';
          detail: string;
      }
> {
    const { repoGitDir, svnRoot, baseRevision, currentSvnRev, approvedPatchPaths, signal } = params;
    const normalizedPaths = [...new Set(approvedPatchPaths.map(toRepoRelative).filter(Boolean))];
    if (await hasSymlinkEscape(svnRoot, normalizedPaths)) {
        return {
            ok: false,
            kind: 'invalid_candidate',
            detail: 'SVN 补丁路径包含符号链接或目录逃逸，已拒绝按需重建 Base',
        };
    }

    const urlRes = await svn(svnRoot, ['info', '--show-item', 'url', '--', '.']);
    if (urlRes.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `读取 SVN 工作副本 URL 退出后无法确认进程树完全停止，已保留现场：${describeProcess(urlRes)}`,
        };
    }
    if (urlRes.code !== 0 || !urlRes.stdout.trim()) {
        return {
            ok: false,
            kind: 'sync_failed',
            detail: `无法读取 SVN 工作副本 URL：${describeProcess(urlRes)}`,
        };
    }
    const baseUrl = urlRes.stdout.trim().replace(/\/$/, '');

    // 验证远端 baseRevision 可达
    const revCheck = await svn(svnRoot, [
        'info',
        '-r',
        baseRevision,
        '--',
        `${baseUrl}@${baseRevision}`,
    ]);
    if (revCheck.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `访问 SVN 远端历史版本 r${baseRevision} 退出后无法确认进程树完全停止，已保留现场：${describeProcess(revCheck)}`,
        };
    }
    if (revCheck.code !== 0) {
        return {
            ok: false,
            kind: 'sync_failed',
            detail: `无法访问 SVN 远端历史版本 r${baseRevision}：${describeProcess(revCheck)}`,
        };
    }

    const baseEntries: Array<{ path: string; mode: '100644' | '100755'; blob: string }> = [];
    const currentEntries: Array<{ path: string; mode: '100644' | '100755'; blob: string }> = [];

    try {
        for (const rel of normalizedPaths) {
            const fileUrl = `${baseUrl}/${rel.split('/').map(encodeURIComponent).join('/')}@${baseRevision}`;
            const cat = await runProcessBuffer(
                'svn',
                [
                    '--non-interactive',
                    'cat',
                    '--ignore-keywords',
                    '-r',
                    baseRevision,
                    '--',
                    fileUrl,
                ],
                {
                    cwd: svnRoot,
                    timeoutMs: VCS_TIMEOUT_MS,
                    maxBytes: MAX_OUTPUT,
                    env: svnLocaleEnv(),
                    killTreeOnExit: true,
                    ...(signal ? { signal } : {}),
                },
            );
            if (cat.processTreeStopped === false) {
                return {
                    ok: false,
                    kind: 'process_tree_not_stopped',
                    detail: `拉取 SVN r${baseRevision} 历史文件 ${rel} 退出后无法确认进程树完全停止，已保留现场`,
                };
            }
            if (cat.timedOut || cat.aborted || cat.overflowed) {
                return {
                    ok: false,
                    kind: 'sync_failed',
                    detail: `拉取 SVN r${baseRevision} 历史文件 ${rel} 超时或超限`,
                };
            }
            if (cat.code === 0) {
                const specialProp = await svn(svnRoot, [
                    'propget',
                    'svn:special',
                    '-r',
                    baseRevision,
                    '--',
                    fileUrl,
                ]);
                if (specialProp.processTreeStopped === false) {
                    return {
                        ok: false,
                        kind: 'process_tree_not_stopped',
                        detail: `读取 SVN 历史文件 ${rel} 特殊属性退出后无法确认进程树完全停止，已保留现场：${describeProcess(specialProp)}`,
                    };
                }
                if (specialProp.code === 0 && specialProp.stdout.trim().length > 0) {
                    return {
                        ok: false,
                        kind: 'invalid_candidate',
                        detail: `SVN 历史文件 ${rel} 含 svn:special 特殊链接属性，禁止合并`,
                    };
                }
                // Windows 固定 100644 与本地工作副本一致，避免产生 100755 -> 100644 虚假模式漂移。
                let mode: '100644' | '100755' = '100644';
                if (process.platform !== 'win32') {
                    const execProp = await svn(svnRoot, [
                        'propget',
                        'svn:executable',
                        '-r',
                        baseRevision,
                        '--',
                        fileUrl,
                    ]);
                    if (execProp.processTreeStopped === false) {
                        return {
                            ok: false,
                            kind: 'process_tree_not_stopped',
                            detail: `读取 SVN 历史文件 ${rel} 可执行属性退出后无法确认进程树完全停止，已保留现场：${describeProcess(execProp)}`,
                        };
                    }
                    if (execProp.code === 0 && execProp.stdout.trim().length > 0) mode = '100755';
                }
                const blob = await hashBufferToGitBlob(repoGitDir, cat.stdout, signal);
                baseEntries.push({ path: rel, mode, blob });
            } else if (
                !/W160013|E160013|W155010|E155010|E200009|was not found|does not exist|not found/i.test(
                    cat.stderr,
                )
            ) {
                return {
                    ok: false,
                    kind: 'sync_failed',
                    detail: `拉取 SVN r${baseRevision} 历史文件 ${rel} 失败：${cat.stderr.trim()}`,
                };
            }

            const abs = path.join(svnRoot, rel);
            const st = await lstat(abs).catch((error: NodeJS.ErrnoException) =>
                error.code === 'ENOENT' ? null : 'error',
            );
            if (st === 'error') {
                return {
                    ok: false,
                    kind: 'unavailable',
                    detail: `无法读取当前工作副本路径状态：${rel}`,
                };
            }
            if (st !== null) {
                if (st.isSymbolicLink() || !st.isFile()) {
                    return {
                        ok: false,
                        kind: 'invalid_candidate',
                        detail: `当前工作副本路径不是普通文件（拒绝符号链接/目录）：${rel}`,
                    };
                }
                const curBytes = await readFile(abs);
                const blob = await hashBufferToGitBlob(repoGitDir, curBytes, signal);
                const mode: '100644' | '100755' =
                    process.platform !== 'win32' && (st.mode & 0o111) !== 0 ? '100755' : '100644';
                currentEntries.push({ path: rel, mode, blob });
            }
        }

        const baseTree = await buildTreeFromEntries(repoGitDir, baseEntries, signal);
        const currentTree = await buildTreeFromEntries(repoGitDir, currentEntries, signal);
        const env = shadowGitEnv(repoGitDir, svnRoot);

        const baseCommitRes = await runProcess(
            'git',
            [
                `--git-dir=${repoGitDir}`,
                'commit-tree',
                baseTree,
                '-m',
                `synthetic svn base r${baseRevision}`,
            ],
            {
                cwd: svnRoot,
                timeoutMs: VCS_TIMEOUT_MS,
                env,
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (baseCommitRes.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `构造合成 Base 提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(baseCommitRes)}`,
            };
        }
        const baseCommit = baseCommitRes.stdout.trim();
        if (baseCommitRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `构造合成 Base 提交失败：${describeProcess(baseCommitRes)}`,
            };
        }

        const curCommitRes = await runProcess(
            'git',
            [
                `--git-dir=${repoGitDir}`,
                'commit-tree',
                currentTree,
                '-p',
                baseCommit,
                '-m',
                `synthetic svn current r${currentSvnRev}`,
            ],
            {
                cwd: svnRoot,
                timeoutMs: VCS_TIMEOUT_MS,
                env,
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (curCommitRes.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `构造合成 Current 提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(curCommitRes)}`,
            };
        }
        const currentCommit = curCommitRes.stdout.trim();
        if (curCommitRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(currentCommit)) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `构造合成 Current 提交失败：${describeProcess(curCommitRes)}`,
            };
        }

        return { ok: true, baseCommit, currentCommit };
    } catch (error) {
        if (error instanceof ShadowProcessTreeNotStoppedError) {
            return { ok: false, kind: 'process_tree_not_stopped', detail: error.message };
        }
        return {
            ok: false,
            kind: 'unavailable',
            detail: error instanceof Error ? error.message : String(error),
        };
    }
}

function createShadowHandle(params: {
    shadowDir: string;
    repoGitDir: string;
    metaPath: string;
    svnRoot: string;
    meta: ShadowGitMeta;
    config: ShadowGitConfig;
    ownedPaths: string[];
    existedBefore: ReadonlySet<string>;
    dirsExistedBefore: ReadonlySet<string>;
}): ShadowGitHandle {
    const {
        shadowDir,
        repoGitDir,
        metaPath,
        svnRoot,
        meta,
        config,
        ownedPaths,
        existedBefore,
        dirsExistedBefore,
    } = params;

    const getHead = async (): Promise<string | null> => {
        const res = await runShadowGit(repoGitDir, svnRoot, ['rev-parse', 'HEAD']);
        if (res.processTreeStopped === false) return null;
        return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : null;
    };

    const clearMergeState = async (): Promise<void> => {
        await clearShadowMergeFiles(repoGitDir);
        const sym = await runShadowGit(repoGitDir, svnRoot, [
            'symbolic-ref',
            'HEAD',
            'refs/heads/main',
        ]);
        if (sym.processTreeStopped === false) {
            throw new ShadowProcessTreeNotStoppedError(
                `恢复影子 Git HEAD 符号引用退出后无法确认进程树完全停止，已保留现场：${describeProcess(sym)}`,
            );
        }
        if (sym.code !== 0) {
            throw new Error(`恢复影子 Git HEAD 符号引用失败：${describeProcess(sym)}`);
        }
        if (meta.lastGitHead) {
            const upd = await runShadowGit(repoGitDir, svnRoot, [
                'update-ref',
                'refs/heads/main',
                meta.lastGitHead,
            ]);
            if (upd.processTreeStopped === false) {
                throw new ShadowProcessTreeNotStoppedError(
                    `恢复影子 Git 主分支引用退出后无法确认进程树完全停止，已保留现场：${describeProcess(upd)}`,
                );
            }
            if (upd.code !== 0)
                throw new Error(`恢复影子 Git 主分支引用失败：${describeProcess(upd)}`);
            const rt = await runShadowGit(repoGitDir, svnRoot, ['read-tree', meta.lastGitHead]);
            if (rt.processTreeStopped === false) {
                throw new ShadowProcessTreeNotStoppedError(
                    `恢复影子 Git 索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(rt)}`,
                );
            }
            if (rt.code !== 0) throw new Error(`恢复影子 Git 索引失败：${describeProcess(rt)}`);
        } else {
            await rm(path.join(repoGitDir, 'index'), { force: true });
        }
    };

    const restoreOwned = async (): Promise<void> => {
        // 1. 清理外部影子 Git 合并态（不使用 git clean，避免触碰工作区并发草稿）
        if (existsSync(path.join(repoGitDir, 'MERGE_HEAD'))) {
            const aborted = await runShadowGit(repoGitDir, svnRoot, ['merge', '--abort']);
            if (aborted.processTreeStopped === false) {
                throw new ShadowProcessTreeNotStoppedError(
                    `中止外部影子 Git 合并退出后无法确认进程树完全停止，已保留现场：${describeProcess(aborted)}`,
                );
            }
            if (aborted.code !== 0) {
                throw new Error(`中止外部影子 Git 合并失败：${describeProcess(aborted)}`);
            }
        }
        await clearMergeState();

        // 2. 动态收集本次尝试期间（含 Mode C）在 ownedPaths 内新建的文件与子目录
        const uniqueOwned = [...new Set(ownedPaths.map(toRepoRelative).filter(Boolean))];
        const createdFiles: string[] = [];
        const createdDirs = new Set<string>();
        const existingAncestors = new Set<string>();
        for (const rel of uniqueOwned) {
            if (!existedBefore.has(rel) && existsSync(path.join(svnRoot, rel)))
                createdFiles.push(rel);
            const parts = rel.split('/');
            for (let i = 1; i < parts.length; i += 1) {
                const dirRel = parts.slice(0, i).join('/');
                if (dirsExistedBefore.has(dirRel)) {
                    existingAncestors.add(dirRel);
                } else if (existsSync(path.join(svnRoot, dirRel))) {
                    createdDirs.add(dirRel);
                }
            }
        }

        // 3. 先按由浅入深还原既有父目录（覆盖补丁删除目录下最后一个文件导致空目录被移除的场景），再还原归属文件
        const revertTargets = [...new Set([...existingAncestors, ...uniqueOwned])].sort(
            (a, b) => a.split('/').length - b.split('/').length,
        );
        for (const rel of revertTargets) {
            const peg = rel.includes('@') ? `${rel}@` : rel;
            const reverted = await svn(svnRoot, ['revert', '--depth', 'empty', '--', peg]);
            if (reverted.processTreeStopped === false) {
                throw new ShadowProcessTreeNotStoppedError(
                    `SVN 按归属还原 ${rel} 退出后无法确认进程树完全停止，已保留现场：${describeProcess(reverted)}`,
                );
            }
            if (
                reverted.code !== 0 &&
                !/W155007|W155010|E155007|E155010|is not a working copy|was not found|Skipped/i.test(
                    reverted.stderr,
                )
            ) {
                throw new Error(`SVN 按归属还原 ${rel} 失败：${describeProcess(reverted)}`);
            }
        }

        // 4. 由深至浅删除本次尝试在归属范围内新增的未追踪文件与空目录（范围外并发草稿毫发无损）
        for (const rel of createdFiles.sort((a, b) => b.split('/').length - a.split('/').length)) {
            await rm(path.join(svnRoot, rel), { force: true });
        }
        for (const relDir of [...createdDirs].sort(
            (a, b) => b.split('/').length - a.split('/').length,
        )) {
            await rmdir(path.join(svnRoot, relDir)).catch(() => undefined);
        }
    };

    const advanceAfterCommit = async (newSvnRev: string): Promise<void> => {
        const synced = await ensureMainBranchSynced({
            repoGitDir,
            metaPath,
            svnRoot,
            meta,
            config,
            currentSvnRev: newSvnRev,
        });
        if (!synced.ok) {
            if (synced.kind === 'process_tree_not_stopped') {
                throw new ShadowProcessTreeNotStoppedError(synced.detail);
            }
            throw new Error(synced.detail);
        }
    };

    return {
        shadowDir,
        repoGitDir,
        ownedPaths,
        getHead,
        clearMergeState,
        restoreOwned,
        advanceAfterCommit,
    };
}

/**
 * 原生 SVN 外部纯元数据影子 Git 三方合并（SPEC §5.2.1）：
 * 1. 校验外部隔离路径、白名单、体积护栏与 svn_approval_source；
 * 2. 命中 revMap 则走常规增量同步，缺失则按需经 svn cat 构建合成 Base → Current；
 * 3. 临时 GIT_INDEX_FILE 构造 P_k，执行 `git --git-dir=... --work-tree=<svnRoot> merge --no-commit --no-ff <P_k>`；
 * 4. 干净合并则核验范围并清理 MERGE_HEAD；真实冲突则保留标准冲突标记返回 conflict + 归属还原句柄。
 */
export async function mergeSvnPatchWithShadowGit(params: {
    svnRoot: string;
    shadowGitRoot?: string;
    config?: ShadowGitConfig;
    baseRevision: string;
    preSvnRev: string;
    patchBytes: Buffer;
    patchText: string;
    approvedPatchPaths: readonly string[];
    svnApprovalSource?: SvnApprovalSource;
    signal?: AbortSignal;
}): Promise<SvnShadowMergeResult> {
    const {
        svnRoot,
        shadowGitRoot,
        baseRevision,
        preSvnRev,
        patchBytes,
        patchText,
        approvedPatchPaths,
        svnApprovalSource,
        signal,
    } = params;

    const baseRev = baseRevision.trim();
    const curRev = preSvnRev.trim();
    if (!/^\d+$/.test(baseRev) || !/^\d+$/.test(curRev)) {
        return {
            status: 'source_mismatch',
            detail: `无效的 SVN 基线版本号（base=${baseRev}，current=${curRev}）`,
        };
    }
    if (Number(baseRev) > Number(curRev)) {
        return {
            status: 'source_mismatch',
            detail: `补丁基准 r${baseRev} 高于当前 SVN 工作副本基线 r${curRev}`,
        };
    }

    let binding: Awaited<ReturnType<typeof readSvnApprovalBinding>>;
    try {
        binding = await readSvnApprovalBinding(svnRoot, signal);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('进程树未确认停止')) {
            return { status: 'process_tree_not_stopped', detail: message };
        }
        return { status: 'sync_failed', detail: '无法读取当前 SVN 工作副本的仓库 UUID 与相对 URL' };
    }
    if (!binding) {
        return { status: 'sync_failed', detail: '无法读取当前 SVN 工作副本的仓库 UUID 与相对 URL' };
    }
    const sourceBinding = svnApprovalBinding(svnApprovalSource);
    if (
        sourceBinding &&
        (sourceBinding.uuid !== binding.uuid || sourceBinding.relativeUrl !== binding.relativeUrl)
    ) {
        return {
            status: 'source_mismatch',
            detail: `补丁 svn_approval_source（${sourceBinding.relativeUrl}）与当前 SVN 工作副本（${binding.relativeUrl}）不一致`,
        };
    }

    const config =
        params.config ??
        (await loadReviewers(svnRoot)
            .then((r) => r.shadowGit)
            .catch(() => defaultShadowGitConfig()));
    const pathGuard = await validateExternalShadowGitPath(svnRoot, shadowGitRoot);
    if (!pathGuard.ok) {
        return { status: 'invalid_candidate', detail: pathGuard.detail };
    }

    let repo: Awaited<ReturnType<typeof openOrCreateShadowRepo>>;
    try {
        repo = await openOrCreateShadowRepo({
            svnRoot,
            ...(shadowGitRoot ? { shadowGitRoot } : {}),
            config,
            binding,
            ...(signal ? { signal } : {}),
        });
    } catch (error) {
        if (error instanceof ShadowProcessTreeNotStoppedError) {
            return { status: 'process_tree_not_stopped', detail: error.message };
        }
        return {
            status: 'unavailable',
            detail: error instanceof Error ? error.message : String(error),
        };
    }

    const scopeCheck = await checkPatchInsideShadowScope(
        repo.repoGitDir,
        svnRoot,
        config,
        approvedPatchPaths,
        signal,
    );
    if (!scopeCheck.ok) {
        return scopeCheck.processTreeNotStopped
            ? { status: 'process_tree_not_stopped', detail: scopeCheck.detail }
            : { status: 'invalid_candidate', detail: scopeCheck.detail };
    }

    // 首次建库、配置变更或按需重建前强制执行体积护栏预检
    if (repo.meta.lastGitHead === null || repo.configChanged) {
        const guardrail = await checkShadowVolumeGuardrails(
            repo.repoGitDir,
            svnRoot,
            config,
            signal,
        );
        if (!guardrail.ok) {
            return guardrail.processTreeNotStopped
                ? { status: 'process_tree_not_stopped', detail: guardrail.detail }
                : { status: 'invalid_candidate', detail: guardrail.detail };
        }
    }

    // 判定走常规 revMap 路径还是按需重建合成 Base 路径
    let baseCommit: string | null = null;
    let targetHeadCommit: string | null = null;
    let usingSynthetic = false;

    const mappedBase = repo.meta.revMap[baseRev];
    if (mappedBase) {
        const exists = await runShadowGit(
            repo.repoGitDir,
            svnRoot,
            ['cat-file', '-e', `${mappedBase}^{commit}`],
            { ...(signal ? { signal } : {}) },
        );
        if (exists.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `核验影子 Git 基线提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(exists)}`,
            };
        }
        if (exists.code === 0) {
            const synced = await ensureMainBranchSynced({
                repoGitDir: repo.repoGitDir,
                metaPath: repo.metaPath,
                svnRoot,
                meta: repo.meta,
                config,
                currentSvnRev: curRev,
                ...(signal ? { signal } : {}),
            });
            if (!synced.ok) {
                if (synced.kind === 'process_tree_not_stopped') {
                    return { status: 'process_tree_not_stopped', detail: synced.detail };
                }
                return synced.kind === 'invalid_candidate'
                    ? { status: 'invalid_candidate', detail: synced.detail }
                    : { status: 'unavailable', detail: synced.detail };
            }
            const isAnc = await runShadowGit(
                repo.repoGitDir,
                svnRoot,
                ['merge-base', '--is-ancestor', mappedBase, synced.head],
                { ...(signal ? { signal } : {}) },
            );
            if (isAnc.processTreeStopped === false) {
                return {
                    status: 'process_tree_not_stopped',
                    detail: `核验影子 Git 祖先链退出后无法确认进程树完全停止，已保留现场：${describeProcess(isAnc)}`,
                };
            }
            if (isAnc.code === 0) {
                baseCommit = mappedBase;
                targetHeadCommit = synced.head;
            }
        }
    }

    if (!baseCommit || !targetHeadCommit) {
        if (!sourceBinding) {
            return {
                status: 'source_mismatch',
                detail: '影子 Git 缺少该基准映射且补丁未记录可核验的 svn_approval_source',
            };
        }
        const synthetic = await buildSyntheticBaseAndCurrent({
            repoGitDir: repo.repoGitDir,
            svnRoot,
            baseRevision: baseRev,
            currentSvnRev: curRev,
            approvedPatchPaths,
            ...(signal ? { signal } : {}),
        });
        if (!synthetic.ok) {
            if (synthetic.kind === 'process_tree_not_stopped')
                return { status: 'process_tree_not_stopped', detail: synthetic.detail };
            if (synthetic.kind === 'invalid_candidate')
                return { status: 'invalid_candidate', detail: synthetic.detail };
            return synthetic.kind === 'sync_failed'
                ? { status: 'sync_failed', detail: synthetic.detail }
                : { status: 'unavailable', detail: synthetic.detail };
        }
        baseCommit = synthetic.baseCommit;
        targetHeadCommit = synthetic.currentCommit;
        usingSynthetic = true;
    }

    // 记录合并前目标路径及祖先目录的存在性，用于失败时按归属精确删除新增未追踪文件与目录
    const normalizedApproved = [...new Set(approvedPatchPaths.map(toRepoRelative).filter(Boolean))];
    const existedBefore = new Set<string>();
    const dirsExistedBefore = new Set<string>();
    for (const rel of normalizedApproved) {
        if (existsSync(path.join(svnRoot, rel))) existedBefore.add(rel);
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i += 1) {
            const dirRel = parts.slice(0, i).join('/');
            if (existsSync(path.join(svnRoot, dirRel))) dirsExistedBefore.add(dirRel);
        }
    }

    // 立足 baseCommit 在临时 GIT_INDEX_FILE 上构造临时补丁提交 P_k
    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-svn-shadow-pk-'));
    let pkOid = '';
    try {
        const tempIndex = path.join(scratch, 'index');
        const tempPatchFile = path.join(scratch, 'reviewed.patch');
        await writeFile(tempPatchFile, patchBytes);

        const tempEnv: Record<string, string> = {
            GIT_DIR: repo.repoGitDir,
            GIT_INDEX_FILE: tempIndex,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: path.join(repo.repoGitDir, 'dsh-no-global-config'),
            GIT_AUTHOR_NAME: 'dsh-review',
            GIT_AUTHOR_EMAIL: 'dsh-review@local',
            GIT_COMMITTER_NAME: 'dsh-review',
            GIT_COMMITTER_EMAIL: 'dsh-review@local',
            LC_ALL: 'C',
        };
        const runTemp = (args: string[]) =>
            runProcess(
                'git',
                [
                    '--no-optional-locks',
                    '-c',
                    'core.quotepath=false',
                    '-c',
                    'color.ui=false',
                    ...args,
                ],
                {
                    cwd: scratch,
                    timeoutMs: VCS_TIMEOUT_MS,
                    maxBytes: MAX_OUTPUT,
                    env: tempEnv,
                    killTreeOnExit: true,
                    ...(signal ? { signal } : {}),
                },
            );

        const readTree = await runTemp(['read-tree', baseCommit]);
        if (readTree.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `加载影子 Base 到临时索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(readTree)}`,
            };
        }
        if (readTree.code !== 0) {
            return {
                status: 'unavailable',
                detail: `加载影子 Base 到临时索引失败：${describeProcess(readTree)}`,
            };
        }
        const strip = detectPatchStrip(patchText);
        const applied = await runTemp([
            '-c',
            'apply.whitespace=nowarn',
            'apply',
            '--cached',
            strip,
            '--binary',
            '--',
            tempPatchFile,
        ]);
        if (applied.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `影子 Base 临时索引应用补丁退出后无法确认进程树完全停止，已保留现场：${describeProcess(applied)}`,
            };
        }
        if (applied.aborted || applied.timedOut) {
            return {
                status: 'unavailable',
                detail: `影子 Base 临时索引应用补丁超时或中断：${describeProcess(applied)}`,
            };
        }
        if (applied.code !== 0) {
            return {
                status: 'invalid_candidate',
                detail: `补丁无法在其声明的 SVN Base(r${baseRev}) 上严格应用：${tailLines(describeProcess(applied), 40)}`,
            };
        }
        const treeRes = await runTemp(['write-tree']);
        if (treeRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `写出影子补丁树退出后无法确认进程树完全停止，已保留现场：${describeProcess(treeRes)}`,
            };
        }
        const treeOid = treeRes.stdout.trim();
        if (treeRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(treeOid)) {
            return {
                status: 'unavailable',
                detail: `写出影子补丁树失败：${describeProcess(treeRes)}`,
            };
        }
        const diffTree = await runTemp([
            'diff-tree',
            '-r',
            '--name-only',
            '-z',
            baseCommit,
            treeOid,
        ]);
        if (diffTree.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `核对影子补丁树差异退出后无法确认进程树完全停止，已保留现场：${describeProcess(diffTree)}`,
            };
        }
        const allowedSet = new Set(normalizedApproved);
        const pkChanged = diffTree.stdout
            .split('\0')
            .map((s) => toRepoRelative(s))
            .filter(Boolean);
        if (
            diffTree.code !== 0 ||
            pkChanged.length === 0 ||
            pkChanged.some((p) => !allowedSet.has(p) || isAiReviewPath(p))
        ) {
            return {
                status: 'invalid_candidate',
                detail: `补丁在 SVN Base 上产生的变更为空或超出获批补丁范围：${pkChanged.join(', ') || '(空)'}`,
            };
        }
        const commitRes = await runTemp([
            'commit-tree',
            treeOid,
            '-p',
            baseCommit,
            '-m',
            'dsh-review svn shadow temp patch',
        ]);
        if (commitRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `构造影子补丁提交 P_k 退出后无法确认进程树完全停止，已保留现场：${describeProcess(commitRes)}`,
            };
        }
        pkOid = commitRes.stdout.trim();
        if (commitRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(pkOid)) {
            return {
                status: 'unavailable',
                detail: `构造影子补丁提交 P_k 失败：${describeProcess(commitRes)}`,
            };
        }
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
            () => undefined,
        );
    }

    // 将影子 Git HEAD 与索引对齐至 targetHeadCommit，随后直接对项目工作副本 svnRoot 执行原生三方合并
    await clearShadowMergeFiles(repo.repoGitDir).catch(() => undefined);
    if (usingSynthetic) {
        const updHead = await runShadowGit(
            repo.repoGitDir,
            svnRoot,
            ['update-ref', '--no-deref', 'HEAD', targetHeadCommit],
            { ...(signal ? { signal } : {}) },
        );
        if (updHead.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `切换影子 Git 合成基线 HEAD 退出后无法确认进程树完全停止，已保留现场：${describeProcess(updHead)}`,
            };
        }
        if (updHead.code !== 0) {
            return {
                status: 'unavailable',
                detail: `切换影子 Git 合成基线 HEAD 失败：${describeProcess(updHead)}`,
            };
        }
        const rtCur = await runShadowGit(
            repo.repoGitDir,
            svnRoot,
            ['read-tree', targetHeadCommit],
            { ...(signal ? { signal } : {}) },
        );
        if (rtCur.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `加载影子 Git 合成基线索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(rtCur)}`,
            };
        }
        if (rtCur.code !== 0) {
            return {
                status: 'unavailable',
                detail: `加载影子 Git 合成基线索引失败：${describeProcess(rtCur)}`,
            };
        }
    }

    const mergeRes = await runShadowGit(
        repo.repoGitDir,
        svnRoot,
        ['-c', 'rerere.enabled=false', 'merge', '--no-commit', '--no-ff', pkOid],
        { ...(signal ? { signal } : {}) },
    );
    if (mergeRes.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: 'SVN 影子 Git 三方合并退出后未能确认进程树完全停止，已保留现场',
        };
    }

    const handle = createShadowHandle({
        shadowDir: repo.shadowDir,
        repoGitDir: repo.repoGitDir,
        metaPath: repo.metaPath,
        svnRoot,
        meta: repo.meta,
        config,
        ownedPaths: normalizedApproved,
        existedBefore,
        dirsExistedBefore,
    });

    // I19：严禁吞掉按归属还原异常，还原失败或进程树未停均须明确上抛以转入 RECOVERY_REQUIRED。
    const tryRestoreOwned = async (): Promise<
        | { ok: true }
        | { ok: false; kind: 'process_tree_not_stopped' | 'restore_failed'; detail: string }
    > => {
        try {
            await handle.restoreOwned();
            return { ok: true };
        } catch (error) {
            if (error instanceof ShadowProcessTreeNotStoppedError) {
                return { ok: false, kind: 'process_tree_not_stopped', detail: error.message };
            }
            return {
                ok: false,
                kind: 'restore_failed',
                detail: `SVN 影子 Git 按归属还原失败，已保留现场：${error instanceof Error ? error.message : String(error)}`,
            };
        }
    };

    if (mergeRes.aborted || mergeRes.timedOut) {
        const restored = await tryRestoreOwned();
        if (!restored.ok) return { status: restored.kind, detail: restored.detail };
        return {
            status: 'unavailable',
            detail: `SVN 影子 Git 三方合并中断或超时：${describeProcess(mergeRes)}`,
        };
    }

    const allowedSet = new Set(normalizedApproved);
    if (mergeRes.code === 0) {
        const diffRes = await runShadowGit(
            repo.repoGitDir,
            svnRoot,
            ['diff', '--cached', '--name-only', '-z'],
            { ...(signal ? { signal } : {}) },
        );
        if (diffRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: `读取影子 Git 合并结果差异退出后无法确认进程树完全停止，已保留现场：${describeProcess(diffRes)}`,
            };
        }
        if (diffRes.code !== 0 || diffRes.truncated) {
            const restored = await tryRestoreOwned();
            if (!restored.ok) return { status: restored.kind, detail: restored.detail };
            return {
                status: 'unavailable',
                detail: `无法读取影子 Git 合并结果差异：${describeProcess(diffRes)}`,
            };
        }
        const changedPaths = diffRes.stdout
            .split('\0')
            .map((s) => toRepoRelative(s))
            .filter(Boolean);
        if (changedPaths.length === 0) {
            const restored = await tryRestoreOwned();
            if (!restored.ok) return { status: restored.kind, detail: restored.detail };
            return {
                status: 'conflict',
                conflictPaths: [],
                detail: '三方合并结果为空（补丁改动可能已在当前 SVN 基线生效）',
                handle,
            };
        }
        const outOfScope = changedPaths.filter((p) => !allowedSet.has(p) || isAiReviewPath(p));
        if (outOfScope.length > 0) {
            const restored = await tryRestoreOwned();
            if (!restored.ok) return { status: restored.kind, detail: restored.detail };
            // I19：范围外路径不在 ownedPaths 内，若触及禁止路径或中止合并后仍残留脏条目，必须按还原不完整阻断。
            if (outOfScope.some((p) => isAiReviewPath(p))) {
                return {
                    status: 'restore_failed',
                    detail: `SVN 影子 Git 合并触及禁止路径（${outOfScope.join(', ')}），无法按归属确认完整还原，已保留现场`,
                };
            }
            const statusCheck = await svn(svnRoot, [
                'status',
                '--xml',
                '--ignore-externals',
                '--',
                '.',
            ]);
            if (statusCheck.processTreeStopped === false) {
                return {
                    status: 'process_tree_not_stopped',
                    detail: `核验 SVN 范围外路径还原状态退出后无法确认进程树完全停止，已保留现场：${describeProcess(statusCheck)}`,
                };
            }
            const outOfScopeSet = new Set(outOfScope);
            const hasRemainingOutOfScope =
                statusCheck.code !== 0 ||
                statusCheck.truncated ||
                !/<\/status>\s*$/.test(statusCheck.stdout) ||
                [...statusCheck.stdout.matchAll(/<entry\b[^>]*\bpath="([^"]+)"/g)].some((match) =>
                    outOfScopeSet.has(
                        normalizeCommitPath(svnRoot, decodeXmlEntities(match[1] ?? '')),
                    ),
                );
            if (hasRemainingOutOfScope) {
                return {
                    status: 'restore_failed',
                    detail: `SVN 影子 Git 合并产生范围外脏路径且未能确认完整还原：${outOfScope.join(', ')}`,
                };
            }
            return {
                status: 'unavailable',
                detail: `SVN 影子 Git 合并产生范围外改动：${outOfScope.join(', ')}`,
            };
        }
        for (const rel of changedPaths) {
            const abs = path.join(svnRoot, rel);
            if (!existsSync(abs)) continue;
            const buf = await readFile(abs).catch(() => null);
            if (buf && hasConflictMarkers(buf)) {
                return {
                    status: 'conflict',
                    conflictPaths: [rel],
                    detail: `合并结果残留冲突标记：${rel}`,
                    handle,
                };
            }
        }
        try {
            await handle.clearMergeState();
        } catch (error) {
            if (error instanceof ShadowProcessTreeNotStoppedError) {
                return { status: 'process_tree_not_stopped', detail: error.message };
            }
            return {
                status: 'restore_failed',
                detail: `清理 SVN 影子 Git 合并态失败，已保留现场：${error instanceof Error ? error.message : String(error)}`,
            };
        }
        return { status: 'merged', changedPaths, handle };
    }

    const unmergedRes = await runShadowGit(repo.repoGitDir, svnRoot, ['ls-files', '-u', '-z'], {
        ...(signal ? { signal } : {}),
    });
    if (unmergedRes.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: `读取影子 Git 冲突列表退出后无法确认进程树完全停止，已保留现场：${describeProcess(unmergedRes)}`,
        };
    }
    const conflictPaths = [
        ...new Set(
            unmergedRes.stdout
                .split('\0')
                .map((record) => {
                    const tab = record.indexOf('\t');
                    return tab >= 0 ? toRepoRelative(record.slice(tab + 1)) : '';
                })
                .filter(Boolean),
        ),
    ];
    if (conflictPaths.length > 0) {
        return {
            status: 'conflict',
            conflictPaths,
            detail: tailLines(describeProcess(mergeRes), 80),
            handle,
        };
    }
    const restored = await tryRestoreOwned();
    if (!restored.ok) return { status: restored.kind, detail: restored.detail };
    return {
        status: 'unavailable',
        detail: `SVN 影子 Git 三方合并失败：${tailLines(describeProcess(mergeRes), 80)}`,
    };
}

/**
 * 供 SVN 只读预检（支持二进制与重命名补丁）：在隔离临时 bare repo 上携带 `--git-dir` + `--work-tree`
 * 执行只读 `git apply --check --binary`，物理无视工作副本内或上层目录可能并存的 `.git/`。
 */
export async function checkSvnPatchViaShadowGit(params: {
    svnRoot: string;
    patchPath: string;
    patchText: string;
    signal?: AbortSignal;
}): Promise<{ ok: boolean; conflict: boolean; message: string }> {
    const { svnRoot, patchPath, patchText, signal } = params;
    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-svn-check-'));
    try {
        const tmpGitDir = path.join(scratch, 'repo.git');
        const noConfig = path.join(scratch, 'no-config');
        const init = await runProcess('git', ['init', '--bare', '-q', tmpGitDir], {
            cwd: scratch,
            timeoutMs: VCS_TIMEOUT_MS,
            env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noConfig, LC_ALL: 'C' },
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        });
        if (init.processTreeStopped === false) {
            return {
                ok: false,
                conflict: false,
                message: `初始化隔离补丁预检环境退出后无法确认进程树完全停止：${describeProcess(init)}`,
            };
        }
        if (init.code !== 0) {
            return {
                ok: false,
                conflict: false,
                message: `无法初始化隔离补丁预检环境：${describeProcess(init)}`,
            };
        }
        const strip = detectPatchStrip(patchText);
        const res = await runProcess(
            'git',
            [
                '--no-optional-locks',
                `--git-dir=${tmpGitDir}`,
                `--work-tree=${svnRoot}`,
                '-c',
                'core.bare=false',
                '-c',
                'core.autocrlf=false',
                '-c',
                'core.excludesFile=',
                '-c',
                'apply.whitespace=nowarn',
                'apply',
                '--check',
                strip,
                '--binary',
                '--',
                patchPath,
            ],
            {
                cwd: svnRoot,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: MAX_OUTPUT,
                env: {
                    GIT_DIR: tmpGitDir,
                    GIT_WORK_TREE: svnRoot,
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_CONFIG_GLOBAL: noConfig,
                    GIT_ATTR_NOSYSTEM: '1',
                    LC_ALL: 'C',
                },
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (res.processTreeStopped === false) {
            return {
                ok: false,
                conflict: false,
                message: `隔离补丁只读预检退出后无法确认进程树完全停止：${describeProcess(res)}`,
            };
        }
        if (res.code === 0) {
            return {
                ok: true,
                conflict: false,
                message: '补丁已通过隔离只读二进制/重命名应用预检',
            };
        }
        return {
            ok: false,
            conflict: res.code !== null && !res.timedOut && !res.aborted,
            message: tailLines(describeProcess(res), 80),
        };
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
            () => undefined,
        );
    }
}

const SVN_DIFF_IGNORED_SEGMENTS = new Set(['.svn', '.git', '.ai-review', '.tmp', 'node_modules']);

function svnPegTarget(target: string): string {
    return target.includes('@') ? `${target}@` : target;
}

async function expandSvnDiffTargets(
    svnRoot: string,
    relPaths: readonly string[],
    signal?: AbortSignal,
): Promise<string[]> {
    const collected = new Set<string>();
    const statusCandidates: string[] = [];

    const walkDisk = async (rel: string): Promise<void> => {
        if (signal?.aborted) throw new Error('导出 SVN 工作区 diff 已取消');
        if (!isRepoRelativePath(rel) || isAiReviewPath(rel)) {
            throw new Error(`导出 SVN 工作区 diff 包含非法或禁止路径：${rel}`);
        }
        const abs = path.join(svnRoot, rel);
        const st = await lstat(abs).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
            throw error;
        });
        if (!st) {
            collected.add(rel);
            statusCandidates.push(rel);
            return;
        }
        if (st.isSymbolicLink()) {
            throw new Error(`导出 SVN 工作区 diff 禁止包含符号链接：${rel}`);
        }
        if (st.isFile()) {
            collected.add(rel);
            return;
        }
        if (!st.isDirectory()) return;
        statusCandidates.push(rel);
        const entries = (await readdir(abs)).sort();
        for (const name of entries) {
            if (SVN_DIFF_IGNORED_SEGMENTS.has(name.toLowerCase())) continue;
            await walkDisk(`${rel}/${name}`);
        }
    };

    for (const rel of relPaths) {
        await walkDisk(rel);
    }

    // 展开已版本化目录及被磁盘整体删除（`!`）的目录，补齐其下全部已版本化子文件。
    for (const candidate of [...new Set(statusCandidates)]) {
        const status = await svn(svnRoot, [
            'status',
            '--xml',
            '--verbose',
            '--ignore-externals',
            '--',
            svnPegTarget(candidate),
        ]);
        if (status.processTreeStopped === false) {
            throw new Error(
                `核对 SVN 工作区状态退出后无法确认进程树完全停止：${describeProcess(status)}`,
            );
        }
        if (status.code !== 0 || status.truncated || !/<\/status>\s*$/.test(status.stdout)) {
            continue;
        }
        for (const match of status.stdout.matchAll(/<entry\b([^>]*)>/g)) {
            const rawPath = /\bpath="([^"]*)"/.exec(match[1] ?? '')?.[1] ?? '';
            if (!rawPath) continue;
            const rel = normalizeCommitPath(svnRoot, decodeXmlEntities(rawPath));
            if (!rel || !isRepoRelativePath(rel) || isAiReviewPath(rel)) continue;
            if (rel !== candidate && !rel.startsWith(`${candidate}/`)) continue;
            const st = await lstat(path.join(svnRoot, rel)).catch(() => null);
            if (st?.isDirectory()) continue;
            collected.add(rel);
        }
    }

    return [...collected].sort();
}

/**
 * 经隔离外部影子 Git 导出 SVN 工作区完整 Unified Diff（I12 / I19 / AC-REPAIR-ASSIST）：
 * 原生覆盖文本修改、新增未追踪文件、已调度/未调度（`!`）删除、重命名头部（`-M`）与二进制差异（`--binary`），
 * 零污染项目工作副本（不写入 `.git/`、不执行临时 `svn add`/`svn revert`）。
 */
export async function exportSvnWorkingTreeDiffViaShadowGit(params: {
    svnRoot: string;
    baseRevision?: string;
    paths: readonly string[];
    signal?: AbortSignal;
}): Promise<string> {
    const { svnRoot, baseRevision, paths, signal } = params;
    const relInputs = [
        ...new Set(
            paths
                .map((item) => normalizeCommitPath(svnRoot, item))
                .filter((item) => item.length > 0),
        ),
    ];
    if (relInputs.length === 0) return '';

    const expandedFiles = await expandSvnDiffTargets(svnRoot, relInputs, signal);
    if (expandedFiles.length === 0) return '';
    if (await hasSymlinkEscape(svnRoot, expandedFiles)) {
        throw new Error('导出 SVN 工作区 diff 检测到符号链接或目录逃逸');
    }

    const trimmedBase = baseRevision?.trim() ?? '';
    const useExplicitRev = /^\d+$/.test(trimmedBase);
    let remoteBaseUrl: string | null = null;
    if (useExplicitRev) {
        const curRevRes = await svn(svnRoot, ['info', '--show-item', 'revision', '--', '.']);
        if (curRevRes.processTreeStopped === false) {
            throw new Error(
                `读取 SVN 当前基线版本退出后无法确认进程树完全停止：${describeProcess(curRevRes)}`,
            );
        }
        const curRev = curRevRes.code === 0 ? curRevRes.stdout.trim() : '';
        if (curRev !== trimmedBase) {
            const urlRes = await svn(svnRoot, ['info', '--show-item', 'url', '--', '.']);
            if (urlRes.processTreeStopped === false) {
                throw new Error(
                    `读取 SVN 仓库 URL 退出后无法确认进程树完全停止：${describeProcess(urlRes)}`,
                );
            }
            if (urlRes.code !== 0 || !urlRes.stdout.trim()) {
                throw new Error(`无法读取 SVN 仓库 URL 以导出 r${trimmedBase} 基线差异`);
            }
            remoteBaseUrl = urlRes.stdout.trim().replace(/\/$/, '');
        }
    }

    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-svn-export-diff-'));
    try {
        const tmpGitDir = path.join(scratch, 'repo.git');
        const noConfig = path.join(scratch, 'no-config');
        const gitEnv = {
            GIT_DIR: tmpGitDir,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: noConfig,
            GIT_ATTR_NOSYSTEM: '1',
            LC_ALL: 'C',
        };
        const init = await runProcess('git', ['init', '--bare', '-q', tmpGitDir], {
            cwd: scratch,
            timeoutMs: VCS_TIMEOUT_MS,
            env: gitEnv,
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        });
        if (init.processTreeStopped === false || init.code !== 0) {
            throw new Error(`初始化隔离 SVN diff 导出仓库失败：${describeProcess(init)}`);
        }

        const baseEntries: Array<{ path: string; mode: '100644' | '100755'; blob: string }> = [];
        const workingEntries: Array<{ path: string; mode: '100644' | '100755'; blob: string }> = [];

        for (const rel of expandedFiles) {
            const revArg = remoteBaseUrl ? trimmedBase : 'BASE';
            const svnTarget = remoteBaseUrl
                ? `${remoteBaseUrl}/${rel.split('/').map(encodeURIComponent).join('/')}@${trimmedBase}`
                : svnPegTarget(rel);
            const cat = await runProcessBuffer(
                'svn',
                ['--non-interactive', 'cat', '--ignore-keywords', '-r', revArg, '--', svnTarget],
                {
                    cwd: svnRoot,
                    timeoutMs: VCS_TIMEOUT_MS,
                    maxBytes: MAX_OUTPUT,
                    env: svnLocaleEnv(),
                    killTreeOnExit: true,
                    ...(signal ? { signal } : {}),
                },
            );
            if (cat.processTreeStopped === false) {
                throw new Error(`读取 SVN 基线文件 ${rel} 退出后无法确认进程树完全停止`);
            }
            if (cat.timedOut || cat.aborted || cat.overflowed) {
                throw new Error(`读取 SVN 基线文件 ${rel} 超时、中断或超过大小上限`);
            }
            if (cat.code === 0) {
                const specialProp = await svn(svnRoot, [
                    'propget',
                    'svn:special',
                    '-r',
                    revArg,
                    '--',
                    svnTarget,
                ]);
                if (specialProp.processTreeStopped === false) {
                    throw new Error(
                        `读取 SVN 基线文件 ${rel} 特殊属性退出后无法确认进程树完全停止`,
                    );
                }
                if (specialProp.code === 0 && specialProp.stdout.trim().length > 0) {
                    throw new Error(`SVN 基线文件 ${rel} 包含禁止的 svn:special 属性`);
                }
                let mode: '100644' | '100755' = '100644';
                if (process.platform !== 'win32') {
                    const execProp = await svn(svnRoot, [
                        'propget',
                        'svn:executable',
                        '-r',
                        revArg,
                        '--',
                        svnTarget,
                    ]);
                    if (execProp.processTreeStopped === false) {
                        throw new Error(
                            `读取 SVN 基线文件 ${rel} 可执行属性退出后无法确认进程树完全停止`,
                        );
                    }
                    if (execProp.code === 0 && execProp.stdout.trim().length > 0) mode = '100755';
                }
                const blob = await hashBufferToGitBlob(tmpGitDir, cat.stdout, signal);
                baseEntries.push({ path: rel, mode, blob });
            } else if (
                !/W195007|refers to a directory|W200005|W155010|E155010|W160013|E160013|E200009|not under version control|has no pristine version|was not found|does not exist|not found/i.test(
                    cat.stderr,
                )
            ) {
                throw new Error(`读取 SVN 基线文件 ${rel} 失败：${cat.stderr.trim()}`);
            }

            const abs = path.join(svnRoot, rel);
            const st = await lstat(abs).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
                throw error;
            });
            if (st !== null) {
                if (st.isSymbolicLink()) {
                    throw new Error(`导出 SVN 工作区 diff 禁止包含符号链接：${rel}`);
                }
                if (st.isFile()) {
                    const bytes = await readFile(abs);
                    const blob = await hashBufferToGitBlob(tmpGitDir, bytes, signal);
                    const mode: '100644' | '100755' =
                        process.platform !== 'win32' && (st.mode & 0o111) !== 0
                            ? '100755'
                            : '100644';
                    workingEntries.push({ path: rel, mode, blob });
                }
            }
        }

        const baseTree = await buildTreeFromEntries(tmpGitDir, baseEntries, signal);
        const workingTree = await buildTreeFromEntries(tmpGitDir, workingEntries, signal);
        if (baseTree === workingTree) return '';

        const diffRes = await runProcess(
            'git',
            [
                '--no-optional-locks',
                `--git-dir=${tmpGitDir}`,
                '-c',
                'core.quotepath=false',
                '-c',
                'color.ui=false',
                '-c',
                'diff.noprefix=false',
                'diff-tree',
                '-r',
                '-p',
                '--binary',
                '-M',
                '--no-ext-diff',
                baseTree,
                workingTree,
            ],
            {
                cwd: scratch,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: MAX_OUTPUT,
                env: gitEnv,
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            },
        );
        if (diffRes.processTreeStopped === false) {
            throw new Error('导出 SVN 工作区 diff 退出后无法确认进程树完全停止');
        }
        if (diffRes.code !== 0 || diffRes.truncated || diffRes.timedOut || diffRes.aborted) {
            throw new Error(`导出 SVN 工作区 diff 失败：${describeProcess(diffRes)}`);
        }
        return diffRes.stdout;
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
            () => undefined,
        );
    }
}
