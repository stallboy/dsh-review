# 审查工具工作流梳理与架构优化共识（复核定案版）

> 本文基于仓库现有代码实现复原审查工作流（不依赖 `SPEC.md`），并经独立子代理对照当前工作区代码完成交叉复核与补漏，记录已最终拍板的审查架构重设计共识、三套候选方案对比与潜在风险、全链路协同清单、最终方案优势以及分批实施路线，供后续同步演进契约与代码实现使用。

---

## 1. 现状工作流复原（基于代码）

当前代码库共有 **4 条核心业务链路**，控制权划分并不统一：

```mermaid
flowchart TD
    subgraph S1["链路 1：分阶段代码审查（阶段一 / Mode A）— LLM 总调度驱动"]
        A0["Host 前置准备<br/>prepareAuditRun: 锁 / 基线 / 租约"] --> A1["启动总调度 Agent<br/>orchestrator.md + CONTRACT + taskJson"]
        A1 -->|工具 / HTTP回环| H1["queryAuditHistory<br/>分页查待跟进历史"]
        A1 -->|定时前置| V0["runAuditStage(verify)<br/>逐条核验 awaiting 外部项"]
        A1 --> SC["runAuditStage(scan)<br/>scan/SKILL.md → 产出 leads"]
        SC --> VF["runAuditStage(verify)<br/>verify/SKILL.md → 基线源码核验"]
        VF --> H2["queryAuditHistory(hasRejectionHistory)<br/>核对历史拒绝 + 定级分流"]
        H2 --> PT["runAuditStage(patch)<br/>patch/SKILL.md → 只读应用预检"]
        PT --> PB["publishAuditArtifacts<br/>负向记忆查重 + 写 .ai-review + 封存"]
        PB --> FN["Host 收尾 finalizeIssueAudit<br/>强还原 + 不变量核验 + 三分支原子提交"]
    end

    subgraph S2["链路 2：审查后置自动修复（阶段二）— Host 代码驱动"]
        FN -->|autoFix=true| AF1["Host 确定性硬护栏初筛 + 排序截断"]
        AF1 --> AF2["轻量只读 AI 复判 triage<br/>严格 JSON Schema"]
        AF2 --> AF3["Host 校验零改动 + 逐条落地 + 回写 audit.md"]
    end

    subgraph S3["链路 3：人审前修订 / Rebase（Mode B）— 提示词要求手改账本"]
        MB1["Host 前置校验"] --> MB2["Agent 运行 ai-proposal-system.md<br/>写 .patch + 手改 review.md 与 sha256"]
        MB2 --> MB3["Host verifyAndCommitModeBProposal<br/>校验后原子提交"]
    end

    subgraph S4["链路 4：批准落地与冲突解决（Mode C）— Host 主导 + AI 兜底"]
        MC1["Host 严格应用 / 三方合并"] -->|无冲突| MC3["Host 跑门禁 + 防篡改核验 + 原子提交"]
        MC1 -->|真实冲突| MC2["唤醒 Mode C Agent<br/>仅解冲突标记 + 返回 verdict"]
        MC2 --> MC3
    end
```

### 现状暴露出的核心问题（代码实证）

1. **底层硬护栏很扎实，但上层提示词背负过重**：Host 已实现交接强还原、基线源码行号核验、门禁静态预检、补丁只读预检、指纹查重与三分支原子提交；但 `orchestrator.md`（95 行模板）+ `prompts.ts` 中的长段 `CONTRACT` + `stage-channel.ts` 回环说明，仍要求总调度靠背诵提示词执行大量确定性规则（选 `runner` 与熔断避让、`economy`/`deep` 批大小和超时数字、定时审查强制顺序、25m/8m 死线微操、万能 `task` 参数速查表）。
2. **多处双写冗余与批量数据重复**：`CONTRACT[phase]` 与 4 个 `.md` 模板（以及 Mode B/C 的系统提示词与 `runner.ts` 动态段）大量复述同一套规则；批量 `patch`（`stage-patch.ts`）存在顶层与 `candidate.items[]` 重复序列化同一批 `evidence` / `allowedPaths` / `acceptance` / `gateCommands`。
3. **正文表达被压扁 & 账本交由模型手写**：阶段一 `stage-publish.ts` 对 `summary`/`rootCause` 调用 `oneLine()`（抹平换行、剥离 `<>` 并截断 800 字，而 `repairPlan` 未调 `oneLine()`），影响问题与根因表达；Mode B（现有 `headless` / `manual` 入口）则反过来要求大模型直接手改 31 个固定键序顶层字段的 `review.md` YAML 并手算 64 位 `sha256`，低级格式偏差即导致整轮 `VALIDATION_FAILED`。
4. **现有 `SKILL.md` 名不副实**：`assets/audit/{scan,verify,patch}/SKILL.md` 虽带 YAML frontmatter，但 `prompts.ts` 仅正则剥离 frontmatter 当普通模板拼接下发，且混杂了大量 Host 协议与内部机制描述。

