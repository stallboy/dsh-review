/**
 * 中央服务端强类型 HTTP 客户端：
 * 统一封装地址规范化、敏感 Token 脱敏、`/api/v1/info` 探测、`node-api/v1/status` 凭据校验、
 * 本地审核者登录换取 Cookie 与项目绑定请求。
 */

import { PROTOCOL_VERSION } from '@dsh-review/protocol';
import { normalizeCenterUrl } from './config.js';
import {
    CentralOfflineError,
    CentralRequestError,
    ConnectionIssueError,
    isCentralOffline,
    type CentralCheck,
    type NodeStatus,
} from './ownership.js';

export function parseCenterAddress(value: unknown): string {
    try {
        return normalizeCenterUrl(value);
    } catch (error) {
        throw new ConnectionIssueError(
            'address',
            'invalid_address',
            error instanceof TypeError
                ? '中央地址格式无效，请填写完整的服务地址'
                : (error as Error).message,
        );
    }
}

export async function centralRequest<T = Record<string, unknown>>(params: {
    centerUrl: string;
    pathname: string;
    token?: string;
    payload?: unknown;
    redact?: (text: string, token?: string) => string;
}): Promise<T> {
    const { centerUrl, pathname, token, payload, redact } = params;
    const response = await fetch(new URL(pathname.replace(/^\//, ''), centerUrl), {
        method: payload === undefined ? 'GET' : 'POST',
        headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
        const value = (await response.json().catch(() => null)) as {
            error?: { message?: unknown; code?: unknown };
        } | null;
        const message = value?.error?.message;
        throw new CentralRequestError(
            response.status,
            typeof message === 'string'
                ? redact
                    ? redact(message, token)
                    : message
                : `中央请求失败（HTTP ${response.status}）`,
            typeof value?.error?.code === 'string' ? value.error.code : undefined,
        );
    }
    return (await response.json()) as T;
}

export async function inspectCentralServer(
    centerUrl: string,
    redact?: (text: string, token?: string) => string,
): Promise<CentralCheck> {
    const info = await centralRequest<{
        protocolVersion?: unknown;
        centralId?: unknown;
        registrationCapabilities?: { executionConfigHash?: unknown };
    }>({ centerUrl, pathname: 'api/v1/info', ...(redact ? { redact } : {}) }).catch((error) => {
        if (isCentralOffline(error)) throw new CentralOfflineError();
        throw new ConnectionIssueError(
            'server',
            'server_unavailable',
            '无法读取中央服务器信息',
            error instanceof CentralRequestError ? `HTTP ${error.status}` : undefined,
        );
    });
    if (
        !info ||
        typeof info.protocolVersion !== 'number' ||
        typeof info.centralId !== 'string' ||
        !/^[\w-]{16,128}$/.test(info.centralId)
    ) {
        throw new ConnectionIssueError(
            'server',
            'invalid_central_info',
            '此地址未返回有效的中央服务信息',
        );
    }
    if (info.protocolVersion !== PROTOCOL_VERSION) {
        throw new ConnectionIssueError(
            'server',
            'protocol_mismatch',
            '中央协议版本不兼容',
            `中央协议 ${info.protocolVersion} · 插件协议 ${PROTOCOL_VERSION}`,
        );
    }
    const support = info.registrationCapabilities?.executionConfigHash;
    return {
        centralId: info.centralId,
        protocolVersion: info.protocolVersion,
        registrationCompatibility:
            support === true ? 'supported' : support === false ? 'incompatible' : 'unknown',
    };
}

export async function verifyNodeCredentials(params: {
    centerUrl: string;
    info: CentralCheck;
    token: string;
    nodeId?: string;
    redact?: (text: string, token?: string) => string;
}): Promise<NodeStatus> {
    const { centerUrl, info, token, nodeId, redact } = params;
    const status = await centralRequest<NodeStatus>({
        centerUrl,
        pathname: 'node-api/v1/status',
        token,
        payload: {},
        ...(redact ? { redact } : {}),
    }).catch((error) => {
        const httpStatus = error instanceof CentralRequestError ? error.status : undefined;
        const rejected = httpStatus === 401 || httpStatus === 403;
        throw new ConnectionIssueError(
            'credentials',
            rejected ? 'credential_rejected' : 'credential_check_failed',
            rejected ? '中央服务器拒绝了节点凭据' : '暂时无法验证节点凭据',
            httpStatus ? `HTTP ${httpStatus}` : undefined,
            info.registrationCompatibility,
        );
    });
    if (status?.centralId !== info.centralId) {
        throw new ConnectionIssueError(
            'server',
            'central_identity_changed',
            '中央身份发生变化，请重新核对地址',
        );
    }
    if (
        typeof status.nodeId !== 'string' ||
        !status.nodeId ||
        (nodeId && status.nodeId !== nodeId)
    ) {
        throw new ConnectionIssueError(
            'credentials',
            'node_id_mismatch',
            '节点 ID 与接入凭据不匹配',
            undefined,
            info.registrationCompatibility,
        );
    }
    return status;
}

export async function loginLocalCentralSession(
    centerUrl: string,
    password: string,
): Promise<string> {
    const response = await fetch(new URL('api/v1/auth/login', centerUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'local', password }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('本机审核会话初始化失败');
    return (
        response.headers
            .getSetCookie()
            .find((value) => value.startsWith('dsh_review_session='))
            ?.split(';')[0] ?? ''
    );
}
