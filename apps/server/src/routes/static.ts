import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { CentralError } from '../database.js';

const STATIC_MIME: Readonly<Record<string, string>> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
};

const STATIC_CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'";

export function registerStaticRoutes(app: FastifyInstance, webDir: string): void {
    const resolvedWebDir = path.resolve(webDir);

    app.get('/*', async (req, reply) => {
        if (req.url.startsWith('//')) {
            throw new CentralError(400, 'bad_request', '请求路径无效');
        }
        const pathname = new URL(req.url, 'http://local').pathname;
        if (pathname.startsWith('//')) {
            throw new CentralError(400, 'bad_request', '请求路径无效');
        }
        if (pathname.startsWith('/api/') || pathname.startsWith('/node-api/')) {
            throw new CentralError(404, 'not_found', '接口不存在');
        }
        let decodedPath: string;
        try {
            decodedPath = decodeURIComponent(pathname);
        } catch {
            throw new CentralError(400, 'bad_request', '请求路径编码无效');
        }
        if (decodedPath.startsWith('//')) {
            throw new CentralError(400, 'bad_request', '请求路径无效');
        }
        const asset = decodedPath.replace(/^\/+/, '') || 'index.html';
        const requested = path.resolve(resolvedWebDir, asset);
        if (
            !requested.startsWith(resolvedWebDir + path.sep) &&
            requested !== path.resolve(resolvedWebDir, 'index.html')
        ) {
            throw new CentralError(403, 'forbidden', '路径越界');
        }

        let file: string;
        try {
            file = await realpath(requested);
        } catch {
            if (path.extname(asset)) throw new CentralError(404, 'not_found', '资源不存在');
            try {
                file = await realpath(path.join(resolvedWebDir, 'index.html'));
            } catch {
                throw new CentralError(503, 'web_not_built', '前端尚未构建，请运行 npm run build');
            }
        }
        const root = await realpath(resolvedWebDir);
        if (!file.startsWith(root + path.sep)) {
            throw new CentralError(403, 'forbidden', '路径越界');
        }
        reply.type(STATIC_MIME[path.extname(file)] ?? 'application/octet-stream');
        reply.header('content-security-policy', STATIC_CSP);
        return readFile(file);
    });
}