---

## 2. 最终定案架构：三层边界 + 五阶段统一主链

核心原则：

> **保留总调度 Agent 的外层主循环与连续上下文；把本不该由调度器知晓的底层机械调度与机器账本吸收到 Host 防呆工具中；将剥离协议噪音后的纯审查方法论沉淀为 SKILL。**

### 2.1 统一五阶段流水线（总调度视角）

```mermaid
flowchart LR
    S0["阶段 0（可选/定时必经）<br/>auditHistoryReview<br/>纯代码轻扫元数据 + 精准子代理核验"] --> S1["阶段 1<br/>auditScan<br/>独立全仓初审"]
    S1 -->|"总调度对照有效不管清单<br/>提前剪枝 + 根因归并"| S2["阶段 2<br/>auditVerify<br/>中性待证独立复核"]
    S2 -->|"剔除误报 + 定级分流<br/>(repair / confirm)"| S3["阶段 3<br/>auditPatch<br/>补丁生成 + 预检微调"]
    S3 --> S4["阶段 4<br/>publishAuditArtifacts<br/>账本代码写 + 正文安全多行渲染"]
```

### 2.2 三层职责边界

| 层级 | 承载载体 | 核心职责 | 明确边界（不做什么） |
|---|---|---|---|
| **决策面（连续上下文大脑）** | **总调度 Agent** | 保持完整跨阶段记忆，只做高价值判断：<br/>1. 决定是否先执行阶段 0 历史清理（定时且含待核验项时必跑）；<br/>2. 派发初审并按覆盖缺口决定是否补扫；<br/>3. 对照阶段 0 的有效“不管清单”提前剪枝、按根因归并去重并排优先级；<br/>4. 派发独立复核剔除误报、定级（P0–P3）并分流 `repair`/`confirm`；<br/>5. 为 `repair` 派发补丁（失败/超时可换思路或改 `confirm`），最终撰写高质量多行 Markdown 分析并发布。 | 不选 `runner`、不记熔断表、不背 `economy`/`deep` 批大小与超时常数、不引入 `group` 分组概念、不背死线分钟数、不手拼易错万能参数、不手改 YAML Frontmatter 与 `sha256`。 |
| **基础设施面（三明治防呆工具）** | **Host 代码 + 强类型工具层** | 每个阶段工具均为「确定性前处理 → 独立子阶段 Agent → 确定性后校验」三明治结构，同步返回结构化摘要：<br/>1. 自动 `runner` 路由、双外部回退、单线索独立性判定与降级自动披露；<br/>2. 按 `auditMode` 严格保序自动拆批、每批即时落盘、死线/熔断/Headless 软时间片优雅截断；<br/>3. 阶段 0 轻量 Frontmatter 秒扫（显式暴露损坏目录）+ 仅对目标项派发子代理；<br/>4. 托管本轮“病历本”（按 ID 存真源、自动装配上游证据与补丁）；<br/>5. 确定性序列化 YAML Frontmatter 与 `sha256`，对大模型多行 Markdown 正文做安全清洗后嵌入，并对 `.patch` 提供预检微调闭环。 | 不切碎总调度 Agent 的连续对话上下文；不硬编码需要语义理解的归并、补扫与定级判断。 |
| **方法论面（领域知识包）** | **SKILL（纯方法论层）** | 仅沉淀稳定可复用的审查技艺与质量标准：<br/>- `audit-history-review` / `audit-scan` / `audit-verify` / `audit-patch` 的专业核查准则、反证视角与补丁兼容性原则；<br/>- 后续支持叠加仓库/技术栈自定义检查清单与交互式手动入口 SOP。 | 不承载 Host 协议字段、超时常数、状态机门禁与安全硬约束。 |

---

## 3. 四项已拍板的关键设计细则（含复核补全条款）

### 细则 1：强类型工具拆分、自动路由、病历本引用传递与账本正文分离

