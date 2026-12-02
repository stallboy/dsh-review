/**
 * `@dsh-review/protocol` 根入口：定义中央服务（`apps/server`）、中央工作台（`apps/web`）
 * 与插件节点（`packages/dsh-plugin`）之间的通信协议类型与运行时校验函数。
 *
 * 协议分层速览：
 * - 注册与绑定：`WorkspaceRegistration`、`NodeRegistration`、`NodeRecord`、`ProjectRecord`
 * - 写指令信封：`ManagedCommand`、`CommandGuard`、`CommandRecord`、`ManagedResult`、`NodeEvent`
 * - 读快照与回源查询：`ProjectSnapshot`、`AuditSummary`、`AuditLeaseSummary`、`ManagedQuery`、`ManagedQueryResult`
 * - 定时审查计划：`AuditRecurrence`、`AuditPlanSettings`、`ScheduledAudit`
 */

export * from './review.js';
export * from './diff.js';
export * from './filter.js';
export * from './ui-logic.js';
export * from './primitives.js';
export * from './managed-result.js';
import {
    entityId,
    nonNegativeInteger,
    positiveInteger,
    ProtocolError,
    record,
    textValue,
    type JsonRecord,
} from './primitives.js';
import {
    REVIEW_STATUSES,
    type ApprovalStage,
    type ApprovalStageEntry,
    type CandidateSummary,
    type IssueFindingView,
} from './review.js';

/** 节点与中央服务协商的协议主版本号；两端不一致时中央将节点标记为不兼容（`compatible: false`）。 */
export const PROTOCOL_VERSION = 1;
/** 定时审查指令允许等待执行的最大时间窗口（30 分钟），供中央排程与协议校验共用。 */
export const SCHEDULED_AUDIT_WAIT_MS = 30 * 60_000;
/** 定时审查自动触发时写入 `ManagedCommand.actor` 的固定系统操作者标识。 */
export const SCHEDULED_AUDIT_ACTOR = 'system-scheduled-audit';

/**
 * 中央统一下发给插件节点的全部写指令类型枚举（`POST /api/v1/projects/:projectId/commands`）。
 * 用途：同时驱动运行时白名单校验与编译期 `Operation` 联合类型，确保校验与类型单一来源。
 */
export const OPERATIONS = [
    'comments',
    'comments-batch',
    'comment-status',
    'takeover',
    'resume',
    'approve',
    'ai-fix',
    'rebase',
    'finding-decision',
    'reviewers-init',
    'audit',
    'audit-finalize',
    'audit-release',
    'candidate-finalize',
    'audit-self-test',
    'recovery-clear',
    'sync',
] as const;

/** 中央写指令操作名联合类型；由 `apps/server` 校验入队，由 `dsh-plugin/managed` 分发执行。 */
export type Operation = (typeof OPERATIONS)[number];

/**
 * 中央向在线节点发起按需回源只读查询的类型枚举（`/node-api/v1` 回源查询）。
 * 当快照摘要不足以展示完整详情（如单条 candidate 全文、patch 原文或跨版本 diff）时触发。
 */
export const QUERY_KINDS = [
    'candidate',
    'diff',
    'patch',
    'audit',
    'reviewers',
    'findings',
] as const;
/** 按需回源查询种类联合类型；用于 `ManagedQuery.kind` 与中央查询参数白名单过滤。 */
export type QueryKind = (typeof QUERY_KINDS)[number];

/**
 * 发起写指令的操作者身份。
 * - 生产端：中央服务根据当前登录会话或定时审查系统身份填充
 * - 消费端：插件节点执行写操作时用于 owner 鉴权与提交留痕
 */
export interface Actor {
    userId: string;
    /** 写入 `.ai-review/`（如 `owner`、评论作者、审批人）的规范化评审身份。 */
    reviewIdentity: string;
}

/**
 * 定时审查计划的重复周期规则（每日 / 每周指定星期 / 固定天数间隔）。
 * 用于中央定时审查配置表单（`apps/web`）与排程器（`apps/server`）。
 */
