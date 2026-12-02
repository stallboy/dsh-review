/**
 * 代码评审核心领域模型（对应 `SPEC.md` 数据契约 `schema_version: 1`）。
 * 由插件 Host（`dsh-plugin/host`）读写 `.ai-review/`，并经中央快照与回源接口透传给中央服务与 Web 工作台。
 *
 * 易混淆的四个“问题视图”分工速览：
 * - `ReviewFrontmatter`：仓库 `.ai-review/YYYY-MM/<slug>/review.md` 顶部 YAML 的 camelCase 内存模型（唯一事实源）
 * - `ReviewCandidate`：插件 Host 解析出的单条问题完整对象（Frontmatter + Markdown 正文与 6 个章节）
 * - `CandidateSummary`：队列列表页用的轻量摘要（进入 `ProjectSnapshot.queue`）
 * - `IssueFindingView`：问题发现与处置面板用的扁平投影（进入 `ProjectSnapshot.findings`）
 */

/** 问题记录的 8 个规范生命周期状态（AC-STATE-01）。 */
export type ReviewStatus =
    | 'pending'
    | 'changes_requested'
    | 'approved'
    | 'rejected'
    | 'repair_failed'
    | 'human_takeover'
    | 'awaiting_verification'
    | 'resolved';

/** 规范状态运行时只读列表；用于快照校验、队列筛选统计与跨端遍历。 */
export const REVIEW_STATUSES: readonly ReviewStatus[] = [
    'pending',
    'changes_requested',
    'approved',
    'rejected',
    'repair_failed',
    'human_takeover',
    'awaiting_verification',
    'resolved',
] as const;

/** 问题交付分流类别：`repair`（含 1-2 个互斥完整补丁）、`confirm`（仅文字方案）、`deferred`（含前置依赖延期）。 */
export type IssueKind = 'repair' | 'confirm' | 'deferred';
/** 问题优先级（由高到低 `P0` → `P3`）。 */
export type ReviewPriority = 'P0' | 'P1' | 'P2' | 'P3';

/** 行内/总体评审评论的处理状态，供审阅与 Mode B 修订追踪。 */
export type CommentStatus = 'unresolved' | 'partial' | 'resolved';
/** 行内评论归属的差异侧：`LEFT`（旧代码/删除侧）或 `RIGHT`（新代码/新增侧）。 */
export type CommentSide = 'LEFT' | 'RIGHT';

/** 问题审查分类标签，用于审查统计与 `review.md` 的 `audit_type` 字段。 */
export type AuditType =
    | 'bugfix'
    | 'delete'
    | 'shrink'
    | 'reuse'
    | 'merge'
    | 'split'
    | 'stdlib'
    | 'native'
    | 'yagni';

/** 人类在问题发现/详情页可执行的人工处置动作，经 `finding-decision` 指令提交并写入 `decisions[]`。 */
export type IssueDecisionAction =
    | 'accept_as_is'
    | 'defer'
    | 'human_takeover'
    | 'add_repair_hint'
    | 'external_completed'
    | 'resume_review';

/** 面向「问题发现视图（`IssueFindingView`）」派生的处置态，用于跨项目工作台筛选与历史查询。 */
export type FindingDisposition =
    | 'undecided'
    | 'accept_as_is'
    | 'defer'
    | 'human_takeover'
    | 'awaiting_verification'
    | 'applied'
    | 'resolved';

/** 批准阶段补丁实际合入方式：严格应用、基于基准三方合并、或触发 Mode C 冲突解决。 */
export type RepairApplyMode = 'program_strict' | 'program_3way' | 'agent_assisted';
/** 单次批准修复尝试的终态结果：通过门禁并应用，或验证失败后还原。 */
export type RepairAttemptResult = 'applied' | 'verification_failed';

/** 批准流水线的 7 个有序阶段标识，供插件 Host 上报进度与 Web 审批面板分步展示。 */
export type ApprovalStage =
    | 'workspace_check'
    | 'sync'
    | 'apply'
    | 'agent_assist'
    | 'gate_checks'
    | 'commit'
    | 'deliver';

/** 单个审批阶段的实时执行状态。 */
export type ApprovalStageStatus = 'pending' | 'running' | 'completed' | 'skipped' | 'failed';

