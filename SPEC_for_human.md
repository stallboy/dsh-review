# dsh-code-review 团队说明

> **文档说明**：面向研发与评审团队的工作流概览，基于 2026-12-02 修订的 [SPEC.md](SPEC.md)（`schema_version: 1`）。字段、状态机与错误码的权威定义以 `SPEC.md` 为准。

## 我们怎样用它

`dsh-code-review` 让 AI 在完整的 Harness 环境下自主调查代码仓库、输出带可回读证据的问题记录与可选修复补丁；人类在中央 Web 界面拍板（应用补丁、暂缓/接受现状或人工接手）。只有在人类显式确认批准并经 Host 合并与门禁全部通过后，业务代码与审批记录才会通过单次原子提交落入项目原有的 Git 或 SVN 仓库。

- **本机托管中央**：单机使用时由插件自动拉起本地中央服务，在插件内嵌的中央工作台管理一个或多个本地仓库。
- **已有独立中央**：通过团队独立部署的中央服务统一管理多个 DSH 插件节点和项目，团队成员在浏览器或插件内集中评审，执行节点负责把真实改动提交回各自仓库。

## 一次完整流程怎样流转

假设审查发现导入模块把空记录统计为成功，AI 识别出两种互不兼容的局部修法（校验入口过滤 vs 统计阶段纠正）。

1. **分阶段审查与收尾（不改业务代码）**
   - 发起全仓或目录审查后，总调度 Agent 串行委派独立的 `scan`（初审）、`verify`（逐条独立复核）与 `patch`（方案生成）子 Agent。各子阶段在项目真实工作目录中自主读文件、搜引用，历史决策由总调度通过 `queryAuditHistory` 按需查阅（严禁将既往拒绝理由透传给初审/复核以防确认偏见）。
   - A 类明确可收敛问题交付置信度最高的 **1–2 个**互斥完整补丁，审查阶段**不应用补丁验证修复效果**；重大改动或受限于前置问题关闭的交付完整文字方案（`confirm`，存在前置依赖时记录 `depends_on`）。
   - 每个子阶段交接和整轮收尾前，Host 都会核验子进程已停止、强制还原全部非 `.ai-review/` 改动并清空 `.ai-review/.tmp/`，再将合法问题记录与纯索引 `audit.md` 原子提交到 `.ai-review/`。
2. **人工审阅与决策**
   - 审核人在工作台查看问题正文、代码证据、双方案差异、需人工判断项和明文 `gate_checks`，可发表总体或行内意见，必要时触发 Mode B 修订（追加不可变新补丁编号）或 Rebase；若存在未解决评论，批准时需在审批面板显式勾选确认跳过。
   - 审核人也可以选择不应用补丁：
     - **接受现状（`accept_as_is`）**：问题转 `rejected`，记录理由与类别，在阻止窗口内避免重复提报；
     - **延期（`defer`）**：保持 `status: open` 并在顶层写入 `pause` 暂停批准，可写复查日期或触发条件，后续可用 `resume_review` 解除；
     - **人工接手（`human_takeover`）**：团队在外部按常规流程提交修复（`human_takeover / in_progress`），可补充修复线索并在完成后标为 `external_completed`（`human_takeover / awaiting`），等待下轮审查独立复核。
3. **批准、基于基准合并与门禁交付**
   - 选定一个未封禁的 `(optionId, patchId)` 并覆盖全部 `human_decisions`（确认或填理由放弃）后，在页内审批面板确认批准。
   - **Host 确定性主导合并**：原生 Git 基于该补丁的 `base_revision` 构造临时补丁提交并执行原生三方合并；原生 SVN 通过项目外纯元数据影子 Git 执行同等合并（零全仓源码拷贝，不向 SVN 工作副本写入 `.git`）。
   - 仅当合并真实冲突时，才按需唤起 **Mode C 冲突解决 Agent**（严禁修改 `.ai-review/` 或执行 VCS 提交/合并/切分支）。经结构化声明与 Host 范围硬护栏确认「保持获批方案」则继续门禁；若实质改变方案，则导出新补丁、中止合并还原工作区并返回 `FALLBACK_TO_OPEN` 重新人审。
   - 逐条运行明文 `gate_checks`：全部通过后，将业务代码与更新后的 `review.md` 放入**同一个原子提交**（补丁文件永不删除），问题关闭为 `closed (approved)`；任一失败则立刻终止进程树、还原工作区、永久封禁该 `(option_id, patch_id)` 并返回工具结果 `REPAIR_FAILED`（业务 `status` 保持 `open`），**绝不自动调用 AI 修正**。
4. **查看结果与跨轮跟进**
   - 业务提交哈希由 Host 从 VCS 历史精确派生，无需二次回填提交；中央模式下继续跟踪远端推送交付状态。
   - 下轮审查时，总调度通过 `queryAuditHistory` 查阅待跟进项（`open` 含暂停项 `paused: true`、`human_takeover` 含 `verification: 'awaiting'`），对 `verification: 'awaiting'` 项经独立 `verify` 核验后给出 `resolved`（关闭为 `closed / external_verified`）或 `confirmed`（退回 `human_takeover / in_progress`）结论。

### 审核决定速览

