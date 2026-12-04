import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { readYamlDocument } from '../store/yaml.js';

export interface GateCommandLintIssue {
    command: string;
    message: string;
}

interface PackageManifest {
    /** 相对仓库根目录的目录路径（根包为 "."，其余为 POSIX 相对路径如 "packages/writer-domain"）。 */
    relDir: string;
    /** 相对仓库根目录的 package.json 路径（根包为 "package.json"）。 */
    packageJsonPath: string;
    name: string | null;
    scripts: Set<string>;
}

interface WorkspaceIndex {
    hasRootPackageJson: boolean;
    root: PackageManifest | null;
    workspaces: PackageManifest[];
    /** 存在未能完全展开的复杂 workspace 通配（如 `**`）或未声明 workspaces 时置 true，避免误报“找不到 workspace”。 */
    workspacesIncomplete: boolean;
}

function toPosixRel(rel: string): string {
    const cleaned = rel
        .trim()
        .replaceAll('\\', '/')
        .replace(/^\.\/+/, '')
        .replace(/\/+$/, '');
    return cleaned === '' || cleaned === '.' ? '.' : cleaned;
}

function isWithinRepo(repoRoot: string, candidateAbs: string): boolean {
    const rel = path.relative(path.resolve(repoRoot), path.resolve(candidateAbs));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

interface ReadManifestResult {
    exists: boolean;
    manifest: PackageManifest | null;
    parseError: boolean;
    workspacesDeclared: boolean;
    workspacePatterns: string[];
}

function extractWorkspacesFromPackageObj(obj: Record<string, unknown>): {
    declared: boolean;
    patterns: string[];
} {
    const ws = obj['workspaces'];
    if (Array.isArray(ws)) {
        return {
            declared: true,
            patterns: ws.filter((item): item is string => typeof item === 'string'),
        };
    }
    if (ws && typeof ws === 'object' && !Array.isArray(ws)) {
        const pkgs = (ws as Record<string, unknown>)['packages'];
        if (Array.isArray(pkgs)) {
            return {
                declared: true,
                patterns: pkgs.filter((item): item is string => typeof item === 'string'),
            };
        }
    }
    return { declared: false, patterns: [] };
}

async function readManifestAt(repoRoot: string, relDirInput: string): Promise<ReadManifestResult> {
    const empty: ReadManifestResult = {
        exists: false,
        manifest: null,
        parseError: false,
        workspacesDeclared: false,
        workspacePatterns: [],
    };
    const relDir = toPosixRel(relDirInput);
    const dirAbs = relDir === '.' ? path.resolve(repoRoot) : path.resolve(repoRoot, relDir);
    if (!isWithinRepo(repoRoot, dirAbs)) return empty;
    const pkgAbs = path.join(dirAbs, 'package.json');
    let raw: string;
    try {
        raw = await readFile(pkgAbs, 'utf8');
    } catch {
        return empty;
    }
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ...empty, exists: true, parseError: true };
        }
        const obj = parsed as Record<string, unknown>;
        const name =
            typeof obj['name'] === 'string' && obj['name'].trim() ? obj['name'].trim() : null;
        const scripts = new Set<string>();
        const rawScripts = obj['scripts'];
        if (rawScripts && typeof rawScripts === 'object' && !Array.isArray(rawScripts)) {
            for (const [k, v] of Object.entries(rawScripts as Record<string, unknown>)) {
                if (typeof v === 'string') scripts.add(k);
            }
        }
        const ws = extractWorkspacesFromPackageObj(obj);
        const packageJsonPath = relDir === '.' ? 'package.json' : `${relDir}/package.json`;
        return {
            exists: true,
            manifest: { relDir, packageJsonPath, name, scripts },
            parseError: false,
            workspacesDeclared: ws.declared,
            workspacePatterns: ws.patterns,
        };
    } catch {
        return { ...empty, exists: true, parseError: true };
    }
}

async function extractPnpmWorkspacePatterns(repoRoot: string): Promise<string[]> {
    let raw: string;
    try {
        raw = await readFile(path.join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
    } catch {
        return [];
    }
    try {
        const doc = readYamlDocument(raw.replace(/^\uFEFF/, ''));
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
        const pkgs = (doc as Record<string, unknown>)['packages'];
        if (!Array.isArray(pkgs)) return [];
        return pkgs
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim());
    } catch {
        return [];
    }
}