1. **独立强类型工具（桌面与 Headless 统一）**：
   - 将宽泛的 `runAuditStage` 拆分为 `auditHistoryReview`、`auditScan`、`auditVerify`、`auditPatch`（配合 `publishAuditArtifacts` 及按需查单条全文的 `queryAuditHistory`），抽出一份共享 Schema 与分发层同步应用于 `stage-tools.ts` 与 `stage-channel.ts`，不保留旧协议兼容层。
2. **移除业务必填 `runner` 参数 + 补齐自动路由矩阵与自检入口**：
   - 业务审查工具不再暴露必填 `runner`，由 Host 自动路由并按策略回退：
     - `stageFallbackPolicy = on_failure`：优先跨执行器路由，外部执行器 A 不可用/熔断时优先回退至**另一可用外部执行器 B**，均不可用时降级 `dsh-subagent`；
     - `stageFallbackPolicy = never`：禁用 `dsh-subagent`，外部 A 不可用时回退至外部 B（若仅剩单一外部执行器可用，允许同执行器完成并显式标注独立性降级）；
     - `stageFallbackPolicy = direct`：直接使用 `dsh-subagent`。
   - **单线索级别追踪 `scanExecutor`**：在 `LeadRecord` 与 `PersistedAuditStageState` 中按条记录 `scanExecutor`（替代全局 `scanExecutors` 集合），避免多次补扫切换执行器导致 `verify` 被误判为独立性降级；返回值保留只读 `executorsUsed` / `degraded`，并由 Host 在 `publishAuditArtifacts`（含重启收缩发布）中确定性补入报告 `coverage`。
   - **节点流程自检兼容**：为 `self-test.ts` 的 `ephemeral` 自检会话保留内部受控探测入口（仅自检可见的目标执行器参数或专用探针通道），确保仍能逐一实测 `codex`、`claude` 与 `dsh-subagent` 连通性。
3. **Host 病历本（按 ID 引用传递）**：
   - Host 维护本轮共享状态账本（内存 + 自动同步持久化）：`leads[leadId]` → `verified[subjectId]` → `proposals[subjectId]`。
   - 总调度每次仅传 **「ID 引用 + 本轮增量决策」**：
     - `auditPatch` 入参包含：`subjectId`、`auditType`、`allowedPaths`、`acceptance`、`gateCommands`，以及可选的 `approach`、`findingId`（跨轮绑定既有问题供 Host 自动装配 `existingIssue`）、`optionId`（跨轮更新既有方案或交付 2 个互斥方案）；Host 自动注入已验真的 `confirmedFact`、`evidence[]`、`artifacts[]` 与 `existingIssue`；
     - `auditPatch` 返回轻量摘要（绝不把大段 diff 灌回总调度上下文）。
4. **`auditVerify` 受控中性传递（防偏见与防盲查平衡）**：
   - **允许传入**：`subjectId` + 简短中性待证问题 `question`（明确上限 ≤ 240 字，说清触发前提与待核行为，禁止带严重度、修法或初审结论断言）+ 可选定位链 `navigation[]`（不传则自动继承 `lead` 的 `path:line`）+ 可选 `requirementIndexes[]` + 可选 **`isolate?: boolean`**（**仅 Host 调度层消费、物理绝不透传给子 Agent**，用于总调度标记高危项在 `deep` 下独立精查）。
   - **物理剥离**：Schema 禁止透传 `priorityHint`（P0/P1）、拟定修法、初审断言全文与历史拒绝理由；同时在 `verify` 方法论中明确要求采用**反证视角**（优先寻找外层保护/兜底逻辑）。
5. **机器账本与人看内容分离 + 多行 Markdown 安全护栏**：
   - **YAML Frontmatter（机器账本）**：31 个固定键序顶层字段、64 位 `sha256`、只追加历史记录 **100% 由 Host 代码确定性写入**，零格式返工；
   - **Markdown 正文（给人看的报告）**：取消 `stage-publish.ts` 对 `summary` / `rootCause` 的 `oneLine()` 压扁限制，允许大模型直接撰写多行 Markdown；但 Host 落盘前**必须统一经过确定性清洗函数 `sanitizeMarkdownSection`**：
     1. 自动检测并补全未闭合的代码围栏（防止吞没后续 `# 根因` / `# 验证证据` / `# 审核记录` 触发 `VALIDATION_FAILED`）；
     2. 将非代码块内的 `# ` 一级标题自动降级为 `## `（防止触发 `parseBodySections` 的 `current = null` 静默丢正文或劫持预设章节）；
     3. 施加合理的单章节字符上限；
     4. 同步修复 `issue-publication-render.ts` 跨轮截取 `# 审核记录` 时的围栏感知解析，以及 `buildFindingView` fallback 摘要的 Markdown 标题/列表前缀清理。
   - **`.patch` 补丁文件**：保持「大模型直接写出 → Host 预检校验（格式 / 路径安全 / `checkPatch` 基线只读应用）→ 失败返回具体诊断供微调重交」闭环。