export type AuditRecurrence =
    | { kind: 'daily' }
    | { kind: 'weekly'; weekdays: number[] }
    | { kind: 'interval'; days: number; startDate: string };

/**
 * 项目定时审查计划的可编辑配置，用于 `/api/v1/projects/:projectId/audit-plans` 请求体与响应体。
 */
export interface AuditPlanSettings {
    name: string;
    enabled: boolean;
    /** 本地计划触发时刻（`HH:mm`）。 */
    startTime: string;
    /** IANA 时区名（如 `Asia/Shanghai`）。 */
    timeZone: string;
    recurrence: AuditRecurrence;
    /** 透传给该轮定时审查的补充说明或范围备注。 */
    note: string;
}

/**
 * 定时审查指令的时间窗口元数据，仅在 `operation === 'audit'` 且由排程器触发时附带。
 * 节点在超过 `expiresAt` 后不得再启动该过期定时审查。
 */
export interface ScheduledAudit {
    scheduledAt: string;
    /** 必须严格等于 `scheduledAt + SCHEDULED_AUDIT_WAIT_MS`。 */
    expiresAt: string;
}

/**
 * 问题记录写操作的乐观锁三元组（对应 `SPEC.md` 并发与锁契约）。
 * - 生产端：中央 Web 提交评论、接管、处置、批准、修订等写指令时由前端从当前详情带入
 * - 消费端：插件 Host 执行写入前核对当前已提交 `review.md` 的修订号、负责人与更新时间，防止覆盖并发修改
 */
export interface CommandGuard {
    expectedRevision: number;
    expectedOwner: string;
    expectedUpdatedAt: string;
}

/**
 * 中央下发给插件节点的标准写指令信封。
 * - 生产端：中央服务（`apps/server` 受理 Web 写请求或定时排程后构造）
 * - 消费端：插件托管节点（`dsh-plugin/managed` 轮询拉取、校验代次后交给 `host` 执行）
 */
export interface ManagedCommand {
    commandId: string;
    /** 请求幂等哈希，用于中央对同一意图的重复提交去重。 */
    requestHash: string;
    projectId: string;
    nodeId: string;
    /** 项目与工作区绑定的代次号；重新绑定后递增，用于拦截旧绑定期间的滞留指令。 */
    bindingGeneration: number;
    /** 项目配置版本号；用于检测节点本地配置是否落后于中央记录。 */
    projectConfigRevision: number;
    actor: Actor;
    operation: Operation;
    /** 各 `operation` 对应的业务参数载荷（具体结构由对应写处理逻辑校验）。 */
    payload: JsonRecord;
    /** 对单条问题记录的写操作（如 `approve`、`comments`、`finding-decision`）必须携带的乐观锁。 */
    guard?: CommandGuard;
    /** 仅定时审查派发的 `audit` 指令携带。 */
    scheduledAudit?: ScheduledAudit;
    createdAt: string;
}

/**
 * 中央向节点发起的按需回源只读查询请求（`/node-api/v1`）。
 * - 生产端：中央服务（响应 Web 读取候选详情、补丁内容、差异等未命中缓存的请求）
 * - 消费端：插件托管节点（校验 `vcsSnapshot` 一致后读取对应只读视图返回）
 */
export interface ManagedQuery {
    queryId: string;
    projectId: string;
    bindingGeneration: number;
    /** 期望命中的仓库快照指纹；若节点基线已前进则返回 `snapshot_moved` 避免脏读。 */
    vcsSnapshot: string;
    kind: QueryKind;
    /** 已经中央按 `QueryKind` 白名单过滤后的查询参数。 */
    params: JsonRecord;
}

/**
 * 插件节点对 `ManagedQuery` 的回源查询响应，由中央服务缓存并透传给 Web 工作台。
 */
export interface ManagedQueryResult {
    queryId: string;
    vcsSnapshot: string;
    /** `ready` 表示成功返回；`snapshot_moved` 表示节点快照已漂移需刷新重试；`error` 表示读取失败。 */
    status: 'ready' | 'snapshot_moved' | 'error';
    data?: unknown;
    error?: string;
}

