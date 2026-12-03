/**
 * Windows 可执行文件解析、环境变量合并与 .cmd/.bat 安全包装原语：
 * - 对不含路径分隔符的裸命令名严禁优先搜索 cwd（对齐 POSIX execvp，阻断恶意仓库 CWD 二进制劫持）；
 * - 统一透传合并后的 env（PATH / PATHEXT / ComSpec），消除非 Job 路径丢 env 缺陷；
 * - 对 .cmd/.bat 参数转义 cmd.exe 危险元字符，防范命令注入。
 */

import { statSync } from 'node:fs';
import path, { delimiter, join } from 'node:path';
import process from 'node:process';

export function isRegularFile(candidate: string): boolean {
    try {
        return statSync(candidate).isFile();
    } catch {
        return false;
    }
}

export function lookupWin32Env(
    env: Record<string, string | undefined> | undefined,
    name: string,
): string | undefined {
    if (!env) return process.env[name];
    const target = name.toUpperCase();
    for (const [key, value] of Object.entries(env)) {
        if (key.toUpperCase() === target && value !== undefined) return value;
    }
    return undefined;
}

export function buildMergedEnv(
    env: Record<string, string> | undefined,
    inheritEnv: boolean | undefined,
): Record<string, string> {
    if (process.platform !== 'win32') {
        const merged = inheritEnv === false ? (env ?? {}) : { ...process.env, ...env };
        const result: Record<string, string> = {};
        for (const [key, value] of Object.entries(merged)) {
            if (value !== undefined) result[key] = value;
        }
        return result;
    }
    // Windows 环境变量名大小写不敏感，按大写键去重保留后者覆盖语义。
    const entries = new Map<string, [string, string]>();
    if (inheritEnv !== false) {
        for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined) entries.set(key.toUpperCase(), [key, value]);
        }
    }
    for (const [key, value] of Object.entries(env ?? {})) {
        if (value !== undefined) entries.set(key.toUpperCase(), [key, value]);
    }
    return Object.fromEntries(entries.values());
}

const windowsPathCache = new Map<string, string | null>();
const MAX_WINDOWS_PATH_CACHE = 128;

/**
 * Windows 共享可执行文件解析：
 * - 带路径分隔符或绝对路径：相对 cwd 解析并按 PATHEXT 补全后缀；
 * - 裸命令名（如 git / svn / npm）：仅搜索 PATH（严禁优先搜索 cwd，防止恶意仓库目录劫持）并按 PATH+PATHEXT 缓存。
 */
export function resolveWindowsExecutable(
    command: string,
    cwd: string,
    env?: Record<string, string | undefined>,
): string | null {
    const hasSep = command.includes('/') || command.includes('\\');
    const hasExt = path.extname(command).length > 0;
    const pathext = lookupWin32Env(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
    const exts = hasExt ? [''] : pathext.split(';').filter(Boolean);

    if (hasSep) {
        const base = path.isAbsolute(command) ? command : path.resolve(cwd, command);
        if (isRegularFile(base)) return base;
        if (!hasExt) {
            for (const ext of exts) {
                const candidate = `${base}${ext}`;
                if (isRegularFile(candidate)) return candidate;
            }
        }
        return null;
    }

    const pathEnv = lookupWin32Env(env, 'PATH') ?? '';
    const cacheKey = `${command}\0${pathext}\0${pathEnv}`;
    if (windowsPathCache.has(cacheKey)) {
        const cached = windowsPathCache.get(cacheKey) ?? null;
        if (cached === null || isRegularFile(cached)) return cached;
        windowsPathCache.delete(cacheKey);
    }

    let resolved: string | null = null;
    for (const dir of pathEnv.split(delimiter)) {
        if (!dir) continue;
        for (const ext of exts) {
            const candidate = join(dir, `${command}${ext}`);
            if (isRegularFile(candidate)) {
                resolved = candidate;
                break;
            }
        }
        if (resolved) break;
    }
    if (windowsPathCache.size >= MAX_WINDOWS_PATH_CACHE) windowsPathCache.clear();
    windowsPathCache.set(cacheKey, resolved);
    return resolved;
}

/** 拦截 cmd.exe 二次解析的换行/空字节，并对批处理调用中的危险元字符做安全转义。 */
export function sanitizeCmdBatchArgs(args: readonly string[]): string[] {
    return args.map((arg) => {
        if (/[\r\n\0]/.test(arg)) {
            throw new Error('Windows 批处理命令参数不能包含换行符或空字节');
        }
        // call 会二次展开 %VAR%，且未加引号时的 & | < > ^ ( ) ! 可能触发命令拼接；
        // 对含元字符的参数用 ^ 转义，避免被 cmd.exe 解释为命令分隔符。
        if (/[&|<>^()%!]/.test(arg)) {
            return arg.replace(/([&|<>^()%!])/g, '^$1');
        }
        return arg;
    });
}

export interface WindowsSpawnTarget {
    applicationName: string;
    command: string;
    args: string[];
}

/** 解析 Windows 执行目标：.cmd/.bat 统一经 ComSpec `/d /c call` 包装以兼容 Node 24 与 CreateProcessW。 */
export function resolveWindowsSpawnTarget(
    exe: string,
    args: string[],
    cwd: string,
    env?: Record<string, string | undefined>,
): WindowsSpawnTarget | null {
    const resolved = resolveWindowsExecutable(exe, cwd, env);
    if (!resolved) return null;
    if (/\.(?:cmd|bat)$/i.test(resolved)) {
        const comspec = lookupWin32Env(env, 'ComSpec') ?? 'C:\\Windows\\System32\\cmd.exe';
        return {
            applicationName: comspec,
            command: comspec,
            args: ['/d', '/c', 'call', resolved, ...sanitizeCmdBatchArgs(args)],
        };
    }
    return {
        applicationName: resolved,
        command: exe,
        args,
    };
}
