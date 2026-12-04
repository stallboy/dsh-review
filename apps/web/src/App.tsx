import { Component, useContext, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
    ApiError,
    clearSession,
    registerUnauthorizedHandler,
    request,
    setSession,
    type Session,
} from './api.js';
import { Empty, ErrorBox, message, UserContext } from './components/Common.js';
import common from './styles/Common.module.css';
import layout from './styles/Layout.module.css';
import { CandidatePage } from './views/CandidatePage.js';
import { Login } from './views/Login.js';
import { Nodes } from './views/Nodes.js';
import { ProjectPage } from './views/ProjectPage.js';
import { Projects } from './views/Projects.js';
import { Queue } from './views/Queue.js';
import { Reports } from './views/Reports.js';
import { Tasks } from './views/Tasks.js';
import { Workbench } from './views/Workbench.js';

interface WebErrorBoundaryProps {
    resetKey: string;
    children: ReactNode;
}

interface WebErrorBoundaryState {
    error: Error | null;
}

class WebErrorBoundary extends Component<WebErrorBoundaryProps, WebErrorBoundaryState> {
    override state: WebErrorBoundaryState = { error: null };

    static getDerivedStateFromError(error: Error): WebErrorBoundaryState {
        return { error };
    }

    override componentDidUpdate(prevProps: WebErrorBoundaryProps): void {
        if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
            this.setState({ error: null });
        }
    }

    override componentDidCatch(error: Error, info: ErrorInfo): void {
        console.error('[dsh-code-review] 中央工作台渲染异常:', error, info);
        try {
            if (window.parent && window.parent !== window && window.location?.origin) {
                window.parent.postMessage(
                    {
                        type: 'dsh-code-review:client-error',
                        source: 'central-web',
                        message: error.message || String(error),
                        stack: [error.stack ?? '', info.componentStack ?? '']
                            .filter(Boolean)
                            .join('\n'),
                        route: this.props.resetKey,
                    },
                    window.location.origin,
                );
            }
        } catch {
            // 忽略 postMessage 失败。
        }
    }

    override render() {
        if (this.state.error) {
            return (
                <div className={common.notice} role="alert">
                    <strong>页面渲染出现异常</strong>
                    <p>{this.state.error.message || '未知前端错误'}</p>
                    <div className={common.actions}>
                        <button
                            type="button"
                            className={common.primary}
                            onClick={() => this.setState({ error: null })}
                        >
                            重试当前页面
                        </button>
                        <button type="button" onClick={() => window.location.reload()}>
                            刷新工作台
                        </button>
                    </div>
                </div>
            );
        }
        return this.props.children;
    }
}

const NAVIGATION: ReadonlyArray<readonly [string, string, string]> = [
    ['/', '◫', '工作台'],
    ['/projects', '▤', '项目管理'],
    ['/reports', '≡', '审查报告'],
    ['/queue', '◇', '问题队列'],
    ['/tasks', '↗', '任务记录'],
    ['/nodes', '⌘', '执行节点'],
];

export function App() {
    const queryClient = useQueryClient();

    useEffect(() => {
        registerUnauthorizedHandler(() => clearSession(queryClient));
        return () => registerUnauthorizedHandler(null);
    }, [queryClient]);

    const session = useQuery({
        queryKey: ['session'],
        queryFn: async ({ signal }) => {
            try {
                const value = await request<Session>('/auth/session', 'GET', undefined, signal);
                // 在 queryFn 内同步写入 csrfToken，消除子组件挂载时 csrfToken 尚未更新的时序竞态。
                setSession(value);
                return value;
            } catch (error) {
                if (error instanceof ApiError && error.status === 401) {
                    setSession(null);
                }
                throw error;
            }
        },
        refetchInterval: 60_000,
    });

    useEffect(() => {
        if (session.error instanceof ApiError && session.error.status === 401) {
            clearSession(queryClient);
        } else if (session.data) {
            setSession(session.data);
        }
    }, [session.data, session.error, queryClient]);

    if (session.isPending) {
        return (
            <main className={layout.login}>
                <Empty>正在连接评审中心…</Empty>
            </main>
        );
    }
    if (!session.data) {
        return (
            <Login
                onLogin={(value) => {
                    setSession(value);
                    queryClient.setQueryData(['session'], value);
                }}
                error={
                    session.error instanceof ApiError && session.error.status === 401
                        ? null
                        : session.error
                }
            />
        );
    }
    const onLogout = session.data.localAccess
        ? undefined
        : async () => {
              await request('/auth/logout', 'POST');
              clearSession(queryClient);
          };

    return (
        <UserContext.Provider value={session.data.user}>
            <WebErrorBoundary resetKey="shell">
                <Shell onLogout={onLogout} />
            </WebErrorBoundary>
        </UserContext.Provider>
    );
}