/**
 * 单个本地仓库工作区的注册声明，内嵌在 `NodeRegistration.workspaces` 中。
 * - 生产端：插件节点启动与心跳时上报当前可接入的 Git/SVN 工作副本能力
 * - 消费端：中央服务落盘并在 Web「节点 / 项目接入」页展示
 */
export interface WorkspaceRegistration {
    workspaceId: string;
    label: string;
    vcsType: 'git' | 'svn';
    /** 工作区在插件侧登记的目标路径或仓库标识。 */
    target: string;
    /** 节点执行配置的 SHA-256 摘要，用于中央感知配置变化。 */
    executionConfigHash?: string;
    /** 节点是否支持审查自检能力。 */
    auditSelfTest?: boolean;
    /** 节点是否支持定时审查派发。 */
    supportsScheduledAudit?: boolean;
    /** 节点是否支持接收定时审查计划备注（`AuditPlanSettings.note`）。 */
    scheduledAuditNotes?: boolean;
    /** 节点探测到的可用分阶段审查外部执行器列表（如 `codex`、`claude`）。 */
    stageExecutors?: string[];
}

/**
 * 插件节点向中央注册/上报握手载荷（`POST /node-api/v1/register`）。
 * 由 `validateRegistration` 在中央入口处校验。
 */
export interface NodeRegistration {
    protocolVersion: number;
    /** 插件节点实例唯一 ID，用于区分同一注册节点的不同进程实例。 */
    instanceId: string;
    pluginVersion: string;
    dshVersion: string;
    platform: string;
    workspaces: WorkspaceRegistration[];
}

/**
 * 中央服务持久化并暴露给 Web「节点管理」页（`/api/v1/nodes`）的节点完整记录。
 * 在 `NodeRegistration` 基础上补充中央分配的节点 ID、在线状态与协议兼容性判断。
 */
export interface NodeRecord extends NodeRegistration {
    nodeId: string;
    name: string;
    enabled: boolean;
    lastSeenAt: string | null;
    online: boolean;
    /** 是否满足中央 `PROTOCOL_VERSION` 兼容要求。 */
    compatible: boolean;
}

/**
 * 中央服务管理的“项目 ↔ 节点工作区”绑定记录。
 * 用于中央数据库持久层、Web 项目列表/详情页（`/api/v1/projects`）以及插件本地项目接入面板。
 */
export interface ProjectRecord {
    projectId: string;
    name: string;
    nodeId: string;
    workspaceId: string;
    /** 绑定代次号；解绑/重绑时递增，防止旧连接上的快照或指令串台。 */
    bindingGeneration: number;
    projectConfigRevision: number;
    vcsType: 'git' | 'svn';
    target: string;
    executionConfigHash?: string;
    enabled: boolean;
}

/**
 * 单轮审查（`.ai-review/audits/<auditId>/audit.md`）的索引摘要，随 `ProjectSnapshot.audits` 上报。
 * 供中央 Web 审查报告页（`Reports`）展示历史审查覆盖与关联问题数。
 */
export interface AuditSummary {
    auditId: string;
    createdAt: string;
    baseRevision: string;
    scope: string;
    trigger: 'manual' | 'scheduled';
    issueCount: number;
    /** 本轮审查新建或更新的问题 ID 列表（`YYYY-MM/<slug>`）。 */
    issues: string[];
}

/**
 * 进行中或待收尾审查的租约摘要，随 `ProjectSnapshot.auditLease` 上报。
 * - 生产端：插件 Host 的审查租约状态
 * - 消费端：中央服务与 Web 报告/任务页，用于展示“审查进行中”或“待释放/恢复”横幅
 */