/**
 * 审批流水线单阶段进度条目，内嵌在 `NodeEvent.stages` 与 `CommandRecord.stages` 中。
 * - 生产端：插件 Host 审批事务引擎（`dsh-plugin/host`）
 * - 消费端：中央服务持久化并通过 Web 任务/详情页展示审批步骤进度
 */
export interface ApprovalStageEntry {
    stage: ApprovalStage;
    status: ApprovalStageStatus;
    startedAt?: string;
    finishedAt?: string;
    detail?: string;
}

/**
 * SVN 仓库补丁的来源仓库标识，写入 `PatchEntry.svnApprovalSource`。
 * 供 SVN 外部纯元数据影子 Git 合并器核对补丁与当前工作副本属于同一仓库及相对路径。
 */
export interface SvnApprovalSource {
    uuid: string;
    relativeUrl: string;
    /** 向前兼容保留的未知 YAML 扩展字段，序列化回 `review.md` 时原样透传。 */
    extra?: Record<string, unknown>;
}

/**
 * 不可变补丁账本条目（对应 `review.md` 的 `patches[]` 及同目录 `001.patch`、`002.patch`…）。
 * 补丁只增不删、永不覆盖，批准与合并严格锚定此处记录的 `baseRevision` 与 `sha256`。
 */
