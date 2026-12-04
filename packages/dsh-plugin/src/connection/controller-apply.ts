/**
 * 连接配置应用与切换编排（从 `controller.ts` 拆离）：
 * 支持本机中央按需下载/启动、已有中央凭据核验、离线容灾切回本机以及失败快照回滚。
 */

import { parseCenterAddress } from './central-client.js';
import type { ConnectionConfig, ConnectionSecrets } from './config.js';
import type { LocalCentralRuntime, RuntimeProgress } from './local-runtime.js';
import {
    ConnectionIssueError,
    isCentralOffline,
    type CentralCheck,
    type NodeStatus,
} from './ownership.js';

export interface ApplyConnectionContext {
    readonly staticManaged: boolean;
    readonly disposed: boolean;
    readonly localRunning: boolean;
    readonly runtime: LocalCentralRuntime;
    getConfig(): ConnectionConfig | null;
    setConfig(next: ConnectionConfig | null): void;
    getSecrets(): ConnectionSecrets;
    setSecrets(next: ConnectionSecrets): void;
    getPhase(): 'stopped' | 'starting' | 'ready' | 'error';
    setPhase(next: 'stopped' | 'starting' | 'ready' | 'error'): void;
    setClaimed(): void;
    setRuntimeProgress(progress: RuntimeProgress | undefined): void;
    closeGateway(): void;
    persist(): Promise<void>;
    record(message: string, detail?: string): void;
    fail(error: unknown, fallback: string): void;
    savedCredentials(
        centralId: string,
        centerUrl: string,
    ): { nodeId: string; token: string } | undefined;
    checkExpectedCentral(input: Record<string, unknown>, info: CentralCheck): void;
    requireRegistrationSupport(info: CentralCheck): void;
    inspectCentral(centerUrl: string): Promise<CentralCheck>;
    verifyCredentials(
        centerUrl: string,
        info: CentralCheck,
        token: string,
        nodeId?: string,
    ): Promise<NodeStatus>;
    localEntry(verifyCache: boolean): Promise<URL | undefined>;
    localBlockers(centralId: string): ConnectionIssueError | undefined;
    idle(includeCentral?: boolean): Promise<NodeStatus | null>;
    shutdown(releaseLock?: boolean, disconnectNode?: boolean): Promise<void>;
    resume(entry?: URL): Promise<void>;
}