export interface AuditLeaseSummary {
    auditId: string;
    /** `active` 表示审查会话正在运行；`releasable` 表示会话已停机但租约尚未发布或释放。 */
    state: 'active' | 'releasable';
    trigger: 'manual' | 'scheduled';
    createdAt: string;
    owner: string;
    baseRevision: string;
    /** 审查目标子路径；全仓审查允许为空字符串 `""`（AC-RECOVERY-01）。 */
    targetPath: string;
    sessionId?: string;
    /** 若收尾提交结果不明（如进程中断），为 `true`，提示进入恢复核验闭环。 */
    commitOutcomeUnknown?: true;
}

/**
 * 插件节点定期或在状态变更后上报给中央的项目全量只读投影快照（`/node-api/v1/snapshots`）。
 * - 生产端：`dsh-plugin/managed` 从已提交的 `.ai-review/` 快照构造
 * - 消费端：`apps/server` 校验后写入 SQLite 投影缓存，供 `apps/web` 工作台、队列、发现与报告页展示
 */
export interface ProjectSnapshot {
    projectId: string;
    bindingGeneration: number;
    projectConfigRevision: number;
    /** 节点当前仓库已提交基线与 `.ai-review/` 状态的指纹，用于判定回源查询是否失效。 */
    vcsSnapshot: string;
    /** 节点单调递增的快照序号，防止乱序到达的旧快照覆盖新快照。 */
    snapshotSequence: number;
    collectedAt: string;
    currentBase: string | null;
    /** 各规范状态的共享候选项数量汇总。 */
    counts: Record<string, number>;
    /** 队列列表视图摘要（不含完整正文，点开详情时再按需回源查询）。 */
    queue: CandidateSummary[];
    audits: AuditSummary[];
    /** 问题发现视图投影，供跨项目工作台与发现面板筛选处置。 */
    findings: IssueFindingView[];
    /** 节点采集快照期间发现的数据解析错误或告警。 */
    errors: string[];
    /** 当前存在未结束的审查租约时附带。 */
    auditLease?: AuditLeaseSummary;
    /** 随快照同步的内容寻址附件清单（SHA-256 + 字节大小）。 */
    artifacts?: { hash: string; size: number }[];
}

/**
 * 尚未进入终态的托管指令轻量摘要，供插件连接管理与所有权检查（`connection/ownership`）判断是否仍存在阻塞任务。
 */
export interface PendingCommandSummary {
    commandId: string;
    projectId: string;
    operation: string;
    state: 'queued' | 'dispatched' | 'accepted' | 'executing' | 'recovery_required';
    detail?: string;
}

/**
 * 中央服务持久化并暴露给 Web 任务页（`/api/v1/commands`）的完整指令生命周期记录。
 * 在 `ManagedCommand` 基础上增加执行状态机、取消标记、审批阶段进度与最终回报结果。
 */
export interface CommandRecord extends ManagedCommand {
    /**
     * 指令状态机：`queued`（已入队）→ `dispatched`（已下发）→ `accepted`（节点已接单）
     * → `executing`（执行中）→ `completed`（完成）或 `recovery_required`（需恢复核验）。
     */
    state: 'queued' | 'dispatched' | 'accepted' | 'executing' | 'completed' | 'recovery_required';
    cancelRequested: boolean;
    updatedAt: string;
    /** 仅 `approve` 等多阶段指令在执行期间上报当前所在阶段。 */
    stage?: ApprovalStage;
    /** 各审批阶段的起止时间与结果明细，供 Web 审批进度条渲染。 */
    stages?: ApprovalStageEntry[];
    /** 节点进入终态或 `recovery_required` 时上报的结构化结果。 */
    result?: ManagedResult;
}

/**
 * 插件节点执行完托管指令后回报给中央的统一结果载荷（AC-CENTRAL-08）。
 * 由 `validateManagedResult` 按 `operation` 强校验业务状态与远端交付义务的一致性。
 */
export interface ManagedResult {
    /** 业务执行结果；`status` 枚举按 `operation` 受限（如 `COMMITTED`、`REPAIR_FAILED`、`ABORTED` 等）。 */
    outcome: JsonRecord & { status: string };
    /** 原生 VCS 远端交付状态（Git 推送跟踪 / SVN 提交即交付），防“本地已提交但未推送”被误判完成。 */
    delivery: {
        state: 'not_required' | 'pending' | 'delivered' | 'conflict' | 'unknown';
        commitRevision?: string;
        reason?: string;
    };
}