async function expandWorkspacePatterns(
    repoRoot: string,
    patterns: readonly string[],
): Promise<{ dirs: string[]; incomplete: boolean }> {
    const dirs = new Set<string>();
    let incomplete = false;
    for (const rawPattern of patterns) {
        const pattern = rawPattern.trim().replaceAll('\\', '/');
        if (!pattern) continue;
        if (pattern.startsWith('!')) {
            incomplete = true;
            continue;
        }
        const cleaned = pattern.replace(/^\.\/+/, '').replace(/\/+$/, '');
        if (!cleaned) continue;
        if (cleaned.includes('**') || /[?[\]{}]/.test(cleaned)) {
            incomplete = true;
            continue;
        }
        if (!cleaned.includes('*')) {
            dirs.add(cleaned);
            continue;
        }
        // 仅展开单段末尾或中间 `*`（最常见的 `packages/*`、`apps/*` 形态）
        const parts = cleaned.split('/');
        const starIdx = parts.findIndex((p) => p.includes('*'));
        if (starIdx !== parts.length - 1 || parts[starIdx] !== '*') {
            incomplete = true;
            continue;
        }
        const parentRel = parts.slice(0, starIdx).join('/');
        const parentAbs = parentRel ? path.resolve(repoRoot, parentRel) : path.resolve(repoRoot);
        if (!isWithinRepo(repoRoot, parentAbs)) continue;
        try {
            const entries = await readdir(parentAbs, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
                dirs.add(parentRel ? `${parentRel}/${entry.name}` : entry.name);
            }
        } catch {
            // 目录不存在时忽略
        }
    }
    return { dirs: [...dirs], incomplete };
}

async function loadWorkspaceIndex(repoRoot: string): Promise<WorkspaceIndex | null> {
    const rootRes = await readManifestAt(repoRoot, '.');
    if (rootRes.parseError) return null;
    if (!rootRes.exists || !rootRes.manifest) {
        return {
            hasRootPackageJson: false,
            root: null,
            workspaces: [],
            workspacesIncomplete: true,
        };
    }

    const pnpmPatterns = rootRes.workspacesDeclared
        ? []
        : await extractPnpmWorkspacePatterns(repoRoot);
    const patterns = rootRes.workspacesDeclared ? rootRes.workspacePatterns : pnpmPatterns;
    const declared = rootRes.workspacesDeclared || pnpmPatterns.length > 0;

    if (!declared) {
        return {
            hasRootPackageJson: true,
            root: rootRes.manifest,
            workspaces: [],
            workspacesIncomplete: false,
        };
    }

    const { dirs, incomplete } = await expandWorkspacePatterns(repoRoot, patterns);
    const manifests: PackageManifest[] = [];
    for (const dir of dirs) {
        const res = await readManifestAt(repoRoot, dir);
        if (res.manifest) manifests.push(res.manifest);
    }

    return {
        hasRootPackageJson: true,
        root: rootRes.manifest,
        workspaces: manifests,
        workspacesIncomplete: incomplete,
    };
}

/** 引号感知的简单命令链分割，用于只读静态分析（绝不执行命令）。 */
function splitCommandSegments(command: string): string[] {
    const segments: string[] = [];
    let current = '';
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i] ?? '';
        const next = command[i + 1] ?? '';
        if (quote) {
            current += ch;
            if (ch === '\\' && quote === '"' && i + 1 < command.length) {
                current += command[++i] ?? '';
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            current += ch;
            continue;
        }
        if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
            segments.push(current.trim());
            current = '';
            i++;
            continue;
        }
        if (ch === ';' || ch === '|') {
            segments.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    if (current.trim()) segments.push(current.trim());
    return segments;
}