### 细则 2：Host 内部自动拆批、零新概念微合批、优雅截断与 Headless 软时间片

1. **零新概念**：不引入 `group` 等人工分组字段，不污染总调度、子 Agent 或工作层级。总调度按风险从高到低排好序，提交扁平列表 `items[]` 即可。
2. **Host 内部按 `auditMode` 严格保序切片**：
   - **`economy` 模式**：按大上限自动切片（`verify` ≤ 20 条/批，`patch` ≤ 10 条/批）；
   - **`deep` 模式**：
     - `verify`：Host 顺着数组顺序执行，仅对**相邻、主文件相同（不含跨多文件调用链 `navigation`）、且未标记 `isolate` / 非 P0** 的普通线索静默微合批（每批 **≤ 3 条**）共享一次子 Agent 冷启动读码上下文，既避免反复读同文件耗时，又不让低优线索提前挤占高优预算；高危项与跨文件项保持独立精查；
     - `patch`：维持逐条生成，保障补丁质量与预检成功率（同根因小问题由总调度在 `verify` 后先归并为 1 条问题）。
3. **单条容错与异常防误标**：
   - 批量 `verify` 中若子 Agent 漏返某条 `subjectId`，Host **将其归入 `skippedIds`**（供重派或诚实记录未核验），绝不静默误标为 `verdict: 'insufficient_evidence'`；
   - 批量 `patch` 对 `allowedPaths` / `gateCommands` 实行**逐条前置校验**，单条不合法仅拒收该条并返回诊断，不打回整批合法项。
4. **每批即时落盘 + 优雅截断 + Headless 软时间片保护**：
   - Host 每完成一个内部子批立即 `state.persist()`、推送阶段日志与进度、检查 `signal.aborted` 与剩余时间窗；
   - 触及死线收缩窗或全执行器熔断时**绝不整体抛错**，立即返回 `{ completedResults, skippedIds, stopReason, clock, actionHint }`；
   - **Headless HTTP 回环通道保护**：针对 `stage-channel.ts` 中客户端断连会触发 `requestAbort.abort()` 的约束，在 Headless 回环模式下为自动拆批增加**单次调用软时间片上限**（如完成当前子批或累计约 5–6 分钟即主动优雅返回 `{ completedResults, skippedIds, stopReason: 'slice_budget', actionHint }`），避免外部 Agent 的 Shell `curl` 命令超时断连强杀正在跑的子批。

### 细则 3：独立阶段 0 —— `auditHistoryReview`（轻量秒扫 + 精准子代理复核）

1. **进度映射（零跨端协议破坏）**：阶段 0 的进度状态**复用现有 `audit_prepare`** 上报详细进度文本，暂不修改 `@dsh-review/protocol`、`apps/server` 白名单校验与前端 `AuditStageBar` 枚举。
2. **两段式内部执行**：
   - **第一段（纯代码轻量扫描 `review.md` YAML Frontmatter）**：从现有 `loadAuditHistory` 抽出真正的**纯 Frontmatter 轻量扫描路径**（跳过 `closed` 旧账的 `.patch` 文件读取与 SHA-256 校验，真正实现毫秒级），天然排除 `closed` 旧账，精准产出四份结构化结果：
     1. **待代码核验清单**：默认仅包含 `human_takeover / awaiting`（外部修复待核验项）；定时审查存在此类条目时，阶段 0 为必经前置；
     2. **有效“人类已标记不管”清单**：**仅包含 `active === true`（当前 `status === 'rejected'`）** 且位于阻止窗口内的拒绝摘要（排除已被人类 `resume_review` 恢复为 `open` 的历史拒绝记录）；
     3. **现有开放/到期暂停台账**：`open` / `duePaused` 摘要（仅作台账供跟进，且遵守 `history-guard` 不自动解除 `pause`）；
     4. **损坏记录清单（`brokenRecords[]`）**：显式暴露 `parseError` 目录，避免静默过滤导致后续发布撞上“禁止覆写 broken 目录”报错。
   - **第二段（仅对待代码核验清单派发子代理）**：
     - 若待核验清单为空（如大多数手动审查，或定时审查暂无 `awaiting` 项）：**直接跳过子代理**，毫秒级返回上述台账与不管清单，零 AI 耗时；
     - 若待核验清单非空：仅针对这些条目拉起历史复核子代理（复用细则 2 的拆批、单阶段时间配额上限如 ≤ 30% 总预算、以及 Host 基线源码行号核验）——确认已修好则标可关闭，仍存在/复发则直接记入 Host 病历本（`state.verifiedExternal` + `state.verified`），供主流程后续直接接上 `auditPatch` 或文字方案。