/**
 * 插件节点向中央流式上报的指令执行事件（`/node-api/v1/events`）。
 * - 生产端：`dsh-plugin/managed` 在接单、阶段推进、日志产生、完成或异常时按序发送
 * - 消费端：`apps/server` 按 `sequence` 去重推进 `CommandRecord` 状态并供 Web 轮询展示实时进度
 */
export interface NodeEvent {
    commandId: string;
    /** 同一 `commandId` 下单调递增的事件序号，用于中央幂等去重与保序。 */
    sequence: number;
    type: 'accepted' | 'progress' | 'result' | 'recovery_required';
    at?: string;
    /** 增量执行日志行（含审批门禁输出与审查阶段关键进展）。 */
    logs?: string[];
    stage?: ApprovalStage;
    stages?: ApprovalStageEntry[];
    /** 当 `type` 为 `result` 或 `recovery_required` 时携带最终回报。 */
    result?: ManagedResult;
    /** 审查触发超时收缩停止信号时置为 `true`。 */
    auditTimeoutStopping?: true;
    /** 预留给特定操作附加的结构化进度事件。 */
    event?: JsonRecord;
}

export function validateRegistration(value: unknown): NodeRegistration {
    const input = record(value, 'registration');
    const protocolVersion = positiveInteger(input.protocolVersion, 'protocolVersion');
    const instanceId = entityId(input.instanceId, 'instanceId');
    const pluginVersion = textValue(input.pluginVersion, 'pluginVersion', 64);
    const dshVersion = textValue(input.dshVersion, 'dshVersion', 64);
    const platform = textValue(input.platform, 'platform', 64);
    if (!Array.isArray(input.workspaces))
        throw new ProtocolError('bad_request', '无效协议字段：workspaces');
    const seen = new Set<string>();
    const workspaces = input.workspaces.map((item, index) => {
        const entry = record(item, 'workspace');
        const workspaceId = entityId(entry.workspaceId, 'workspaceId');
        if (seen.has(workspaceId))
            throw new ProtocolError('bad_request', '无效协议字段：重复 workspaceId');
        seen.add(workspaceId);
        const rawVcsType = entry.vcsType;
        if (rawVcsType !== 'git' && rawVcsType !== 'svn')
            throw new ProtocolError('bad_request', '无效协议字段：workspace.vcsType');
        const vcsType: 'git' | 'svn' = rawVcsType;
        if (
            entry.executionConfigHash !== undefined &&
            (typeof entry.executionConfigHash !== 'string' ||
                !/^[a-f0-9]{64}$/.test(entry.executionConfigHash))
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.executionConfigHash');
        }
        if (entry.auditSelfTest !== undefined && typeof entry.auditSelfTest !== 'boolean') {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.auditSelfTest');
        }
        if (
            entry.supportsScheduledAudit !== undefined &&
            typeof entry.supportsScheduledAudit !== 'boolean'
        ) {
            throw new ProtocolError(
                'bad_request',
                '无效协议字段：workspace.supportsScheduledAudit',
            );
        }
        if (
            entry.scheduledAuditNotes !== undefined &&
            typeof entry.scheduledAuditNotes !== 'boolean'
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.scheduledAuditNotes');
        }
        if (
            entry.stageExecutors !== undefined &&
            (!Array.isArray(entry.stageExecutors) ||
                entry.stageExecutors.some((e) => typeof e !== 'string'))
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：workspace.stageExecutors');
        }
        return {
            workspaceId,
            label: textValue(entry.label, 'workspace.label', 160),
            vcsType,
            target: textValue(entry.target, 'workspace.target', 200),
            ...(entry.executionConfigHash
                ? { executionConfigHash: entry.executionConfigHash }
                : {}),
            ...(entry.auditSelfTest ? { auditSelfTest: true } : {}),
            ...(entry.supportsScheduledAudit ? { supportsScheduledAudit: true } : {}),
            ...(entry.scheduledAuditNotes ? { scheduledAuditNotes: true } : {}),
            ...(Array.isArray(entry.stageExecutors)
                ? { stageExecutors: entry.stageExecutors as string[] }
                : {}),
        };
    });
    return { protocolVersion, instanceId, pluginVersion, dshVersion, platform, workspaces };
}