/** 简易引号感知分词；含动态 shell 语法（变量替换、反引号、子 shell、重定向）时返回 null 表示保守放行。 */
function tokenizeSimpleSegment(segment: string): string[] | null {
    if (/[`$<>]/.test(segment)) return null;
    const tokens: string[] = [];
    let current = '';
    let quote: "'" | '"' | null = null;
    let hasToken = false;
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i] ?? '';
        if (quote) {
            if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
                current += segment[++i] ?? '';
            } else if (ch === quote) {
                quote = null;
            } else {
                current += ch;
            }
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            hasToken = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = '';
                hasToken = false;
            }
            continue;
        }
        current += ch;
        hasToken = true;
    }
    if (quote !== null) return null;
    if (hasToken) tokens.push(current);
    return tokens;
}

function stripLeadingEnvAssignments(tokens: string[]): string[] {
    let idx = 0;
    while (idx < tokens.length) {
        const tok = tokens[idx] ?? '';
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
            idx++;
            continue;
        }
        if (tok === 'cross-env' || tok === 'env') {
            idx++;
            while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? '')) {
                idx++;
            }
            continue;
        }
        break;
    }
    return tokens.slice(idx);
}

interface ParsedScriptInvocation {
    manager: 'npm' | 'pnpm' | 'yarn';
    scriptName: string;
    /** 显式指定的 workspace 名称或路径列表（空表示当前/根目录包）。 */
    workspaces: string[];
    /** 显式切换目录参数（如 `--prefix` / `-C` / `--cwd`），默认 "."。 */
    cwdDir: string;
    /** 显式 `--workspaces` / `-ws` 跨全部 workspace 执行。 */
    allWorkspaces: boolean;
}

const NPM_FLAGS_WITH_VALUE = new Set([
    '-w',
    '--workspace',
    '--prefix',
    '-C',
    '--userconfig',
    '--cache',
    '--registry',
    '--loglevel',
    '--script-shell',
]);

function parseNpmInvocation(args: string[]): ParsedScriptInvocation | null {
    const workspaces: string[] = [];
    let cwdDir = '.';
    let allWorkspaces = false;
    const positionals: string[] = [];

    for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? '';
        if (arg === '--') break;
        if (arg === '--if-present') return null;
        if (arg === '--workspaces' || arg === '-ws') {
            allWorkspaces = true;
            continue;
        }
        if (arg === '-w' || arg === '--workspace') {
            const next = args[++i];
            if (!next) return null;
            workspaces.push(next);
            continue;
        }
        if (arg.startsWith('--workspace=')) {
            const val = arg.slice('--workspace='.length);
            if (!val) return null;
            workspaces.push(val);
            continue;
        }
        if (arg === '--prefix' || arg === '-C') {
            const next = args[++i];
            if (!next) return null;
            cwdDir = next;
            continue;
        }
        if (arg.startsWith('--prefix=')) {
            const val = arg.slice('--prefix='.length);
            if (!val) return null;
            cwdDir = val;
            continue;
        }
        if (NPM_FLAGS_WITH_VALUE.has(arg)) {
            i++;
            continue;
        }
        if (arg.startsWith('-')) continue;
        positionals.push(arg);
    }

    const sub = positionals[0];
    if (!sub) return null;
    if (sub === 'test' || sub === 't' || sub === 'tst') {
        return { manager: 'npm', scriptName: 'test', workspaces, cwdDir, allWorkspaces };
    }
    if (sub === 'run' || sub === 'run-script' || sub === 'rum' || sub === 'urn') {
        const scriptName = positionals[1];
        if (!scriptName) return null;
        return { manager: 'npm', scriptName, workspaces, cwdDir, allWorkspaces };
    }
    return null;
}

function parsePnpmInvocation(args: string[]): ParsedScriptInvocation | null {
    const workspaces: string[] = [];
    let cwdDir = '.';
    const positionals: string[] = [];

    for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? '';
        if (arg === '--') break;
        if (arg === '--if-present' || arg === '-r' || arg === '--recursive') return null;
        if (arg === '-F' || arg === '--filter') {
            const next = args[++i];
            if (!next || /[*[\]{}^!]|\.\.\./.test(next)) return null;
            workspaces.push(next);
            continue;
        }
        if (arg.startsWith('--filter=')) {
            const val = arg.slice('--filter='.length);
            if (!val || /[*[\]{}^!]|\.\.\./.test(val)) return null;
            workspaces.push(val);
            continue;
        }
        if (arg === '-C' || arg === '--dir') {
            const next = args[++i];
            if (!next) return null;
            cwdDir = next;
            continue;
        }
        if (arg.startsWith('--dir=')) {
            const val = arg.slice('--dir='.length);
            if (!val) return null;
            cwdDir = val;
            continue;
        }
        if (arg.startsWith('-')) continue;
        positionals.push(arg);
    }

    const sub = positionals[0];
    if (!sub) return null;
    if (sub === 'test') {
        return { manager: 'pnpm', scriptName: 'test', workspaces, cwdDir, allWorkspaces: false };
    }
    if (sub === 'run') {
        const scriptName = positionals[1];
        if (!scriptName) return null;
        return { manager: 'pnpm', scriptName, workspaces, cwdDir, allWorkspaces: false };
    }
    return null;
}

function parseYarnInvocation(args: string[]): ParsedScriptInvocation | null {
    let cwdDir = '.';
    const positionals: string[] = [];

    for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? '';
        if (arg === '--') break;
        if (arg === '--cwd') {
            const next = args[++i];
            if (!next) return null;
            cwdDir = next;
            continue;
        }
        if (arg.startsWith('--cwd=')) {
            const val = arg.slice('--cwd='.length);
            if (!val) return null;
            cwdDir = val;
            continue;
        }
        if (arg.startsWith('-')) continue;
        positionals.push(arg);
    }

    const sub = positionals[0];
    if (!sub) return null;
    if (sub === 'workspace') {
        const ws = positionals[1];
        const cmd = positionals[2];
        if (!ws || !cmd) return null;
        if (cmd === 'test') {
            return {
                manager: 'yarn',
                scriptName: 'test',
                workspaces: [ws],
                cwdDir,
                allWorkspaces: false,
            };
        }
        if (cmd === 'run' && positionals[3]) {
            return {
                manager: 'yarn',
                scriptName: positionals[3],
                workspaces: [ws],
                cwdDir,
                allWorkspaces: false,
            };
        }
        return null;
    }
    if (sub === 'test') {
        return {
            manager: 'yarn',
            scriptName: 'test',
            workspaces: [],
            cwdDir,
            allWorkspaces: false,
        };
    }
    if (sub === 'run' && positionals[1]) {
        return {
            manager: 'yarn',
            scriptName: positionals[1],
            workspaces: [],
            cwdDir,
            allWorkspaces: false,
        };
    }
    return null;
}

function parseInvocation(tokens: string[]): ParsedScriptInvocation | null {
    const clean = stripLeadingEnvAssignments(tokens);
    const firstToken = clean[0];
    if (!firstToken) return null;
    const bin = path.basename(firstToken).toLowerCase();
    const args = clean.slice(1);
    if (bin === 'npm' || bin === 'npm.cmd') return parseNpmInvocation(args);
    if (bin === 'pnpm' || bin === 'pnpm.cmd') return parsePnpmInvocation(args);
    if (bin === 'yarn' || bin === 'yarn.cmd') return parseYarnInvocation(args);
    return null;
}

function formatScriptList(scripts: ReadonlySet<string>): string {
    const list = [...scripts];
    if (list.length === 0) return '（无）';
    return list.slice(0, 12).join(', ') + (list.length > 12 ? ' 等' : '');
}

function rootScriptHint(root: PackageManifest | null, scriptName: string): string {
    if (!root) return '';
    if (root.scripts.has(scriptName)) {
        return `；仓库根目录 package.json 已定义 "${scriptName}"（根目录可用脚本：${formatScriptList(root.scripts)}），可直接从根目录运行`;
    }
    return `；根目录可用脚本：${formatScriptList(root.scripts)}`;
}

async function resolveWorkspaceManifest(
    repoRoot: string,
    index: WorkspaceIndex,
    wsSelector: string,
): Promise<PackageManifest | null> {
    const normalized = toPosixRel(wsSelector);
    const byPath = index.workspaces.find((w) => w.relDir === normalized);
    if (byPath) return byPath;
    const byName = index.workspaces.find((w) => w.name === wsSelector);
    if (byName) return byName;
    // 兜底：即使 workspaces 未完整展开，只要选择器指向仓库内真实目录且含 package.json，仍可直接核对脚本
    if (normalized !== '.' && !normalized.startsWith('..')) {
        const direct = await readManifestAt(repoRoot, normalized);
        if (direct.manifest) return direct.manifest;
    }
    return null;
}

/**
 * 审查派发 patch 前的非侵入式门禁静态预检（严格遵循 I18 与非白名单原则）：
 * - 绝不执行外部命令、绝不构成命令白名单；对未知工具、shell 表达式或补丁自身将修改的 package.json 一律放行；
 * - 仅拦截可基于基线 package.json 确定性证明必然报 Missing script / workspace 不存在的 Node 包管理器脚本调用。
 */
export async function lintGateCommandsStatic(
    repoRoot: string,
    commands: readonly string[],
    allowedPaths: readonly string[] = [],
): Promise<GateCommandLintIssue[]> {
    const allowedSet = new Set(allowedPaths.map((p) => toPosixRel(p)));
    const issues: GateCommandLintIssue[] = [];
    let indexLoaded = false;
    let index: WorkspaceIndex | null = null;

    const getIndex = async (): Promise<WorkspaceIndex | null> => {
        if (!indexLoaded) {
            indexLoaded = true;
            index = await loadWorkspaceIndex(repoRoot);
        }
        return index;
    };

    for (const rawCommand of commands) {
        const segments = splitCommandSegments(rawCommand);
        for (const segment of segments) {
            const tokens = tokenizeSimpleSegment(segment);
            if (!tokens || tokens.length === 0) continue;
            const clean = stripLeadingEnvAssignments(tokens);
            const firstBin = clean[0] ? path.basename(clean[0]).toLowerCase() : '';
            // 一旦命令链中出现目录切换，后续命令的基准目录无法静态等价于仓库根目录，停止该命令的后续静态校验
            if (firstBin === 'cd' || firstBin === 'pushd') break;

            const invocation = parseInvocation(clean);
            if (!invocation) continue;

            const wsIndex = await getIndex();
            if (!wsIndex) continue;

            if (invocation.allWorkspaces) {
                if (
                    wsIndex.workspaces.length > 0 &&
                    !wsIndex.workspacesIncomplete &&
                    wsIndex.workspaces.every(
                        (w) =>
                            !allowedSet.has(w.packageJsonPath) &&
                            !w.scripts.has(invocation.scriptName),
                    )
                ) {
                    issues.push({
                        command: rawCommand,
                        message: `门禁命令 "${rawCommand}" 无效：所有 workspace 均未定义脚本 "${invocation.scriptName}"${rootScriptHint(wsIndex.root, invocation.scriptName)}`,
                    });
                }
                continue;
            }

            if (invocation.workspaces.length > 0) {
                for (const wsSelector of invocation.workspaces) {
                    const target = await resolveWorkspaceManifest(repoRoot, wsIndex, wsSelector);
                    if (target) {
                        if (allowedSet.has(target.packageJsonPath)) continue;
                        if (!target.scripts.has(invocation.scriptName)) {
                            issues.push({
                                command: rawCommand,
                                message: `门禁命令 "${rawCommand}" 无效：workspace "${wsSelector}"（${target.packageJsonPath}）未定义脚本 "${invocation.scriptName}"（该包可用脚本：${formatScriptList(target.scripts)}${rootScriptHint(wsIndex.root, invocation.scriptName)}）`,
                            });
                        }
                        continue;
                    }
                    if (
                        wsIndex.hasRootPackageJson &&
                        !wsIndex.workspacesIncomplete &&
                        !allowedSet.has('package.json')
                    ) {
                        const available =
                            wsIndex.workspaces.length > 0
                                ? wsIndex.workspaces
                                      .slice(0, 10)
                                      .map((w) => (w.name ? `${w.relDir} (${w.name})` : w.relDir))
                                      .join(', ')
                                : '（根目录未声明 workspaces）';
                        issues.push({
                            command: rawCommand,
                            message: `门禁命令 "${rawCommand}" 无效：未找到 workspace "${wsSelector}"（可用 workspace：${available}）`,
                        });
                    }
                }
                continue;
            }

            const targetDir = toPosixRel(invocation.cwdDir);
            if (targetDir === '.') {
                if (!wsIndex.hasRootPackageJson) {
                    if (!allowedSet.has('package.json')) {
                        issues.push({
                            command: rawCommand,
                            message: `门禁命令 "${rawCommand}" 无效：仓库根目录不存在 package.json`,
                        });
                    }
                    continue;
                }
                if (
                    wsIndex.root &&
                    !allowedSet.has('package.json') &&
                    !wsIndex.root.scripts.has(invocation.scriptName)
                ) {
                    issues.push({
                        command: rawCommand,
                        message: `门禁命令 "${rawCommand}" 无效：根目录 package.json 未定义脚本 "${invocation.scriptName}"（可用脚本：${formatScriptList(wsIndex.root.scripts)}）`,
                    });
                }
                continue;
            }

            const subRes = await readManifestAt(repoRoot, targetDir);
            if (subRes.parseError) continue;
            const subPkgPath = `${targetDir}/package.json`;
            if (allowedSet.has(subPkgPath)) continue;
            if (!subRes.exists || !subRes.manifest) {
                if (isWithinRepo(repoRoot, path.resolve(repoRoot, targetDir))) {
                    issues.push({
                        command: rawCommand,
                        message: `门禁命令 "${rawCommand}" 无效：目录 "${targetDir}" 下不存在 package.json`,
                    });
                }
                continue;
            }
            if (!subRes.manifest.scripts.has(invocation.scriptName)) {
                issues.push({
                    command: rawCommand,
                    message: `门禁命令 "${rawCommand}" 无效：${subRes.manifest.packageJsonPath} 未定义脚本 "${invocation.scriptName}"（该包可用脚本：${formatScriptList(subRes.manifest.scripts)}${rootScriptHint(wsIndex.root, invocation.scriptName)}）`,
                });
            }
        }
    }

    return issues;
}
