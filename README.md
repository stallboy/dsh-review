# dsh-code-review

DeepSeek Harness（DSH）代码评审插件与中央托管工作台，遵循单一正式数据契约 `schema_version: 1`（权威规范见 [SPEC.md](SPEC.md)，协作与验证纪律见 [AGENTS.md](AGENTS.md)）。

- **本机托管中央**：单机场景由插件自动拉起仅监听 `127.0.0.1` 的本机中央进程，统一通过中央 Web 工作台管理一个或多个本地工作副本。
- **已有独立中央**：TypeScript / Node.js 24 中央服务统一管理多个 DSH 插件节点，React Web 提供跨项目队列、差异、审批与任务管控；SQLite 仅存平台状态与查询投影，**仓库 `.ai-review/` 仍是唯一共享评审事实源**。

日常操作见 [团队说明](SPEC_for_human.md) 与 [中央使用手册](docs/central-user-guide.md)；部署与运维见 [中央部署说明](docs/central-deployment.md)。

## 核心工作流

1. **分阶段审查（Audit Repo）**
   - 总调度 Agent 在项目真实工作目录的完整 Harness Agent Loop 中按序派发独立 `scan`（初审）、`verify`（逐条独立复核）与 `patch`（方案生成）子阶段；外部专业执行器（如 Codex、Claude Code）可用时优先调起，不可用时自动降级为当前 Harness 独立子代理 `dsh-subagent`。
   - **两阶段按需历史查阅**：总调度通过受租约约束的 `queryAuditHistory` 工具读取待跟进历史（`status="open"` 含暂停项 `paused=true`、`status="human_takeover"` 含 `verification="awaiting"`），严禁将历史 `accept_as_is` 拒绝理由透传给 `scan` 或 `verify`；待独立复核成立后再查既往拒绝记录。
   - **软引导 + Host 强还原**：Agent 优先在 `.ai-review/` 与 `.ai-review/.tmp/` 工作并将有效取证材料归档到 `evidence/`；Host 在子阶段交接及收尾前核验进程树停止，强制还原全部非 `.ai-review/` 改动并清空 `.ai-review/.tmp/`。
   - **审查阶段不应用补丁**：A 类（`repair`）交付置信度最高的 **1–2 个**互斥完整补丁，仅做只读预检、不应用验证；B 类（`confirm`）交付可直接交给外部执行人的文字方案（受限于前置问题时声明稳定 `depends_on`）。
2. **审核与处置**
   - 审核人按行或总体发表意见（支持单条与批量提交、按原文锚点跨版本重定位与左/右侧上下文行评论），可触发 Mode B 提案修订（追加不可变新补丁编号）或 Rebase，或执行人工处置：`accept_as_is`（`rejected` + 负向记忆）、`defer`（`open` 下写入顶层 `pause` 暂停，可设复查日期/条件）、`human_takeover`（`human_takeover / in_progress` 人工接手）、`add_repair_hint`、`external_completed`（`human_takeover / awaiting`）、`resume_review`。
   - 4 个纯业务主状态：`open`（可选顶层 `pause` 暂停）、`human_takeover`（子态 `verification: in_progress | awaiting`）、`rejected`、`closed`（子态 `resolution: approved | external_verified`）；未解决评论通过批准时的显式 `acknowledgeUnresolvedComments` 保护，门禁失败补丁由 `repair_attempts[]` 永久封禁。
   - 仅共享 `owner` 可执行写入，其余成员只读（可通过 `takeover` 接管）；所有写接口强制校验 `expectedRevision + expectedOwner + expectedUpdatedAt` 乐观锁。
3. **基于基准的确定性合并与审批交付**
   - 人类在页内展开的审批面板显式选定 `(optionId, patchId)`、覆盖全部 `human_decisions`（确认或填写理由放弃）并确认后，由 **Host 主导合并**：
     - **原生 Git**：从 `patches[].base_revision` 构造临时补丁提交并执行原生三方合并；
     - **原生 SVN**：在项目外纯元数据影子 Git（`shadowGitRoot`）执行同等三方合并，绝不向 SVN 目录写入 `.git`、不做全仓源码拷贝。
   - 仅当真实产生合并冲突时，才按需唤起 **Mode C 冲突解决 Agent**（严禁改 `.ai-review/` 或执行 VCS `commit / merge / push / 切分支`）；结构化声明 + Host 范围硬护栏判定「保持方案」则继续门禁，判定「实质改变」则导出新补丁、还原工作区并返回 `FALLBACK_TO_OPEN` 重新人审。
   - 合并后逐条运行明文 `gate_checks`：全部通过后将业务代码与 `review.md` 放入**单次原子提交**（补丁文件永不删除），直接进入 `closed (approved)`；任一失败则先终止进程树并还原工作区，永久封禁该 `(option_id, patch_id)`、返回工具结果 `REPAIR_FAILED`（业务 `status` 保持 `open`），**绝不自动调用 AI 修正**。

