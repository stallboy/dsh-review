/**
 * 宿主文件系统路径安全原语（符号链接逃逸检测与目录包含判定，SPEC I12）。
 * 位于最底层 runtime/，供 vcs/、store/、domain/、approval/、audit/ 单向复用。
 */

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isAiReviewPath, isRepoRelativePath } from '@dsh-review/protocol';

/** 判断 targetPath 是否严格位于 dirPath 目录之内（或相等），跨平台大小写归一化。 */
export function isPathInsideDir(dirPath: string, targetPath: string): boolean {
    const resolvedDir = path.resolve(dirPath);
    const resolvedTarget = path.resolve(targetPath);
    const norm = (p: string): string => {
        const cleaned = p.replaceAll('\\', '/').replace(/\/+$/, '');
        return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
    };
    const d = norm(resolvedDir);
    const t = norm(resolvedTarget);
    return t === d || t.startsWith(`${d}/`);
}

/** 逐段核验路径及全部现存父祖先链（即使目标新文件 ENOENT），拦截符号链接目录逃逸。 */
export async function hasSymlinkEscape(
    root: string,
    relPaths: readonly string[],
): Promise<boolean> {
    const resolvedRoot = await realpath(root).catch(() => null);
    if (!resolvedRoot) return true;
    const normalizeCmp = (p: string): string =>
        process.platform === 'win32' ? p.toLowerCase() : p;
    for (const rel of relPaths) {
        if (!isRepoRelativePath(rel) || isAiReviewPath(rel)) return true;
        const segments = rel.split('/');
        for (let i = 1; i <= segments.length; i += 1) {
            const prefix = segments.slice(0, i).join('/');
            const abs = path.join(root, prefix);
            const info = await lstat(abs).catch((error: NodeJS.ErrnoException) =>
                error.code === 'ENOENT' ? null : 'error',
            );
            if (info === 'error') return true;
            if (info === null) break;
            if (info.isSymbolicLink()) return true;
            if (i < segments.length && !info.isDirectory()) return true;
            const real = await realpath(abs).catch(() => null);
            if (!real) return true;
            const checkRel = path.relative(resolvedRoot, real).replaceAll('\\', '/');
            if (normalizeCmp(checkRel) !== normalizeCmp(prefix)) return true;
        }
    }
    return false;
}
