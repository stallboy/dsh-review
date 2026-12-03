# AGENTS.md — 仓库工程与协作规范

本文件约束在本仓库工作的所有 AI Agent 与协作者。**优先级：本文件 > 会话临时指令**；与 `SPEC.md` 冲突时，**契约语义以 `SPEC.md` 为准，工程原则与协作流程以本文件为准**。

---

## 1. 契约权威与架构原则

- **`SPEC.md` 是唯一权威契约**：`README.md`、历史文档、代码注释均不具规范力；测试与实现冲突时以 `SPEC.md` 裁决，并给出最小复现。
- **果断重构，不留历史包袱**：本项目尚未正式发布，优先选择长期最清晰的架构与模块边界，同步更新所有调用方与测试，不为旧实现或旧格式保留兼容层。
- **契约追溯用稳定符号**：代码注释与提交信息引用 `SPEC.md` 契约时，优先使用稳定符号 `AC-*` / `G<n>` / `I<n>`，避免裸章节号（如 `// §7.1`）。

---

## 2. 需求对齐与确认方式

- **重大独立决策逐项确认**：涉及 `SPEC.md` 外部契约、核心架构或高风险取舍的多个独立问题，须逐项确认（标注进度 `1/N`），每项简明给出三要素：
  1. **问题与现状**：冲突或未定义边界在哪里，规范与代码现状如何；
  2. **方案影响**：对行为、外部契约、稳定性或体验的差异；
  3. **推荐意见**：按长期最佳架构原则给出明确推荐，不因历史包袱妥协。
- **小项打包与免请示**：彼此关联或低风险的小项合并为一次清单并附默认方案；`SPEC.md` 已明确的实现细节直接落地，无需请示。

---

## 3. 分支、Worktree 与工作区纪律

### 3.1 隔离开发

- **所有业务代码改动必须在独立 worktree 分支中进行**（由 `worktree_create` 创建，命名 `worktree-<task-slug>`），合入目标为主副本（`F:\workspace_2\dsh-review`）的 `master`。
- **标准流转**：创建 worktree → 在该 worktree 目录内开发与验证 → 在主副本合并回 `master` → 用 `worktree_exit remove` 回收并确认 `git worktree list` 无残留（必要时 `worktree_prune`）。
- **例外**：纯文档修订（先确认 `git status` 无代码夹带）与紧急回滚（事后记录原因）可直接在主副本执行。

### 3.2 禁止项与工作区约定

- ❌ 禁止在主副本 `master` 直接提交业务代码。
- ❌ 禁止在 worktree 内 `push`、`merge` 到主分支或改写主副本 `HEAD`。
- ❌ 禁止多个 worktree 共享同一份 `.ai-review/` 做写入验证。
- ❌ 禁止在 worktree 中使用 `mklink /J` 等目录联接复用主副本 `node_modules`（递归回收 worktree 会穿透联接及 npm workspace 联接清空主副本）；worktree 须独立安装依赖或在删除前先解除联接。
- 临时脚本与输出一律放 `.tmp/`（已被 git 忽略），任务结束前清空。

---

## 4. 验证节奏、提交与发布规范

### 4.1 分级验证与测试套件选择

- **日常开发、局部改动与子代理验证**：执行 `npm run typecheck`、受影响包 `build`，并按改动范围选择定向测试或分层套件，**无需每次触发全量测试**；**禁止子代理擅自启动全量测试**，多批次改动须先合并回主分支后再按需验证。
  - **秒级冒烟**：改动后优先跑 `npm run test:unit`（纯内存协议/解析/UI 逻辑，秒级反馈）及目标文件 `node scripts/run-tests.ts tests/<target>.test.mjs`。
  - **按改动模块选用对应套件**（亦支持逗号组合，如 `node scripts/run-tests.ts --suite unit,central`）：

| 套件命令 | 适用改动范围 | 说明 |
| --- | --- | --- |
| `npm run test:unit` | 任意改动的基础冒烟、协议/解析/UI 逻辑 | 秒级（~5–10s），日常随时可跑 |
| `npm run test:git` | Git 适配、审批合并、Mode C、恢复状态机与核心契约 | 宿主 Git 核心路径 |
| `npm run test:audit` | 审查阶段工具、流水线加固、提示词与会话协调 | 审查引擎与 Runner |
| `npm run test:central` | 中央服务、SQLite 调度、Web API 与插件连接/网关 | 中央与托管节点 |
| `npm run test:svn` | SVN 适配、外部影子 Git 或公共 VCS 事务 | 依赖真实 `svn`/`svnadmin` |
| `npm run test:deploy` | 打包脚本、离线安装、一键部署与启动恢复 | 部署/打包 E2E |
| `npm run test:fast` | 跨多模块但未涉及 SVN 与部署的中型回归 | 等价 `unit,git,audit,central`（排除 `svn`/`deploy`/`upgrade`） |
| `npm run test:upgrade` | 跨版本滚动升级验证 | 需传入 `DSH_PREVIOUS_*_PACKAGE` |

- **全量测试（`node scripts/run-tests.ts`）必须经用户明确授意**：**未经用户明确指示，严禁自行启动全量测试**；确需全量回归（如改动跨包公共协议、打包/部署/启动脚本、核心状态机或 VCS 事务、批次收口或推送前）时，应先汇报定向验证结果并请示用户，获明确授权后再执行；同一精确 SHA 已有可复现验证记录的直接复用，无代码变更或疑点时不机械重跑。

### 4.2 提交、推送与发布门禁

- **提交信息**：使用中文，格式 `type(scope): 摘要`（如 `refactor(audit): 收口阶段调度边界`）；正文写清 **改了什么 / 为什么 / 如何验证**，涉及契约时标注 `AC-*` / `G<n>` / `I<n>`。
- **推送与发布授权**：默认只 `commit` 不 `push`；推送以及任何发版动作（修改版本号、创建/推送版本标签、发布 GitHub Release、上传产物）均须经用户明确授权。
- **推送前干净环境复核**：若待推 SHA 涉及依赖、打包、CI 脚本变更，或尚未在 Node.js 24 + `svn`/`svnadmin` 环境下完成全量验证，须在**获用户明确授权后**于隔离副本执行 `npm ci --no-audit --no-fund`、`npm run typecheck`、`npm run build`、`node scripts/run-tests.ts`。
- **主分支与标签 CI 门禁**：推送 `master` 或版本标签前，须确认已获授权候选分支上的「三平台部署与启动」（Windows / Ubuntu / macOS）作业全部成功，且对应提交 SHA 与目标完全一致；变基或修改产生新 SHA 后须重验。