## 数据契约（`schema_version: 1`）

```text
.ai-review/
  reviewers.yml                     # default_owner、目录/tag 路由、stale_days、rejection_memory_days
  audits/
    <audit_id>/
      audit.md                      # 本轮纯索引与覆盖档案（不含重复正文）
      evidence/                     # 可选取证归档材料
  YYYY-MM/
    <slug>/
      review.md                     # 唯一问题事实源（Frontmatter + 6 个必填一级标题正文）
      001.patch                     # 不可变、只增不删的补丁账本（SHA-256 + base_revision）
      002.patch
```

- 每个问题拥有跨轮稳定的 `finding_id` 与唯一目录 `YYYY-MM/<slug>/`。
- 共享读取严格从已提交的 Git `HEAD` / SVN Base 快照读取，未提交本地改动仅作诊断视图（`local: true`）且禁止作为共享写入基线。
- 节点原子提交后，Git 推送由 `managed-delivery` 独立交付并跟踪远端状态；SVN 提交即远端交付。

### 只读数据校验

构建插件后，可校验任意 `review.md` 或 `audit.md`（输出 JSON，全部通过退出 0，校验失败退出 1，缺少参数退出 2）：

```bash
npm run --silent validate:review-data -- "<路径>/review.md" "<路径>/audit.md"
```

安装插件包后也可直接运行 `npm exec --offline -- dsh-review-validate -- ...`。

## 安装与构建

要求 **Node.js 24+**，以及待评审仓库对应的 `git` 或 `svn` / `svnadmin`。

```bash
npm ci
npm run typecheck
npm run build
```

- **本地开发链接插件**：执行 `npm run build:plugin` 后，在 DSH Plugin Manager 中安装 `packages/dsh-plugin` 的**绝对路径**（根目录 `package.json` 仅为工作区清单，不含 `dsh.bundle`）。Host 代码更新后在插件管理中禁用再启用即可重载；仅改 client 刷新页面即可。
- **本机整合包预览**：运行 `npm run preview:market`，在独立 `DSH_HOME` 中添加输出的本机索引地址。
- **三平台独立部署与打包**：`npm run pack:plugin` / `npm run pack:central` / `npm run pack:local` 生成 `dist/` 安装包；三平台一键部署与独立启动脚本（`deploy.cmd` / `start.cmd`、`deploy.sh` / `start.sh`、`deploy.command` / `start.command`）见 [一键部署与启动](docs/oneclick-deployment.md)。

## 外部接口概览

- **中央用户 API（`/api/v1`）**：项目只读视图（`queue`、`candidate`、`patch`、`diff`、`audits`、`findings`、`reviewers`）、统一项目写指令信封 `POST /api/v1/projects/:projectId/commands`（`reviewers-init`、`audit`、`audit-finalize`、`audit-release`、`recovery-clear`、`candidate-finalize`、`comments`、`comments-batch`、`comment-status`、`takeover`、`finding-decision`、`approve`、`ai-fix`、`rebase`、`sync`）、定时审查计划 `/api/v1/projects/:projectId/audit-plans` 与节点自检 `POST /api/v1/test`。
- **节点协议（`/node-api/v1`）**：节点注册、心跳、快照上报、按需回源查询与指令执行回报。
- **插件本地管理与网关**：`/dsh-code-review/connection`（中央连接、项目接入与节点本地执行配置）与 `/dsh-code-review/central`（同源内嵌中央工作台网关）；原纯本地 `/dsh-code-review/api` 已废止。

## 端到端验证与测试

```bash
npm run typecheck
npm run build
node scripts/run-tests.ts
```

`scripts/run-tests.ts` 默认启用自适应并发、长尾优先排程与进程级临时目录 / `DSH_HOME` 沙箱隔离（支持传 `--concurrency=<N>`、`TEST_CONCURRENCY=<N>` 或指定单个测试文件）。

如需在真实 DSH 桌面会话中验证 `/audit/session` 挂载与提示词受理，可运行：

```bash
node scripts/verify-audit-session.ts --session <DSH_SESSION_ID> --target packages/dsh-plugin/src/host --wait-audit 300
```

## 目录结构

```text
apps/server/                      中央服务（SQLite 状态机与查询投影，含托管 Web 静态资源）
apps/web/                         中央 React 工作台
packages/protocol/                共享协议、状态/结果/阶段标签与跨端纯 UI 逻辑
packages/dsh-plugin/              DSH 评审插件（host / managed / connection / client / assets）
scripts/                          打包、三平台部署与会话验证脚本
tests/                            契约、审批合并、SVN 影子 Git、中央托管与双端 UI 测试
docs/                             操作指南、部署说明与历史归档（docs/archive/）
```