export function validateSnapshot(value: unknown): ProjectSnapshot {
    const input = record(value, 'snapshot');
    const collectedAt = textValue(input.collectedAt, 'collectedAt', 64);
    if (Number.isNaN(Date.parse(collectedAt)))
        throw new ProtocolError('bad_request', 'collectedAt 格式无效');
    if (!Array.isArray(input.queue))
        throw new ProtocolError('bad_request', 'snapshot.queue 必须是数组');
    if (!Array.isArray(input.audits))
        throw new ProtocolError('bad_request', 'snapshot.audits 必须是数组');
    if (!Array.isArray(input.errors))
        throw new ProtocolError('bad_request', 'snapshot.errors 必须是数组');
    const findings = Array.isArray(input.findings) ? input.findings : [];
    const counts = input.counts === undefined ? {} : record(input.counts, 'counts');
    const normalizedCounts: Record<string, number> = {};
    for (const [key, count] of Object.entries(counts)) {
        normalizedCounts[key] = nonNegativeInteger(count, `counts.${key}`);
    }
    const artifacts =
        input.artifacts === undefined
            ? undefined
            : !Array.isArray(input.artifacts)
              ? (() => {
                    throw new ProtocolError('bad_request', 'artifacts 必须是数组');
                })()
              : input.artifacts.map((item, index) => {
                    const entry = record(item, `artifacts[${index}]`);
                    const hash = textValue(entry.hash, 'artifact.hash', 64);
                    if (!/^[a-f0-9]{64}$/.test(hash))
                        throw new ProtocolError('bad_request', 'artifact.hash 必须是 SHA-256 摘要');
                    return { hash, size: nonNegativeInteger(entry.size, 'artifact.size') };
                });
    const auditLeaseInput =
        input.auditLease === undefined || input.auditLease === null
            ? undefined
            : record(input.auditLease, 'auditLease');
    let auditLease: AuditLeaseSummary | undefined;
    if (auditLeaseInput) {
        const leaseState = auditLeaseInput.state;
        if (leaseState !== 'active' && leaseState !== 'releasable') {
            throw new ProtocolError('bad_request', 'auditLease.state 必须是 active 或 releasable');
        }
        const leaseTrigger = auditLeaseInput.trigger;
        if (leaseTrigger !== 'manual' && leaseTrigger !== 'scheduled') {
            throw new ProtocolError('bad_request', 'auditLease.trigger 必须是 manual 或 scheduled');
        }
        const leaseCreatedAt = textValue(auditLeaseInput.createdAt, 'auditLease.createdAt', 64);
        if (Number.isNaN(Date.parse(leaseCreatedAt))) {
            throw new ProtocolError('bad_request', 'auditLease.createdAt 格式无效');
        }
        const rawTargetPath = auditLeaseInput.targetPath;
        if (
            typeof rawTargetPath !== 'string' ||
            rawTargetPath.length > 200 ||
            /[\r\n\0]/.test(rawTargetPath)
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：auditLease.targetPath');
        }
        const normalizedLeaseTarget = rawTargetPath.trim().replaceAll('\\', '/');
        if (
            normalizedLeaseTarget &&
            (normalizedLeaseTarget.startsWith('/') ||
                /^[A-Za-z]:/.test(normalizedLeaseTarget) ||
                normalizedLeaseTarget.split('/').includes('..'))
        ) {
            throw new ProtocolError('bad_request', '无效协议字段：auditLease.targetPath');
        }
        auditLease = {
            auditId: textValue(auditLeaseInput.auditId, 'auditLease.auditId', 120),
            state: leaseState,
            trigger: leaseTrigger,
            createdAt: leaseCreatedAt,
            owner: textValue(auditLeaseInput.owner, 'auditLease.owner', 160),
            baseRevision: textValue(auditLeaseInput.baseRevision, 'auditLease.baseRevision', 200),
            targetPath: rawTargetPath.trim(),
            ...(auditLeaseInput.sessionId !== undefined
                ? { sessionId: textValue(auditLeaseInput.sessionId, 'auditLease.sessionId', 160) }
                : {}),
            ...(auditLeaseInput.commitOutcomeUnknown === true
                ? { commitOutcomeUnknown: true }
                : {}),
        };
    }
    const validQueueStatuses = new Set<string>([...REVIEW_STATUSES, 'broken']);
    return {
        projectId: entityId(input.projectId, 'projectId'),
        bindingGeneration: positiveInteger(input.bindingGeneration, 'bindingGeneration'),
        projectConfigRevision: positiveInteger(
            input.projectConfigRevision,
            'projectConfigRevision',
        ),
        vcsSnapshot: textValue(input.vcsSnapshot, 'vcsSnapshot', 512),
        snapshotSequence: positiveInteger(input.snapshotSequence, 'snapshotSequence'),
        collectedAt,
        currentBase:
            input.currentBase === undefined || input.currentBase === null
                ? null
                : textValue(input.currentBase, 'currentBase', 200),
        counts: normalizedCounts,
        queue: input.queue.map((item, index) => {
            const entry = record(item, `queue[${index}]`);
            textValue(entry.id, `queue[${index}].id`, 200);
            if (typeof entry.title !== 'string')
                throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].title`);
            if (typeof entry.owner !== 'string')
                throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].owner`);
            if (typeof entry.status !== 'string' || !validQueueStatuses.has(entry.status)) {
                throw new ProtocolError('bad_request', `无效协议字段：queue[${index}].status`);
            }
            return entry as unknown as CandidateSummary;
        }),
        audits: input.audits.map((item, index) => {
            const entry = record(item, `audits[${index}]`);
            const issues = Array.isArray(entry.issues)
                ? entry.issues.map((v, i) => textValue(v, `audits[${index}].issues[${i}]`, 200))
                : [];
            const auditCreatedAt = textValue(entry.createdAt, `audits[${index}].createdAt`, 64);
            if (Number.isNaN(Date.parse(auditCreatedAt))) {
                throw new ProtocolError('bad_request', `audits[${index}].createdAt 格式无效`);
            }
            if (entry.trigger !== 'manual' && entry.trigger !== 'scheduled') {
                throw new ProtocolError(
                    'bad_request',
                    `audits[${index}].trigger 必须是 manual 或 scheduled`,
                );
            }
            return {
                auditId: textValue(entry.auditId, 'auditId', 120),
                createdAt: auditCreatedAt,
                baseRevision: textValue(entry.baseRevision, 'baseRevision', 200),
                scope: textValue(entry.scope, 'scope', 200),
                trigger: entry.trigger,
                issueCount:
                    entry.issueCount === undefined
                        ? issues.length
                        : nonNegativeInteger(entry.issueCount, 'issueCount'),
                issues,
            };
        }),
        findings: findings.map(
            (item, index) => record(item, `findings[${index}]`) as unknown as IssueFindingView,
        ),
        errors: input.errors.map((item, index) => textValue(item, `errors[${index}]`, 2000)),
        ...(auditLease ? { auditLease } : {}),
        ...(artifacts ? { artifacts } : {}),
    };
}