export interface PatchEntry {
    /** 递增补丁编号（对应文件名 `001.patch` 等）。 */
    id: number;
    /** 相对问题目录的补丁文件名。 */
    patch: string;
    /** 所属修复方案 ID（对应 `RepairOption.id`）。 */
    optionId: string;
    /** 生成该补丁时的仓库基准版本，批准时 Host 基于此基准执行三方合并。 */
    baseRevision: string;
    author: 'ai' | 'human';
    /** 补丁文件内容的 SHA-256 完整性摘要。 */
    sha256: string;
    /** 仅 SVN 仓库补丁携带，用于影子 Git 合并前的来源校验。 */
    svnApprovalSource?: SvnApprovalSource;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * A 类问题的候选修复方案（对应 `review.md` 的 `options[]`；每个问题最多 1-2 个互斥方案）。
 * 方案身份 `id` 跨修订稳定，每次 Mode B 修订仅推进 `currentPatch` 指向新追加的补丁编号。
 */
export interface RepairOption {
    id: string;
    title: string;
    tradeoff: string;
    /** AI 对该方案的置信度（0-1 或百分比语义，按 `SPEC.md` 约定用于排序推荐）。 */
    confidence: number;
    /** 该方案当前生效的补丁编号（指向 `PatchEntry.id`）。 */
    currentPatch: number;
    /** 批准合并后由 Host 逐条实际执行的明文门禁命令列表。 */
    gateChecks: string[];
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 指向业务基线源码的证据条目（区别于归档到 `evidence/` 目录的复现产物 `artifacts`）。
 * 写入 `IssueObservation.evidence`，用于支撑审查结论可追溯。
 */
export interface IssueEvidence {
    path: string;
    line: number;
    excerpt: string;
    reason: string;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 单轮审查对某问题的独立观察记录（对应 `review.md` 的 `observations[]`）。
 * 跨多轮审查只追加不覆盖，用于确认问题初现、持续存在或外部人工修复后已解决（`resolved`）。
 */
export interface IssueObservation {
    auditId: string;
    baseRevision: string;
    at: string;
    verdict: 'confirmed' | 'resolved' | 'unverified';
    reason: string;
    evidence: IssueEvidence[];
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 人类对问题做出的处置决策记录（对应 `review.md` 的 `decisions[]`）。
 * 保留完整的接受现状、延期、人工接手、补充修复线索与恢复审阅轨迹。
 */
export interface IssueDecision {
    action: IssueDecisionAction;
    actor: string;
    at: string;
    reason: string;
    /** 延期（`defer`）场景下约定的计划复查日期。 */
    reviewAfter?: string;
    /** 延期（`defer`）场景下约定的触发复查条件。 */
    reviewWhen?: string;
    /** 拒绝/接受现状时的原因分类，用于负向记忆检索。 */
    category?: string;
    /** 关联代码符号名，用于后续审查命中负向记忆与实质变化判断。 */
    relatedSymbols?: string[];
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 批准后 Host 执行合并与门禁的历史尝试记录（对应 `review.md` 的 `repair_attempts[]`）。
 * 任一 `(optionId, patchId)` 若记录了 `verification_failed`，该补丁即被永久封禁不可再次直接批准。
 */
export interface RepairAttempt {
    id: number;
    optionId: string;
    patchId: number;
    baseRevision: string;
    actor: string;
    at: string;
    applyMode: RepairApplyMode;
    result: RepairAttemptResult;
    /** 门禁失败时 Host 是否已完整中止合并并还原业务工作区。 */
    restored: boolean;
    /** 失败摘要、门禁输出或应用佐证信息。 */
    evidence: string;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 行内评论的原文内容锚点，用于跨补丁修订后在行号偏移时由 `relocateInlineComments` 重新定位。
 */
export interface CommentAnchor {
    /** 评论所在目标行的文本内容。 */
    snippet: string;
    /** 同侧（LEFT/RIGHT）紧邻前一行文本，用于消歧。 */
    before?: string;
    /** 同侧（LEFT/RIGHT）紧邻后一行文本，用于消歧。 */
    after?: string;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 审核员发表的总体评论（`file === '' && line === 0`）或差异行内评论（对应 `review.md` 的 `comments[]`）。
 * - 生产端：中央 Web 详情页/差异组件经 `comments` / `comments-batch` 指令提交
 * - 消费端：Host 落盘、Mode B 修订提示词读取、Web 差异视图定位展示
 */
export interface ReviewComment {
    id: string;
    /** 发表评论时的问题 `recordRevision`。 */
    revision: number;
    optionId?: string;
    patchId?: number;
    /** 相对仓库根目录的文件路径；空串表示总体评论。 */
    file: string;
    /** 目标行号；总体评论固定为 `0`，行内评论为正整数。 */
    line: number;
    /** 行内评论归属的差异侧；缺省时前端按 `RIGHT` 处理。 */
    side?: CommentSide;
    author: string;
    content: string;
    status: CommentStatus;
    createdAt?: string;
    anchor?: CommentAnchor;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * AI 无法自证、必须由人类在批准前显式确认或填理由放弃的业务/架构取舍项（`review.md` 的 `human_decisions[]`）。
 */
export interface HumanDecision {
    id: string;
    question: string;
    note?: string;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 人类在批准面板中填理由放弃的 `HumanDecision` 记录，写入 `ApprovalInfo.waivedDecisions`。
 */
export interface WaivedDecision {
    id: string;
    reason: string;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 单条门禁命令的实际执行结果，由插件 Host 在批准阶段采集并写入 `ApprovalInfo.gateResults`。
 */
export interface GateCheckResult {
    command: string;
    exitCode: number | null;
    durationMs: number;
    passed?: boolean;
    timedOut?: boolean;
    outputTail?: string;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 批准快照（对应 `review.md` 的 `approval` 与 `approval_history[]`）。
 * 完整冻结批准人、获批方案/补丁 SHA-256、门禁实测结果与人类决策覆盖情况，随原子提交一并入库。
 */
export interface ApprovalInfo {
    approvedBy: string;
    approvedAt: string;
    recordRevision: number;
    optionId: string;
    patchId: number;
    patchSha256: string;
    repairAttemptId: number;
    baseRevision: string;
    gateChecks: string[];
    gateResults: GateCheckResult[];
    confirmedDecisions: string[];
    waivedDecisions: WaivedDecision[];
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * 接受现状（`accept_as_is` → `rejected`）快照（对应 `review.md` 的 `rejection`）。
 * 同时作为后续审查的负向记忆来源（仅在独立复核成立后才允许查询比对）。
 */
export interface RejectionInfo {
    rejectedBy: string;
    rejectedAt: string;
    reason: string;
    category?: string;
    relatedSymbols?: string[];
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * `.ai-review/YYYY-MM/<slug>/review.md` 顶部 YAML Frontmatter 的 camelCase 内存表示。
 * 全系统唯一共享事实源的数据结构；插件 Host 读写校验、序列化及状态机流转均围绕此模型展开。
 */
export interface ReviewFrontmatter {
    schemaVersion: number;
    /** 跨轮稳定不变的问题唯一标识（与目录 `YYYY-MM/<slug>` 一一对应）。 */
    findingId: string;
    title: string;
    module: string;
    auditType: AuditType;
    issueKind: IssueKind;
    /** 仅 `issueKind === 'deferred'` 时填写前置依赖问题的稳定标识，否则为 `null`。 */
    dependsOn: string | null;
    priority: ReviewPriority;
    baseRevision: string;
    createdAt: string;
    updatedAt: string;
    /** 当前共享负责人；仅 `owner` 可执行写入，他人需先 `takeover`。 */
    owner: string;
    tags: string[];
    ticket: string | null;
    status: ReviewStatus;
    targetFiles: string[];
    /** 每次写入递增的记录版本号，与 `owner`、`updatedAt` 共同组成写接口乐观锁（`CommandGuard`）。 */
    recordRevision: number;
    patches: PatchEntry[];
    options: RepairOption[];
    observations: IssueObservation[];
    decisions: IssueDecision[];
    repairAttempts: RepairAttempt[];
    comments: ReviewComment[];
    humanDecisions: HumanDecision[];
    /** 最近一次生效的批准快照；未批准时为 `null`。 */
    approval: ApprovalInfo | null;
    /** 历史上所有批准快照（只增不删，供重新开启或回溯追溯）。 */
    approvalHistory: ApprovalInfo[];
    /** 最近一次拒绝/接受现状快照；未拒绝时为 `null`。 */
    rejection: RejectionInfo | null;
    commitMessage: string | null;
    /** 向前兼容保留的未知 YAML 扩展字段。 */
    extra?: Record<string, unknown>;
}

/**
 * `review.md` 正文按 6 个必填一级标题拆解出的结构化内容，供详情页分区渲染与校验器核查。
 */
export interface ReviewSections {
    problem: string;
    rootCause: string;
    solution: string;
    humanJudgment: string;
    evidence: string;
    history: string;
}

/**
 * 从 `review.md`「需要人工判断」正文章节解析出的展示条目，供详情页提示审阅要点。
 */
export interface HumanJudgmentItem {
    label: string;
    text: string;
}

/**
 * 插件 Host 从单个 `review.md` 解析出的完整问题对象（含元数据、原始正文与解析错误诊断）。
 * - 生产端：`dsh-plugin/host` 存储与只读模型加载器
 * - 消费端：Host 内部写事务、校验器，以及回源查询 `kind: 'candidate'` 返回给中央 Web 详情页
 */
export interface ReviewCandidate {
    /** 问题相对目录 ID（形如 `YYYY-MM/<slug>`）。 */
    id: string;
    month: string;
    slug: string;
    dirPath: string;
    reviewPath: string;
    meta: ReviewFrontmatter;
    body: string;
    sections: ReviewSections;
    humanJudgment: HumanJudgmentItem[];
    humanJudgmentDeclared: boolean;
    /** 当该 `review.md` 存在格式损坏时记录诊断原因，列表将标为 `broken`。 */
    parseError?: string;
}

/** 单个补丁内某一文件的增删行统计，内嵌在 `PatchStats.entries` 中。 */
export interface PatchFileStat {
    path: string;
    additions: number;
    deletions: number;
    binary: boolean;
}

/** 补丁整体变更规模统计，由 `parsePatchMetadata` 计算，供队列列表与方案卡片展示。 */
export interface PatchStats {
    files: number;
    additions: number;
    deletions: number;
    entries: PatchFileStat[];
}

/**
 * 节点针对某方案当前补丁在当前仓库基线上的只读可应用性预检结果（不修改工作区）。
 * 供中央 Web 提前标识补丁是 `clean`（可净应用）、`conflicted`（存在冲突）还是 `unknown`。
 */
export interface OptionPatchCheck {
    optionId: string;
    patchId: number;
    state: 'clean' | 'conflicted' | 'unknown';
    checkedBase: string;
    checkedAt: string;
}

/**
 * 候选方案在队列摘要中的轻量投影，内嵌在 `CandidateSummary.options` 中。
 */
export interface OptionSummary {
    id: string;
    title: string;
    tradeoff: string;
    confidence: number;
    currentPatch: number;
    /** 当前补丁是否因历史门禁失败（`verification_failed`）而被永久封禁。 */
    banned: boolean;
    patchStats: PatchStats;
    patchCheck?: OptionPatchCheck;
}

/**
 * 人类在前端详情页/审批面板中显式选定的 `(optionId, patchId)` 组合，用于批准、修订与 Rebase 指令载荷。
 */
export interface IssueSelection {
    optionId: string;
    patchId: number;
}

/**
 * 面向审核队列列表的轻量问题摘要（进入 `ProjectSnapshot.queue`）。
 * - 生产端：插件 Host 从 `ReviewCandidate` 聚合生成
 * - 消费端：中央服务投影缓存、`filterQueueItems` 筛选器、中央 Web 队列页与工作台
 */
export interface CandidateSummary {
    id: string;
    findingId: string;
    title: string;
    module: string;
    auditType: AuditType | null;
    issueKind: IssueKind;
    dependsOn: string | null;
    priority: ReviewPriority;
    owner: string;
    /** 正常为 8 个规范状态之一；文件损坏无法解析时标记为 `broken` 以防静默丢失。 */
    status: ReviewStatus | 'broken';
    tags: string[];
    targetFiles?: string[];
    ticket: string | null;
    /** API 统一暴露的记录版本，等价于 record_revision。 */
    currentRevision: number;
    recordRevision: number;
    createdAt: string;
    updatedAt: string;
    baseRevision: string;
    patchStats: PatchStats;
    unresolvedComments: number;
    humanJudgmentCount: number;
    humanJudgmentDeclared: boolean;
    /** 补丁基准是否落后于仓库当前基线，用于前端提示可能需要 Rebase 或三方合并。 */
    isBaseBehind: boolean;
    lastFeedback: string;
    /** 是否处于 `defer` 暂停态（注意：暂停态可叠加在多个规范状态之上）。 */
    deferred: boolean;
    options: OptionSummary[];
    patchCheck?: OptionPatchCheck;
    /** 已批准问题在 VCS 历史中反查到的原子提交版本号。 */
    approvalCommitRevision?: string;
    /** 反查批准提交时的定位状态（命中唯一提交 / 存在歧义 / 未找到）。 */
    approvalCommitLookup?: 'found' | 'ambiguous' | 'unknown';
    parseError?: string;
    /** 本地视图只供诊断，不参与共享统计与写裁决。 */
    local?: boolean;
    /** 尚未进入共享快照的候选没有可打开的共享详情。 */
    localOnly?: boolean;
    /** 根据 `reviewers.yml` 的 `stale_days` 计算出的过期告警标记。 */
    isStale?: boolean;
    duplicateOf?: string;
}

/**
 * 面向“问题发现与人工处置”视图的扁平投影（进入 `ProjectSnapshot.findings` 与回源 `kind: 'findings'`）。
 * - 生产端：插件 Host 从 `ReviewCandidate` 提炼（包含最新处置、修复线索与尝试记录）
 * - 消费端：`filterFindingViews` 筛选器、中央 Web 发现卡片（`FindingCard`）与工作台处置面板
 */
export interface IssueFindingView {
    id: string;
    findingId: string;
    recordRevision: number;
    owner: string;
    updatedAt: string;
    title: string;
    summary: string;
    module: string;
    auditType: AuditType;
    priority: ReviewPriority;
    issueStatus: ReviewStatus;
    issueKind: IssueKind;
    dependsOn: string | null;
    deferred: boolean;
    /** 面向发现视图聚合出的当前处置态，驱动工作台分栏与筛选。 */
    disposition: FindingDisposition;
    baseRevision: string;
    targetFiles: string[];
    repairPlan: string;
    options: Array<{
        optionId: string;
        title: string;
        tradeoff: string;
        confidence: number;
        patchId: number;
        banned: boolean;
        gateChecks: string[];
    }>;
    /** 最近一次生效的人工处置决策摘要。 */
    decision?: {
        action: IssueDecisionAction;
        actor: string;
        at: string;
        reason: string;
        reviewAfter?: string;
        reviewWhen?: string;
        category?: string;
    };
    /** 人工接手期间通过 `add_repair_hint` 追加的修复线索列表。 */
    repairHints: string[];
    repairAttempts: RepairAttempt[];
}