export async function runApplyConnection(
    ctx: ApplyConnectionContext,
    input: Record<string, unknown>,
): Promise<void> {
    if (input.mode !== 'local' && input.mode !== 'external') {
        throw new Error('请选择中央连接方式');
    }
    if (ctx.staticManaged) await ctx.idle();
    const mode = input.mode;
    const currentConfig = ctx.getConfig();
    const currentSecrets = ctx.getSecrets();
    const reviewIdentity =
        typeof input.reviewIdentity === 'string'
            ? input.reviewIdentity.trim()
            : (currentSecrets.localReviewIdentity ?? currentConfig?.reviewIdentity ?? '');
    if (mode === 'local' && (!reviewIdentity || reviewIdentity.length > 160)) {
        throw new Error('请填写有效的本机审核身份');
    }
    if (
        mode === 'local' &&
        currentSecrets.localReviewIdentity &&
        reviewIdentity !== currentSecrets.localReviewIdentity
    ) {
        throw new Error('本机审核身份已初始化，不能通过修改连接配置更换操作者');
    }
    const centerUrl =
        mode === 'external' ? parseCenterAddress(input.centerUrl ?? currentConfig?.centerUrl) : '';
    let centralId =
        mode === 'local'
            ? (currentSecrets.localCentralId ??
              (currentConfig?.mode === 'local' ? currentConfig.centralId : ''))
            : '';
    let credentials: { nodeId: string; token: string } | undefined;
    const label = typeof input.label === 'string' ? input.label.trim() : undefined;
    if (label && label.length > 80) throw new Error('连接名称不能超过 80 个字符');

    if (mode === 'external') {
        const info = await ctx.inspectCentral(centerUrl);
        ctx.checkExpectedCentral(input, info);
        centralId = info.centralId;
        const previous = ctx.savedCredentials(centralId, centerUrl);
        const supplied = typeof input.token === 'string' ? input.token.trim() : '';
        const nodeId =
            (typeof input.nodeId === 'string' ? input.nodeId.trim() : '') || previous?.nodeId || '';
        const token = supplied || (nodeId === previous?.nodeId ? previous.token : '');
        if (!/^[\w-]{16,128}$/.test(nodeId)) {
            throw new ConnectionIssueError(
                'credentials',
                'invalid_node_id',
                '请填写中央签发的节点 ID',
                undefined,
                info.registrationCompatibility,
            );
        }
        if (!/^[\w-]{20,256}$/.test(token)) {
            throw new ConnectionIssueError(
                'credentials',
                'invalid_token',
                '请填写中央签发的节点 Token',
                undefined,
                info.registrationCompatibility,
            );
        }
        credentials = { nodeId, token };
        const target = await ctx.verifyCredentials(centerUrl, info, token, nodeId);
        ctx.requireRegistrationSupport(info);
        const saved = currentConfig?.profiles[centralId];
        if (saved && saved.nodeId !== credentials.nodeId) {
            throw new Error('该中央已有另一节点绑定，拒绝替换现有节点身份');
        }
        if (
            currentConfig?.enabled &&
            currentConfig.centralId !== centralId &&
            target.activeInstance === true
        ) {
            throw new ConnectionIssueError(
                'registration',
                'instance_conflict',
                '目标中央已连接相同节点的活动实例',
            );
        }
    }

    const same = Boolean(
        currentConfig &&
            currentConfig.mode === mode &&
            (mode === 'local' || currentConfig.centralId === centralId),
    );
    if (
        same &&
        currentConfig &&
        ctx.getPhase() === 'ready' &&
        (mode === 'local' || currentConfig.centerUrl === centerUrl)
    ) {
        const profile = currentConfig.profiles[centralId];
        if (
            mode === 'external' &&
            profile &&
            label !== undefined &&
            profile.label !== (label || undefined)
        ) {
            const previousLabel = profile.label;
            profile.label = label || undefined;
            try {
                await ctx.persist();
            } catch (error) {
                profile.label = previousLabel;
                throw error;
            }
        }
        return;
    }
    if (
        currentConfig?.forcedStopped &&
        (!same || (mode === 'external' && currentConfig.centerUrl !== centerUrl))
    ) {
        throw new ConnectionIssueError(
            'startup',
            'connection_busy',
            '请先恢复强制退出的原连接，再切换中央或修改地址',
        );
    }
    if (mode === 'local') ctx.setRuntimeProgress({ stage: 'preparing' });
    const entry =
        mode === 'local'
            ? ((await ctx.localEntry(true)) ??
              (await ctx.runtime.download(input.confirmRuntimeDownload, (progress) => {
                  ctx.setRuntimeProgress(progress);
              })))
            : undefined;
    if (ctx.disposed) throw new Error('插件正在停止');
    if (mode === 'local') ctx.setRuntimeProgress({ stage: 'switching' });
    if (!same || ctx.getPhase() === 'ready') {
        try {
            await ctx.idle();
        } catch (error) {
            if (
                mode !== 'local' ||
                currentConfig?.mode !== 'external' ||
                !isCentralOffline(error)
            ) {
                throw error;
            }
            await ctx.shutdown(false, false);
            try {
                const issue = ctx.localBlockers(currentConfig.centralId);
                if (issue) throw issue;
            } catch (journalError) {
                ctx.setPhase('error');
                ctx.fail(journalError, '无法核验原连接的本机执行记录');
                throw journalError;
            }
            ctx.record('原中央不可达，保留原连接配置和执行记录，继续启动本机中央');
        }
    }

    const latestConfig = ctx.getConfig();
    const latestSecrets = ctx.getSecrets();
    const priorConfigSnapshot = latestConfig ? structuredClone(latestConfig) : null;
    const priorSecretsSnapshot = structuredClone(latestSecrets);
    const profiles = structuredClone(latestConfig?.profiles ?? {});
    if (latestConfig?.mode === 'external') {
        const priorNode = latestSecrets.nodes[latestConfig.centralId];
        let priorProfile = profiles[latestConfig.centralId];
        if (!priorProfile && priorNode) {
            priorProfile = { nodeId: priorNode.nodeId, workspaces: [] };
            profiles[latestConfig.centralId] = priorProfile;
        }
        if (priorProfile) priorProfile.centerUrl = latestConfig.centerUrl;
    }
    ctx.setClaimed();
    await ctx.shutdown(false);
    await ctx.runtime.discardReplaced();
    ctx.setConfig({
        version: 1,
        enabled: true,
        mode,
        centerUrl,
        centralId,
        reviewIdentity: mode === 'local' ? reviewIdentity : '',
        ...(latestConfig?.executionSettings
            ? { executionSettings: latestConfig.executionSettings }
            : {}),
        profiles,
        ...(latestConfig?.forcedStopped ? { forcedStopped: true } : {}),
    });
    if (credentials) {
        const nextSecrets = { ...ctx.getSecrets(), nodes: { ...ctx.getSecrets().nodes } };
        nextSecrets.nodes[centralId] = credentials;
        ctx.setSecrets(nextSecrets);
        let profile = profiles[centralId];
        if (!profile) {
            profile = { nodeId: credentials.nodeId, workspaces: [] };
            profiles[centralId] = profile;
        }
        profile.centerUrl = centerUrl;
        if (label !== undefined) profile.label = label || undefined;
    } else {
        ctx.setRuntimeProgress({ stage: 'starting' });
    }
    try {
        await ctx.resume(entry);
    } catch (error) {
        // 非本机新建中央落盘场景，失败时回滚内存快照并确保网关关闭，避免配置/运行态撕裂。
        if (!ctx.localRunning) {
            ctx.setConfig(priorConfigSnapshot);
            ctx.setSecrets(priorSecretsSnapshot);
            ctx.closeGateway();
        }
        throw error;
    }
}