| 决定 | 审核人做什么 | 系统记录什么 |
| --- | --- | --- |
| 批准并交付 | 选定 1 个未封禁 `(optionId, patchId)`，覆盖全部人工判断项（若有未解决评论显式确认跳过），核对明文门禁并确认 | Host 合并并跑通门禁后，将业务代码与 `review.md`（`closed / approved` + 审批证据）放入单次原子提交，保留不可变补丁账本 |
| 接受现状 | 执行 `accept_as_is` 并填写理由（可选分类） | 在原 `review.md` 追加 `decisions[]` 并同步 `rejection`（状态转 `rejected`），进入负向记忆阻止窗口 |
| 延期 | 执行 `defer` 并填写理由（可选复查日期/条件） | 在原 `review.md` 追加 `decisions[]` 并同步顶层 `pause`，进入暂停态直至 `resume_review` |
| 人工接手 | 执行 `human_takeover`，外部修复后可补线索并提交 `external_completed` | 在原 `review.md` 记录状态迁移（`human_takeover / in_progress` → `human_takeover / awaiting`），下轮覆盖到相关文件时独立复核 |

## 记录放在哪里

| 概念 | 仓库位置 | 说明 |
| --- | --- | --- |
| 唯一问题记录 | `.ai-review/YYYY-MM/<slug>/review.md` | 承载问题全部事实：`finding_id`、状态、方案、补丁账本、评论、人工处置、观察与审批历史 |
| 不可变补丁账本 | `.ai-review/YYYY-MM/<slug>/001.patch`… | 单调递增编号，含 `base_revision` 与 SHA-256；批准、修订或拒绝后永不覆盖或删除 |
| 审查索引档案 | `.ai-review/audits/<audit_id>/audit.md` | 一轮审查的基线、范围、覆盖说明与引用 `finding_id` 索引；取证材料放在同目录 `evidence/` |
| 评审配置 | `.ai-review/reviewers.yml` | `default_owner`、目录/tag 负责人路由、`stale_days` 与 `rejection_memory_days` |

所有工作台视图均从已提交的 Git `HEAD` / SVN Base 共享快照读取正式数据，未提交的本地草稿仅标记 `local: true` 供诊断，绝不参与共享写入。

## 谁执行什么

| 组件 | 职责 |
| --- | --- |
| 中央 Web 工作台 | 展示队列、差异、人工判断项、定时计划与 6 步审批进度，收集审核动作（复用 `@dsh-review/protocol` 纯 UI 规则） |
| 插件端面板与 Host 引擎 | 提供中央连接、项目接入、节点本地执行配置与内嵌中央工作台；进程内读取共享快照、调度分阶段审查与 Mode B 修订、执行确定性合并与 Mode C 护栏、运行门禁并原子提交 Git/SVN |
| 审查/修复 Agent | 在项目真实工作目录的完整 Harness Loop 中调查代码、产出证据或补丁（仅 Mode C 可在冲突时编辑工作区） |
| 中央服务 | 管理用户认证、节点注册、项目绑定、指令排队与多项目隔离，保存从节点同步的只读投影 |
| 托管执行节点 | 在绑定的版本机工作副本上串行执行中央指令、持久化执行日志、回报阶段进度并交付远端推送 |

## 遇到异常时怎样判断

- **页面版本过期（409）**：Host 校验 `expectedRevision + expectedOwner + expectedUpdatedAt` 并发守卫，刷新后基于最新共享版本再操作。
- **门禁失败（`REPAIR_FAILED`）**：工作区已自动还原，失败的 `(option_id, patch_id)` 已被永久封禁；需在页内提交意见修订新补丁，或改选另一未封禁方案后重新批准。
- **待人工核验（`RECOVERY_REQUIRED`）**：当提交结果不明、进程树无法确认停止或还原不完整时，系统自动阻断该项目后续共享写并保留现场；请先核对 VCS 历史与工作区状态，确认已处理后通过中央「清除恢复态」（`recovery-clear`）解锁（审查租约的 `audit-release` 仅用于释放 `releasable` 租约，不会清除恢复阻塞态）。

## 源码与契约索引

| 关注点 | SPEC 章节 | 核心源码 |
| --- | --- | --- |
| 数据结构与数据不变量（`I1–I16`） | §3、§10.1 | `packages/dsh-plugin/src/host/frontmatter.ts`、`invariants.ts`、`issue-review.ts` |
| 共享快照、队列与写接口 | §4、§6 | `packages/dsh-plugin/src/host/store.ts`、`shared-facts.ts`、`api-writers.ts`、`api-sync-writers.ts`、`api-approve.ts` |
| 分阶段审查与两阶段历史工具 | §4.6、§5.6、§7 | `packages/dsh-plugin/src/host/api-audit.ts`、`audit-stages.ts`、`audit-history.ts`、`audit-prompts.ts` |
| 审批合并、SVN 影子 Git 与 Mode C | §5.2–§5.5 | `packages/dsh-plugin/src/host/approval.ts`、`approval-merge.ts`、`svn-shadow-git.ts`、`approval-mode-c.ts` |
| 中央调度、托管节点与双端 UI | §6.5、§9 | `apps/server/src/commands.ts`、`packages/protocol/src/ui-logic.ts`、`packages/dsh-plugin/src/managed/` |