3. **防确认偏见剪枝与发布自动合并**：
   - 阶段 0 返回的有效“不管清单”**只保存在总调度上下文中，绝不透传给 `auditScan` 或 `auditVerify` 子代理**；
   - `auditScan` 零偏见独立扫全仓，总调度拿到线索后对照有效“不管清单”在 `scan → verify` 之间仅对**无实质新代码证据**的重复线索提前剪枝（并记入 `history`/`coverage` 留痕）；若存在实质新代码证据仍照常放行至 `auditVerify`，保留既有观察追加链路；
   - `publishAuditArtifacts` **自动合并**阶段 0 已写入病历本的 `resolved` / 配额截断 `unverified` 外部项（总调度无需手动重复抄写 `reviewedFindings[]`）；`queryAuditHistory` 降级为按需查看单条全文的辅助工具，取消 `publish` 阶段“没调过 `queryAuditHistory` 就报错”的强制打卡门禁（保留 Host 确定性指纹查重兜底）。

### 细则 4：分批落地节奏与全链路协同清单

#### 第一批（聚焦阶段一主审查流水线）
1. **提示词瘦身与 SKILL 纯化**：合并 `prompts.ts` 的 `CONTRACT` 与 `assets/audit/*.md`、修复批量 `patch` 数据双份序列化、新增/纯化 `audit-history-review` / `audit-scan` / `audit-verify` / `audit-patch` 纯方法论 `SKILL.md`。
2. **五阶段防呆工具与状态机**：
   - 落地统一五阶段强类型工具（`stage-tools.ts` + `stage-channel.ts` 同步更新，覆盖桌面会话、Headless 与 `runner=manual`）；
   - 落地自动 `runner` 路由（含双外部回退、单线索 `scanExecutor`、降级自动披露）、保序拆批与 `deep` 同文件 ≤ 3 条微合批、优雅截断与 Headless 软时间片；
   - 落地阶段 0 轻量 Frontmatter 扫描（含 `brokenRecords[]`）与 `audit_prepare` 进度上报；
   - 落地多行 Markdown 安全清洗 `sanitizeMarkdownSection` 与围栏感知 `# 审核记录` 截取。
3. **全链路协同同步点（不可遗漏）**：
   - **节点自检**（`packages/dsh-plugin/src/host/audit/self-test.ts`）：接入新五阶段工具名与内部受控执行器探测入口；
   - **重启收缩恢复**（`stage-state.ts`、`stage-publish.ts:buildRecoveryPublicationPayload`、`audit-controls.ts`、`stage-session.ts`、`audit-session.ts`）：同步持久化单线索 `scanExecutor`、阶段 0 配额截断状态与独立性降级披露；
   - **预览与前端文案**：更新 `previewAuditPrompt`（`auditor.ts`）的纯预览降级说明，微调 `apps/web/src/components/SharedControls.tsx` 中 `deep` 模式的下拉说明文案。

#### 第二批（独立改造 Mode B）
- 将人审前修订/Rebase（当前仅含 `headless` 与 `manual` 入口，对应 `writers.ts` 与 `/candidate/finalize`；是否新增可见 `session` 入口视需求单独评估）统一改为：「Agent 输出新 `.patch`（配预检微调）+ 结构化回复/多行 Markdown 说明，Host 确定性算 `sha256`、清洗正文并序列化 31 字段 `review.md`」。

---

## 4. 三套方案对比与最终方案防坑总表

### 三套讨论方案对比
- **方案 A（第一版 / 外层纯 Host 硬编码流水线）**：跨阶段上下文断裂、丢失总调度连续心智模型、易硬编码本应由 LLM 判断的语义策略、动态分支维护复杂。
- **方案 B（当前现状 / 薄工具 + 巨厚提示词 / 单纯搬进 SKILL）**：伪灵活性与报错试错浪费、长会话上下文腐化、多处双写易漂移、Mode B 手改 YAML/`sha256` 脆弱、SKILL 本质仍是自然语言无法替代硬约束。
- **方案 C（最终定案 / 连续上下文总调度 + 防呆三明治工具 + 纯方法论 SKILL）**：兼顾连续上下文、确定性执行与提示词高信噪比。