const GUARDED_OPERATIONS = new Set<Operation>([
    'comments',
    'comments-batch',
    'comment-status',
    'takeover',
    'resume',
    'approve',
    'ai-fix',
    'rebase',
    'finding-decision',
    'candidate-finalize',
]);

export function validateCommand(value: unknown): ManagedCommand {
    const input = record(value, 'command');
    const operation = input.operation as Operation;
    if (!OPERATIONS.includes(operation))
        throw new ProtocolError(
            'bad_request',
            `不支持的操作类型：operation=${String(input.operation)}`,
        );
    const actorInput = record(input.actor, 'actor');
    const guardInput = input.guard === undefined ? undefined : record(input.guard, 'guard');
    if (GUARDED_OPERATIONS.has(operation) && !guardInput) {
        throw new ProtocolError('bad_request', `${operation} 缺少必需的 guard`);
    }
    const guard = guardInput
        ? (() => {
              const expectedUpdatedAt = textValue(
                  guardInput.expectedUpdatedAt,
                  'guard.expectedUpdatedAt',
                  64,
              );
              if (Number.isNaN(Date.parse(expectedUpdatedAt))) {
                  throw new ProtocolError('bad_request', 'guard.expectedUpdatedAt 格式无效');
              }
              return {
                  expectedRevision: positiveInteger(
                      guardInput.expectedRevision,
                      'guard.expectedRevision',
                  ),
                  expectedOwner: textValue(guardInput.expectedOwner, 'guard.expectedOwner', 160),
                  expectedUpdatedAt,
              };
          })()
        : undefined;
    const payload = record(input.payload, 'payload');
    if ('owner' in payload && operation !== 'takeover') {
        throw new ProtocolError('bad_request', '禁止在 payload.owner 伪造负责人');
    }
    if ('patchText' in payload) {
        throw new ProtocolError('bad_request', '不支持 payload.patchText');
    }
    if (operation === 'comments') {
        const file = typeof payload.file === 'string' ? payload.file : '';
        if (payload.line !== undefined && typeof payload.line !== 'number') {
            throw new ProtocolError('bad_request', 'payload.line 必须是数字');
        }
        const line = payload.line === undefined ? 0 : payload.line;
        if (file !== '' && (!Number.isSafeInteger(line) || line <= 0)) {
            throw new ProtocolError('bad_request', '行内评论的 payload.line 必须是正整数');
        }
        if (file === '' && line !== 0) {
            throw new ProtocolError('bad_request', '总体评论的 payload.line 必须为 0');
        }
    }
    const scheduledInput =
        input.scheduledAudit === undefined
            ? undefined
            : record(input.scheduledAudit, 'scheduledAudit');
    const scheduledAudit = scheduledInput
        ? {
              scheduledAt: textValue(scheduledInput.scheduledAt, 'scheduledAudit.scheduledAt', 64),
              expiresAt: textValue(scheduledInput.expiresAt, 'scheduledAudit.expiresAt', 64),
          }
        : undefined;
    if (scheduledAudit) {
        if (operation !== 'audit')
            throw new ProtocolError('bad_request', '定时审查参数只适用于 audit 操作');
        const scheduled = Date.parse(scheduledAudit.scheduledAt);
        const expires = Date.parse(scheduledAudit.expiresAt);
        if (
            !Number.isFinite(scheduled) ||
            !Number.isFinite(expires) ||
            expires - scheduled !== SCHEDULED_AUDIT_WAIT_MS
        ) {
            throw new ProtocolError('bad_request', 'scheduledAudit 窗口无效');
        }
    }
    return {
        commandId: entityId(input.commandId, 'commandId'),
        requestHash: textValue(input.requestHash, 'requestHash', 128),
        projectId: entityId(input.projectId, 'projectId'),
        nodeId: entityId(input.nodeId, 'nodeId'),
        bindingGeneration: positiveInteger(input.bindingGeneration, 'bindingGeneration'),
        projectConfigRevision: positiveInteger(
            input.projectConfigRevision,
            'projectConfigRevision',
        ),
        actor: {
            userId: textValue(actorInput.userId, 'actor.userId', 128),
            reviewIdentity: textValue(actorInput.reviewIdentity, 'actor.reviewIdentity', 160),
        },
        operation,
        payload,
        ...(guard ? { guard } : {}),
        ...(scheduledAudit ? { scheduledAudit } : {}),
        createdAt: textValue(input.createdAt, 'createdAt', 64),
    };
}