function Shell({ onLogout }: { onLogout?: () => Promise<void> }) {
    const user = useContext(UserContext);
    const location = useLocation();
    const [error, setError] = useState('');
    const currentRoute = `${location.pathname}${location.search}`;

    useEffect(() => {
        try {
            if (window.parent && window.parent !== window && window.location?.origin) {
                window.parent.postMessage(
                    { type: 'dsh-code-review:route', route: currentRoute },
                    window.location.origin,
                );
            }
        } catch {
            // 忽略嵌入路由同步失败。
        }
    }, [currentRoute]);

    return (
        <div className={layout.shell}>
            <aside className={layout.sidebar}>
                <Link className={layout.brand} to="/">
                    <span className={layout.mark}>R</span>
                    <span>
                        评审中心<small>DSH REVIEW</small>
                    </span>
                </Link>
                <div className={layout.navLabel}>工作空间</div>
                <nav>
                    {NAVIGATION.map(([path, icon, title]) => (
                        <NavLink
                            key={path}
                            to={path}
                            end={path === '/'}
                            className={({ isActive }) => (isActive ? layout.activeNav : '')}
                        >
                            <span aria-hidden>{icon}</span>
                            {title}
                        </NavLink>
                    ))}
                </nav>
                <div className={layout.sidebarFoot}>
                    <b>审查 · 决策 · 交付</b>
                    <p>
                        事实随仓库保存
                        <br />
                        执行由节点完成
                    </p>
                </div>
            </aside>
            <div className={layout.main}>
                <header className={layout.topbar}>
                    <span className={layout.crumb}>
                        工作空间{' '}
                        <span>
                            /{' '}
                            {NAVIGATION.find(([path]) => path === location.pathname)?.[2] ??
                                '项目详情'}
                        </span>
                    </span>
                    <div className={common.actions}>
                        <span className={layout.avatar}>{user.reviewIdentity.slice(0, 1)}</span>
                        <span>{user.reviewIdentity}</span>
                        {onLogout && (
                            <button
                                type="button"
                                className={common.textButton}
                                onClick={() =>
                                    void onLogout().catch((err) => setError(message(err)))
                                }
                            >
                                退出
                            </button>
                        )}
                    </div>
                </header>
                <main className={layout.body}>
                    <ErrorBox error={error} />
                    <WebErrorBoundary resetKey={currentRoute}>
                        <Routes>
                            <Route path="/" element={<Workbench />} />
                            <Route path="/projects" element={<Projects />} />
                            <Route path="/reports" element={<Reports />} />
                            <Route path="/queue" element={<Queue />} />
                            <Route path="/tasks" element={<Tasks />} />
                            <Route path="/nodes" element={<Nodes />} />
                            <Route
                                path="/projects/:projectId/candidates/*"
                                element={<CandidatePage />}
                            />
                            <Route path="/projects/:projectId" element={<ProjectPage />} />
                            <Route path="*" element={<Navigate to="/" replace />} />
                        </Routes>
                    </WebErrorBoundary>
                </main>
            </div>
        </div>
    );
}
