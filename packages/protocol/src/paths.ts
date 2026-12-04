/**
 * 全仓共享的纯词法路径规范化与安全边界判定（零 Node 依赖，SPEC I12）。
 * 下沉至协议层以根治宿主 VCS 层与领域存储层之间的反向依赖。
 */

const FORBIDDEN_SEGMENTS = new Set(['.ai-review', '.tmp', 'node_modules', '.git', '.svn']);

/** 规范化仓库内相对路径：统一正斜杠并剥离前导 `./` 与尾部多余 `/`。 */
export function normalizeRepoPath(value: string): string {
    return value
        .trim()
        .replaceAll('\\', '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/\/+$/, '');
}

/** 校验合法的仓库内相对路径（拒绝反斜杠、绝对路径、盘符、空段、`.`、`..` 及控制字符）。 */
export function isRepoRelativePath(value: string): boolean {
    if (!value || value.includes('\\') || value.startsWith('/') || value.endsWith('/'))
        return false;
    if (/[\r\n\0]/.test(value)) return false;
    if (/^[A-Za-z]:/.test(value)) return false;
    const segments = value.split('/');
    for (const segment of segments) {
        if (segment.length === 0 || segment === '.' || segment === '..') return false;
    }
    return true;
}

/** 任意层级大小写不敏感拦截 .ai-review / .tmp / node_modules / .git / .svn（防嵌套逃逸）。 */
export function isAiReviewPath(filePath: string): boolean {
    const normalized = filePath.replaceAll('\\', '/');
    const segments = normalized.split('/').map((segment) => segment.toLowerCase());
    return segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment));
}
