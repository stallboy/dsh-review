/** 中央工作台嵌入式 iframe 视图、路由持久化与跨窗体消息校验。 */

import { safeExternalHref } from '@dsh-review/protocol';
import type { ConnectionStatus, ReactLike } from './types.js';

export type PanelTab = 'connection' | 'projects' | 'central';

export const CENTRAL_HOME = '/dsh-code-review/central/';
const PANEL_STATE_KEY = 'dsh-code-review:panel-state:v1';
const CLIENT_ERROR_THROTTLE_MS = 2000;

export interface PersistedPanelState {
    tab?: PanelTab;
    centralId?: string;
    centralRoute?: string;
}

export interface FrameProjectTarget {
    centralId: string;
    projectId?: string;
    commandId?: string;
}

export function normalizeCentralRoute(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (
        !trimmed.startsWith('/') ||
        trimmed.startsWith('//') ||
        trimmed.length > 512 ||
        /[\\\x00-\x1f\x7f]/.test(trimmed)
    ) {
        return undefined;
    }
    return trimmed;
}

export function readPersistedPanelState(): PersistedPanelState {
    try {
        if (typeof window === 'undefined' || !window.sessionStorage) return {};
        const raw = window.sessionStorage.getItem(PANEL_STATE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return {};
        const tab =
            parsed.tab === 'connection' || parsed.tab === 'projects' || parsed.tab === 'central'
                ? parsed.tab
                : undefined;
        const centralId = typeof parsed.centralId === 'string' ? parsed.centralId : undefined;
        const centralRoute = normalizeCentralRoute(parsed.centralRoute);
        return {
            ...(tab ? { tab } : {}),
            ...(centralId ? { centralId } : {}),
            ...(centralRoute ? { centralRoute } : {}),
        };
    } catch {
        return {};
    }
}

export function writePersistedPanelState(next: PersistedPanelState): void {
    try {
        if (typeof window === 'undefined' || !window.sessionStorage) return;
        window.sessionStorage.setItem(PANEL_STATE_KEY, JSON.stringify(next));
    } catch {
        // 忽略受限环境或无 sessionStorage 时的持久化失败。
    }
}

export type ClientErrorReporter = (payload: {
    source: string;
    message: string;
    stack?: string;
    route?: string;
}) => void;

export function createClientErrorReporter(getControlToken: () => string): ClientErrorReporter {
    let lastReportAt = 0;
    let lastReportKey = '';

    return (payload) => {
        const token = getControlToken();
        if (!token || typeof fetch !== 'function') return;
        const now = Date.now();
        const key = `${payload.source}:${payload.message}:${payload.route ?? ''}`;
        if (key === lastReportKey && now - lastReportAt < CLIENT_ERROR_THROTTLE_MS) return;
        lastReportAt = now;
        lastReportKey = key;
        try {
            const base = typeof document === 'undefined' ? '/' : document.baseURI;
            const url = new URL('/dsh-code-review/connection/client-error', base);
            void fetch(url.toString(), {
                method: 'POST',
                cache: 'no-store',
                headers: {
                    'content-type': 'application/json',
                    'x-dsh-review-control': token,
                },
                body: JSON.stringify(payload),
            }).catch(() => undefined);
        } catch {
            // 忽略错误上报自身的异常。
        }
    };
}

export interface CentralWorkbenchFrameProps {
    tab: PanelTab;
    status: ConnectionStatus | null;
    starting: boolean;
    frameProject: FrameProjectTarget | null;
    initialPersisted: PersistedPanelState;
    reportClientError: ClientErrorReporter;
}

export function createCentralWorkbenchFrame(
    React: ReactLike,
): (props: CentralWorkbenchFrameProps) => unknown {
    const h = React.createElement;
    const { useEffect, useMemo, useRef } = React;

    return function CentralWorkbenchFrame({
        tab,
        status,
        starting,
        frameProject,
        initialPersisted,
        reportClientError,
    }: CentralWorkbenchFrameProps) {
        const iframeRef = useRef<HTMLIFrameElement | null>(null);
        const tabRef = useRef<PanelTab>(tab);
        const activeCentralIdRef = useRef(initialPersisted.centralId ?? '');
        const savedCentralRouteRef = useRef<{ centralId?: string; route?: string }>({
            centralId: initialPersisted.centralId,
            route: initialPersisted.centralRoute,
        });
        const reportRef = useRef(reportClientError);

        useEffect(() => {
            tabRef.current = tab;
        }, [tab]);

        useEffect(() => {
            reportRef.current = reportClientError;
        }, [reportClientError]);

        useEffect(() => {
            if (status?.centralId) {
                activeCentralIdRef.current = status.centralId;
                if (
                    savedCentralRouteRef.current.centralId &&
                    savedCentralRouteRef.current.centralId !== status.centralId
                ) {
                    savedCentralRouteRef.current = { centralId: status.centralId };
                }
            }
            writePersistedPanelState({
                tab,
                ...(activeCentralIdRef.current ? { centralId: activeCentralIdRef.current } : {}),
                ...(savedCentralRouteRef.current.route
                    ? { centralRoute: savedCentralRouteRef.current.route }
                    : {}),
            });
        }, [tab, status?.centralId]);

        useEffect(() => {
            if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
                return;
            }
            const onMessage = (event: MessageEvent): void => {
                if (
                    event.origin &&
                    window.location?.origin &&
                    event.origin !== window.location.origin
                ) {
                    return;
                }
                const frameWindow = iframeRef.current?.contentWindow;
                if (frameWindow && event.source && event.source !== frameWindow) {
                    return;
                }
                const data = event.data as Record<string, unknown> | null;
                if (!data || typeof data !== 'object') return;
                if (data.type === 'dsh-code-review:route') {
                    const route = normalizeCentralRoute(data.route);
                    if (!route) return;
                    savedCentralRouteRef.current = {
                        centralId: activeCentralIdRef.current || undefined,
                        route,
                    };
                    writePersistedPanelState({
                        tab: tabRef.current,
                        ...(activeCentralIdRef.current
                            ? { centralId: activeCentralIdRef.current }
                            : {}),
                        centralRoute: route,
                    });
                } else if (data.type === 'dsh-code-review:client-error') {
                    reportRef.current({
                        source: typeof data.source === 'string' ? data.source : 'central-web',
                        message:
                            typeof data.message === 'string' ? data.message : '中央工作台渲染异常',
                        ...(typeof data.stack === 'string' ? { stack: data.stack } : {}),
                        ...(typeof data.route === 'string' ? { route: data.route } : {}),
                    });
                }
            };
            window.addEventListener('message', onMessage);
            return () => window.removeEventListener('message', onMessage);
        }, []);

        const explicitFramePath =
            frameProject && frameProject.centralId === status?.centralId
                ? frameProject.commandId
                    ? `${CENTRAL_HOME}tasks?${new URLSearchParams({
                          commandId: frameProject.commandId,
                          ...(frameProject.projectId ? { projectId: frameProject.projectId } : {}),
                      })}`
                    : frameProject.projectId
                      ? `${CENTRAL_HOME}projects/${encodeURIComponent(frameProject.projectId)}`
                      : null
                : null;

        const showCentralFrame = Boolean(
            tab === 'central' && !status?.staticManaged && status?.phase === 'ready' && !starting,
        );
        const frameGeneration = status?.generation;
        const frameCentralId = status?.centralId;

        // 仅在挂载/切回中央工作台、显式跳页或连接代际变化时解析 iframe 入口，避免 3 秒轮询触发重载闪烁。
        const mountedFramePath = useMemo(() => {
            if (!showCentralFrame || frameCentralId === undefined) return null;
            if (explicitFramePath !== null) return explicitFramePath;
            const saved = savedCentralRouteRef.current;
            return saved.route && (!saved.centralId || saved.centralId === frameCentralId)
                ? `${CENTRAL_HOME}${saved.route.slice(1)}`
                : CENTRAL_HOME;
        }, [showCentralFrame, frameGeneration, frameCentralId, explicitFramePath]);

        if (tab !== 'central') return null;

        const safeStaticCenterUrl = status?.centerUrl ? safeExternalHref(status.centerUrl) : null;
        if (status?.staticManaged) {
            return safeStaticCenterUrl
                ? h(
                      'div',
                      { className: 'dcr-body' },
                      h(
                          'section',
                          { className: 'dcr-card' },
                          h('h2', null, '既有中央工作台'),
                          h(
                              'p',
                              null,
                              '当前节点处于静态托管模式（managed-node.json），请在对应中央工作台处理评审任务。',
                          ),
                          h(
                              'a',
                              {
                                  className: 'dcr-btn p',
                                  href: safeStaticCenterUrl,
                                  target: '_blank',
                                  rel: 'noopener noreferrer',
                              },
                              '打开已有中央工作台',
                          ),
                      ),
                  )
                : h(
                      'div',
                      { className: 'dcr-empty' },
                      '静态托管节点配置中的中央地址无效，请检查 managed-node.json。',
                  );
        }

        if (showCentralFrame && status && mountedFramePath) {
            return h('iframe', {
                ref: iframeRef,
                className: 'dcr-central-frame',
                title: '中央工作台',
                src: mountedFramePath,
                key: `${status.generation}:${mountedFramePath}`,
            });
        }

        return h('div', { className: 'dcr-empty' }, '中央尚未就绪，请在中央连接中应用配置或重试。');
    };
}