### 方案 C 落地防坑总表（含独立复核补充）

| 序号 | 潜在踩坑点 | 防坑设计要求 |
|---|---|---|
| **坑 1** | **多行 Markdown 正文引发 `# ` 章节劫持或未闭合围栏吞没（P0）** | 落盘前强制过 `sanitizeMarkdownSection`（闭合未闭合围栏、非代码块内 `# ` 降级 `## `、限制长度），并修复跨轮截取 `# 审核记录` 的围栏感知解析。 |
| **坑 2** | **移除 `runner` 导致节点自检 `self-test.ts` 失效（P0）** | 为 `ephemeral` 自检会话保留内部受控探测入口，确保逐一实测 `codex` / `claude` / `dsh-subagent`。 |
| **坑 3** | **Headless HTTP 回环多批循环撞外部 `curl` 超时断连（P0）** | Headless 回环模式增加单次调用软时间片上限（约 5–6 分钟或单子批返回 `slice_budget`），防客户端断连触发 `requestAbort.abort()` 强杀子批。 |
| **坑 4** | **阶段 0 新增进度枚举破坏跨端协议白名单（P0）** | 阶段 0 复用现有 `audit_prepare` 上报详情，不动 `@dsh-review/protocol` 与 `apps/server` 阶段白名单。 |
| **坑 5** | **自动拆批中途截断 / 漏返 / 一错拒整批（P1）** | 绝不因后续批次失败整体抛错；每批即时 `persist()`；`verify` 漏返条目归 `skippedIds`（不误标 `insufficient_evidence`）；`patch` 逐条前置校验。 |
| **坑 6** | **自动路由在 `never` 策略与多次补扫下误判（P1）** | 支持外部 A → 外部 B 回退；按 `LeadRecord.scanExecutor` 追踪单线索初审执行器并持久化，由 Host 确定性注入独立性降级披露。 |
| **坑 7** | **阶段 0 扫描旧账慢、漏报 broken 目录或误剪已恢复项（P1）** | 抽出纯 Frontmatter 轻量扫描（跳过 `closed` 补丁哈希）、显式返回 `brokenRecords[]`、“不管清单”仅含 `active === true`、单阶段设时间配额上限（≤ 30%）、`publish` 自动合并外部核验结论。 |
| **坑 8** | **遗漏重启收缩恢复、手动/预览模式与跨执行器 SKILL 加载（P1）** | 同步演进 `PersistedAuditStageState` / `buildRecoveryPublicationPayload` / `stage-channel.ts` / `previewAuditPrompt`；跨异构 CLI 由 Host 读取纯方法论 `SKILL.md` 单一真源统一注入。 |

---

## 5. 最终方案的核心优势

1. **完整保留跨阶段连续上下文**：总调度始终在线，保留从历史清理、全仓初审、复核剪枝到补丁与报告撰写的完整心智模型。
2. **五阶段模型高度统一、零多余概念、零跨端协议破坏**：`auditHistoryReview → auditScan → auditVerify → auditPatch → publishAuditArtifacts` 直线清晰，不引入 `group` 等冗余概念，阶段 0 复用 `audit_prepare` 保持跨端协议平稳。
3. **提示词大幅瘦身、信噪比翻倍**：剥离 7 类底层杂务与双写冗余后，总调度主提示词从「95 行模板 + 长段 `CONTRACT` + 通道说明」浓缩至 **25–35 行**，子阶段提示词同步瘦身 40%–55%，显著缓解长会话上下文腐化。
4. **兼顾格式零出错与报告表达自由度**：YAML Frontmatter 与 `sha256` 100% 由代码写对，Markdown 正文放开多行并配 `sanitizeMarkdownSection` 确定性护栏，`.patch` 补丁保留预检微调闭环。
5. **成本与质量双优**：阶段 0 纯 Frontmatter 轻量秒扫零漏项、无待核验项零 AI 消耗；有效“不管清单”供总调度在 `scan → verify` 间提前剪枝省掉无谓 `verify`/`patch`；`deep` 模式下相邻同文件 ≤ 3 条静默微合批显著缓解冷启动慢的问题。
6. **SKILL 回归真实价值**：剥离 Host 协议耦合后，SKILL 纯粹承载审查方法论与质量标准，易于独立迭代优化与扩展仓库级自定义检查清单。
