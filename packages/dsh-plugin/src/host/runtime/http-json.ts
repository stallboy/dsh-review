/**
 * 宿主轻量 HTTP JSON 请求/响应原语：
 * 位于底层 runtime/，供 api/ 与 audit/stage-channel.ts 单向复用，消除 audit → api 反向依赖。
 */

import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { ApiError } from '../domain/types.js';

const BODY_LIMIT = 2 * 1024 * 1024;
const INTERNAL_BODY = Symbol('internal-body');

export type ApiRequest =
    | IncomingMessage
    | {
          method: string;
          url: string;
          headers: IncomingHttpHeaders;
          [INTERNAL_BODY]: Record<string, unknown>;
      };

export interface ApiResponse {
    statusCode: number;
    setHeader(name: string, value: string): unknown;
    end(value?: string | Uint8Array): unknown;
}

export function internalRequest(
    method: string,
    url: string,
    body: Record<string, unknown>,
): ApiRequest {
    return { method, url, headers: {}, [INTERNAL_BODY]: body };
}

export function sendJson(res: ApiResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(body);
}

export function sendError(res: ApiResponse, error: unknown): void {
    if (error instanceof ApiError) {
        sendJson(res, error.status, {
            error: { code: error.code, message: error.message, details: error.details ?? {} },
        });
        return;
    }
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, 500, { error: { code: 'internal', message, details: {} } });
}

export async function readJson(req: ApiRequest): Promise<Record<string, unknown>> {
    if (INTERNAL_BODY in req) return req[INTERNAL_BODY];
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        size += buffer.length;
        if (size > BODY_LIMIT) throw new ApiError(413, 'bad_request', '请求体过大');
        chunks.push(buffer);
    }
    if (chunks.length === 0) return {};
    try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new ApiError(400, 'bad_request', '请求体必须是 JSON 对象');
        }
        return parsed as Record<string, unknown>;
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(400, 'bad_request', '请求体不是合法 JSON');
    }
}
