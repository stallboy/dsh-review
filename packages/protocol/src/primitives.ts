/**
 * 协议校验基础原语与异常类型（零 Node 依赖），供协议模块与结果校验器共享。
 */

/** 通用 JSON 对象键值对类型，用于未收窄载荷（如 `ManagedCommand.payload`、`ManagedQuery.params`）。 */
export type JsonRecord = Record<string, unknown>;

/**
 * 协议运行时校验失败时抛出的标准异常（默认 HTTP 状态码 422）。
 * 中央服务（`apps/server`）路由层会捕获此异常并映射为结构化错误响应。
 */
export class ProtocolError extends Error {
    constructor(
        readonly code: string,
        message = code,
        readonly status = 422,
    ) {
        super(message);
    }
}

export function record(value: unknown, field: string): JsonRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ProtocolError('bad_request', `无效协议字段：${field}`);
    }
    return value as JsonRecord;
}

export function textValue(value: unknown, field: string, max = 400): string {
    if (typeof value !== 'string' || !value.trim() || value.length > max) {
        throw new ProtocolError('bad_request', `无效协议字段：${field}`);
    }
    return value.trim();
}

export function entityId(value: unknown, field: string): string {
    const id = textValue(value, field, 128);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) {
        throw new ProtocolError('bad_request', `无效协议字段：${field}`);
    }
    return id;
}

export function positiveInteger(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new ProtocolError('bad_request', `无效协议字段：${field}`);
    }
    return value;
}

export function nonNegativeInteger(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new ProtocolError('bad_request', `无效协议字段：${field}`);
    }
    return value;
}
