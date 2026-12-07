import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { canClearRecoveryResult } from '@dsh-review/protocol';
import {
    command,
    encodePathSegment,
    fetchTaskDebugLogs,
    request,
    type CommandRecord,
    type TaskDebugLogEntry,
    type TaskLogsResponse,
} from '../api.js';
import {
    Badge,
    Empty,
    ErrorBox,
    FailedGatesSummary,
    Heading,
    Panel,
    time,
    useProjects,
} from '../components/Common.js';
import { ApprovalStageBar, AuditStageBar } from '../components/SharedControls.js';
import s from '../styles/Common.module.css';

export function Tasks() {
    const location = useLocation();
    const client = useQueryClient();
    const projects = useProjects();
    const params = new URLSearchParams(location.search);
    const projectId = params.get('projectId') ?? '';
    const linkedId = params.get('commandId') ?? '';
    const [selectedId, setSelectedId] = useState('');
    const [confirmStopped, setConfirmStopped] = useState(false);
    const [discardUnpublishedAudit, setDiscardUnpublishedAudit] = useState(false);

    useEffect(() => {
        if (linkedId) setSelectedId('');
    }, [linkedId]);

    const tasks = useQuery({
        queryKey: ['tasks', projectId],
        queryFn: ({ signal }) =>
            request<{ tasks: CommandRecord[] }>(
                `/tasks${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
                'GET',
                undefined,
                signal,
            ),
        refetchInterval: 2000,
    });
    const targetId = selectedId || linkedId;
    const fromList = tasks.data?.tasks.find((task) => task.commandId === targetId);
    const linkedTask = useQuery({
        queryKey: ['tasks', 'command', targetId],
        queryFn: ({ signal }) =>
            request<{ command: CommandRecord }>(
                `/commands/${encodePathSegment(targetId)}`,
                'GET',
                undefined,
                signal,
            ),
        enabled: Boolean(targetId && !fromList && tasks.isSuccess),
        refetchInterval: 2000,
    });
    const selected = targetId ? (fromList ?? linkedTask.data?.command) : tasks.data?.tasks[0];
    const selectedCommandId = selected?.commandId ?? '';

    // 按绝对偏移增量拉取日志；切换任务或收到 logResetRequired 时全量替换本地缓冲，并用 AbortController 取消离场请求。
    const [logLines, setLogLines] = useState<string[]>([]);
    const [logError, setLogError] = useState<unknown>(null);
    const logOffsetRef = useRef<number | null>(null);
    const logCommandRef = useRef<string>('');

    // 两级阅读：默认仅显示中央关键信息；仅当用户显式切换至调试视图时，才按需向在线节点回源拉取 Debug 日志。
    const [logView, setLogView] = useState<'info' | 'debug'>('info');
    const [debugOnly, setDebugOnly] = useState(false);
    const [debugEntries, setDebugEntries] = useState<TaskDebugLogEntry[]>([]);
    const [debugAvailable, setDebugAvailable] = useState(true);
    const [debugHasMore, setDebugHasMore] = useState(false);
    const [debugTotalLines, setDebugTotalLines] = useState(0);
    const [debugNotice, setDebugNotice] = useState('');
    const [debugLoading, setDebugLoading] = useState(false);
    const [debugError, setDebugError] = useState<unknown>(null);
    const debugOffsetRef = useRef<number | null>(null);
    const debugRefreshRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        logCommandRef.current = selectedCommandId;
        logOffsetRef.current = null;
        debugOffsetRef.current = null;
        setLogLines([]);
        setLogError(null);
        setLogView('info');
        setDebugOnly(false);
        setDebugEntries([]);
        setDebugAvailable(true);
        setDebugHasMore(false);
        setDebugTotalLines(0);
        setDebugNotice('');
        setDebugLoading(false);
        setDebugError(null);
        setConfirmStopped(false);
        setDiscardUnpublishedAudit(false);
    }, [selectedCommandId]);

    const selectedState = selected?.state ?? '';
    useEffect(() => {
        if (!selectedCommandId) return;
        let active = true;
        let inFlight = false;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const poll = async () => {
            if (inFlight) return;
            inFlight = true;
            try {
                const since = logOffsetRef.current;
                const query = since === null ? '' : `?since=${String(since)}`;
                const data = await request<TaskLogsResponse>(
                    `/tasks/${encodePathSegment(selectedCommandId)}/logs${query}`,
                    'GET',
                    undefined,
                    controller?.signal,
                );
                if (!active || logCommandRef.current !== selectedCommandId) return;
                if (since === null || data.logResetRequired) {
                    setLogLines(data.log.slice(-4000));
                } else if (data.log.length > 0) {
                    setLogLines((prev) => {
                        const merged = [...prev, ...data.log];
                        return merged.length > 4000 ? merged.slice(-4000) : merged;
                    });
                }
                logOffsetRef.current = data.logOffset;
                setLogError(null);
            } catch (err) {
                if (
                    active &&
                    logCommandRef.current === selectedCommandId &&
                    !(err instanceof DOMException && err.name === 'AbortError')
                ) {
                    setLogError(err);
                }
            } finally {
                inFlight = false;
            }
        };
        void poll();
        if (selectedState === 'completed') {
            return () => {
                active = false;
                controller?.abort();
            };
        }
        const timer = setInterval(() => {
            void poll();
        }, 2000);
        return () => {
            active = false;
            clearInterval(timer);
            controller?.abort();
        };
    }, [selectedCommandId, selectedState]);

    useEffect(() => {
        if (!selectedCommandId || logView !== 'debug') return;
        let active = true;
        let inFlight = false;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const pollDebug = async () => {
            if (inFlight) return;
            inFlight = true;
            setDebugLoading(true);
            try {
                const since = debugOffsetRef.current;
                const data = await fetchTaskDebugLogs(selectedCommandId, since, controller?.signal);
                if (!active || logCommandRef.current !== selectedCommandId) return;
                setDebugAvailable(data.available);
                setDebugHasMore(Boolean(data.hasMore));
                setDebugTotalLines(data.totalLogLines);
                setDebugNotice(data.message ?? '');
                const incoming: TaskDebugLogEntry[] =
                    data.entries ??
                    data.log.map((line) => ({
                        at: '',
                        level: 'debug' as const,
                        line,
                    }));
                if (since === null || data.logResetRequired) {
                    setDebugEntries(incoming.slice(-8000));
                } else if (incoming.length > 0) {
                    setDebugEntries((prev) => {
                        const merged = [...prev, ...incoming];
                        return merged.length > 8000 ? merged.slice(-8000) : merged;
                    });
                }
                debugOffsetRef.current = data.logOffset;
                setDebugError(null);
            } catch (err) {
                if (
                    active &&
                    logCommandRef.current === selectedCommandId &&
                    !(err instanceof DOMException && err.name === 'AbortError')
                ) {
                    setDebugError(err);
                }
            } finally {
                if (active) setDebugLoading(false);
                inFlight = false;
            }
        };
        debugRefreshRef.current = () => {
            void pollDebug();
        };
        void pollDebug();
        if (selectedState === 'completed') {
            return () => {
                active = false;
                debugRefreshRef.current = null;
                controller?.abort();
            };
        }
        const timer = setInterval(() => {
            void pollDebug();
        }, 3000);
        return () => {
            active = false;
            debugRefreshRef.current = null;
            clearInterval(timer);
            controller?.abort();
        };
    }, [selectedCommandId, selectedState, logView]);

    const control = useMutation({
        mutationFn: (operation: string) => {
            if (!selected) throw new Error('未选择目标任务');
            return operation === 'recovery-clear'
                ? command(selected.projectId, 'recovery-clear', { confirmWorkspaceChecked: true })
                : request(
                      `/commands/${encodePathSegment(selected.commandId)}/${encodePathSegment(operation)}`,
                      'POST',
                      operation === 'recover'
                          ? {
                                confirmStopped,
                                ...(discardUnpublishedAudit
                                    ? { discardUnpublishedAudit: true }
                                    : {}),
                            }
                          : {},
                  );
        },
        onSuccess: () => {
            setConfirmStopped(false);
            setDiscardUnpublishedAudit(false);
            void client.invalidateQueries({ queryKey: ['tasks'] });
            void client.invalidateQueries({ queryKey: ['projects'] });
        },
    });

    const promptText = selected?.result?.outcome.manualPrompt ?? selected?.result?.outcome.prompt;
    const selectedLease = projects.data?.projects.find(
        (view) => view.project.projectId === selected?.projectId,
    )?.snapshot?.auditLease;
    const inAuditStage2 = Boolean(selectedLease?.phase && selectedLease.phase !== 'auditing');
    const showRecoveryClear =
        canClearRecoveryResult(selected?.result) ||
        (selected?.operation === 'audit' &&
            selected.result?.outcome.status === 'RECOVERY_REQUIRED');

    return (
        <>
            <Heading
                eyebrow="TASK HISTORY"
                title="任务记录"
                actions={
                    projectId ? (
                        <Link className={s.button} to="/tasks">
                            查看全部项目
                        </Link>
                    ) : null
                }
            >
                业务执行结果与远端交付状态分别记录。
            </Heading>
            <ErrorBox
                error={
                    tasks.error ??
                    linkedTask.error ??
                    logError ??
                    (logView === 'debug' ? debugError : null) ??
                    control.error
                }
            />
            <div className={s.taskColumns}>
                <Panel title="指令记录">
                    <div className={s.stack}>
                        {tasks.data?.tasks.map((task) => (
                            <button
                                type="button"
                                className={`${s.reportRow} ${selected?.commandId === task.commandId ? s.selected : ''}`}
                                key={task.commandId}
                                onClick={() => {
                                    setSelectedId(task.commandId);
                                    setConfirmStopped(false);
                                    setDiscardUnpublishedAudit(false);
                                }}
                            >
                                <span>
                                    <b>{task.operation}</b>
                                    {task.scheduledAudit && ' · 定时触发'}
                                    <small>
                                        {task.actor.reviewIdentity} · {time(task.createdAt)}
                                    </small>
                                    <small>{task.projectId.slice(0, 12)}</small>
                                </span>
                                <Badge value={task.state} />
                            </button>
                        ))}
                        {tasks.data?.tasks.length === 0 && <Empty>还没有任务记录。</Empty>}
                    </div>
                </Panel>
                <Panel
                    title={
                        selected
                            ? `${selected.operation} · ${selected.commandId.slice(0, 8)}`
                            : '执行详情'
                    }
                >
                    {selected ? (
                        <div className={s.form}>
                            <div className={s.actions}>
                                <Badge value={selected.state} />
                                {selected.result && (
                                    <>
                                        <Badge value={selected.result.outcome.status} />
                                        <Badge value={selected.result.delivery.state} delivery />
                                    </>
                                )}
                            </div>
                            {selected.operation === 'audit' ? (
                                <AuditStageBar stage={selected.stage} stages={selected.stages} />
                            ) : (
                                <ApprovalStageBar stage={selected.stage} stages={selected.stages} />
                            )}
                            {selected.scheduledAudit && (
                                <p>
                                    定时触发 · 计划开始 {time(selected.scheduledAudit.scheduledAt)}{' '}
                                    · 最晚受理 {time(selected.scheduledAudit.expiresAt)}
                                </p>
                            )}
                            <p>
                                {String(
                                    selected.result?.outcome.message ??
                                        selected.result?.outcome.detail ??
                                        '',
                                )}
                            </p>
                            <FailedGatesSummary outcome={selected.result?.outcome} />
                            {typeof selected.result?.outcome.sessionId === 'string' && (
                                <div className={s.mono}>
                                    DSH 审查会话 {selected.result.outcome.sessionId}
                                </div>
                            )}
                            {selected.result?.delivery.commitRevision && (
                                <div className={s.mono}>
                                    原提交 {selected.result.delivery.commitRevision}
                                </div>
                            )}
                            {selected.result?.delivery.reason && (
                                <p>{selected.result.delivery.reason}</p>
                            )}
                            {selected.state !== 'completed' &&
                                selected.state !== 'recovery_required' && (
                                    <button
                                        type="button"
                                        disabled={control.isPending || selected.cancelRequested}
                                        onClick={() => control.mutate('cancel')}
                                    >
                                        {selected.cancelRequested
                                            ? '已请求取消，等待节点回报'
                                            : '请求取消'}
                                    </button>
                                )}
                            {selected.state === 'recovery_required' && (
                                <div className={s.notice}>
                                    <strong>恢复入口（先勾选下方确认项以启用恢复按钮）</strong>
                                    <p>
                                        恢复会核验原执行与交付。会话停止后，外部工具仍可能留下改动。如果工具结果未知，请先核对工作副本、外部状态和工具备份，再请求核验。
                                    </p>
                                    <label className={s.check}>
                                        <input
                                            type="checkbox"
                                            checked={confirmStopped}
                                            onChange={(event) =>
                                                setConfirmStopped(event.target.checked)
                                            }
                                        />
                                        {typeof selected.result?.outcome.sessionId === 'string'
                                            ? '我已确认旧执行已停止，并核对过结果未知的外部操作'
                                            : '我已确认旧执行已停止'}
                                    </label>
                                    {selected.operation === 'audit' && !inAuditStage2 && (
                                        <label className={s.check}>
                                            <input
                                                type="checkbox"
                                                checked={discardUnpublishedAudit}
                                                onChange={(event) =>
                                                    setDiscardUnpublishedAudit(event.target.checked)
                                                }
                                            />
                                            同时放弃并清理本轮未交付的审查中间目录（仅限本轮
                                            .ai-review/audits 与 .ai-review/.tmp）
                                        </label>
                                    )}
                                    {selected.operation === 'audit' && inAuditStage2 && (
                                        <small>
                                            阶段一审查已提交并进入自动修复阶段，禁止清理审查目录；请先核验工作区并解除恢复阻塞，再到项目页执行「对账收口并释放租约」。
                                        </small>
                                    )}
                                    <div className={s.actions}>
                                        <button
                                            type="button"
                                            className={s.primary}
                                            disabled={!confirmStopped || control.isPending}
                                            onClick={() => control.mutate('recover')}
                                        >
                                            {typeof selected.result?.outcome.sessionId === 'string'
                                                ? '核验原审查会话与工作副本并恢复'
                                                : selected.operation === 'audit'
                                                  ? '核验审查工作副本并恢复'
                                                  : '核验并重试原提交交付'}
                                        </button>
                                        {showRecoveryClear && (
                                            <button
                                                type="button"
                                                disabled={!confirmStopped || control.isPending}
                                                onClick={() => control.mutate('recovery-clear')}
                                            >
                                                核验工作区并解除恢复阻塞
                                            </button>
                                        )}
                                    </div>
                                </div>
                            )}
                            <div className={s.logHeader}>
                                <h3>
                                    {logView === 'info'
                                        ? `关键进度日志（${logLines.length} 行）`
                                        : `调试日志 · 按需回源（${
                                              debugOnly
                                                  ? debugEntries.filter((e) => e.level === 'debug')
                                                        .length
                                                  : debugEntries.length
                                          } 行）`}
                                </h3>
                                <div className={s.actions}>
                                    <button
                                        type="button"
                                        className={logView === 'info' ? s.primary : undefined}
                                        onClick={() => setLogView('info')}
                                    >
                                        关键信息
                                    </button>
                                    <button
                                        type="button"
                                        className={logView === 'debug' ? s.primary : undefined}
                                        onClick={() => setLogView('debug')}
                                    >
                                        调试详情（Debug）
                                    </button>
                                </div>
                            </div>
                            {logView === 'info' ? (
                                <pre className={s.logs}>
                                    {logLines.join('\n') || '尚无关键进度日志'}
                                </pre>
                            ) : (
                                <div className={s.stack}>
                                    <div className={s.logToolbar}>
                                        <small>
                                            调试日志仅保存在执行节点本地，按需拉取（不常驻中央数据库）。
                                            {debugLoading ? ' 正在从节点拉取…' : ''}
                                        </small>
                                        <div className={s.actions}>
                                            <label className={s.check}>
                                                <input
                                                    type="checkbox"
                                                    checked={debugOnly}
                                                    onChange={(event) =>
                                                        setDebugOnly(event.target.checked)
                                                    }
                                                />
                                                仅看 Debug 行
                                            </label>
                                            {debugHasMore && (
                                                <button
                                                    type="button"
                                                    className={s.primary}
                                                    disabled={debugLoading}
                                                    onClick={() => debugRefreshRef.current?.()}
                                                >
                                                    继续加载（已载 {debugEntries.length} /{' '}
                                                    {debugTotalLines} 行）
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                disabled={debugLoading}
                                                onClick={() => debugRefreshRef.current?.()}
                                            >
                                                刷新
                                            </button>
                                        </div>
                                    </div>
                                    {!debugAvailable && debugNotice ? (
                                        <div className={s.notice}>{debugNotice}</div>
                                    ) : (
                                        <div
                                            className={s.logs}
                                            role="log"
                                            aria-label="任务调试日志"
                                        >
                                            {(() => {
                                                const visible = debugOnly
                                                    ? debugEntries.filter(
                                                          (entry) => entry.level === 'debug',
                                                      )
                                                    : debugEntries;
                                                if (visible.length === 0) {
                                                    return debugLoading
                                                        ? '正在向执行节点请求调试日志…'
                                                        : '尚无调试日志';
                                                }
                                                return visible.map((entry, idx) => {
                                                    const ts =
                                                        entry.at.length >= 19
                                                            ? entry.at.slice(11, 19)
                                                            : entry.at;
                                                    return (
                                                        <div
                                                            key={`${entry.at}-${String(idx)}`}
                                                            className={
                                                                entry.level === 'info'
                                                                    ? s.logLineInfo
                                                                    : s.logLineDebug
                                                            }
                                                        >
                                                            {ts ? `[${ts}] ` : ''}[
                                                            {entry.level.toUpperCase()}]{' '}
                                                            {entry.line}
                                                        </div>
                                                    );
                                                });
                                            })()}
                                        </div>
                                    )}
                                </div>
                            )}
                            {promptText ? (
                                <details>
                                    <summary>人工操作 / 修复提示词</summary>
                                    <pre className={s.logs}>{String(promptText)}</pre>
                                </details>
                            ) : null}
                            <details>
                                <summary>完整业务结果</summary>
                                <pre className={s.logs}>
                                    {JSON.stringify(selected.result?.outcome ?? {}, null, 2)}
                                </pre>
                            </details>
                        </div>
                    ) : (
                        <Empty>选择一条任务查看执行结果与日志。</Empty>
                    )}
                </Panel>
            </div>
        </>
    );
}
