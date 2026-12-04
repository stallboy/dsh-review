/**
 * 共享 URL 校验与规范化原语（零 Node 依赖）。
 */

/** 仅允许安全外链协议（http / https / mailto），阻断 javascript:/data:/vbscript: 注入。 */
export function safeExternalHref(raw: string | null | undefined): string | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (
            parsed.protocol === 'http:' ||
            parsed.protocol === 'https:' ||
            parsed.protocol === 'mailto:'
        ) {
            return trimmed;
        }
        return null;
    } catch {
        return null;
    }
}

/** 校验并规范化中央服务地址（公网强制 HTTPS，本机回环允许 HTTP，禁止凭据/查询/片段）。 */
export function normalizeCenterUrl(input: unknown): string {
    if (typeof input !== 'string' || !input.trim()) throw new Error('请填写中央服务地址');
    const url = new URL(input.trim());
    if (url.username || url.password || url.search || url.hash) {
        throw new Error('中央地址不能包含凭据、查询参数或片段');
    }
    if (
        url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    ) {
        throw new Error('已有中央须使用 HTTPS，本机回环地址可使用 HTTP');
    }
    url.pathname = url.pathname.replace(/\/*$/, '/');
    return url.href;
}
