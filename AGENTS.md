# AGENTS.md — 仓库工程与协作规范

与 `SPEC.md` 冲突时，**契约语义以 `SPEC.md` 为准，工程与协作规范以本文件为准**。

## 1. 契约、架构与决策

- **`SPEC.md` 是唯一权威契约**：`README.md`、历史文档、代码注释均不具规范力；测试与实现冲突时以 `SPEC.md` 裁决。
- **敢于合理质疑 Spec**：不把既有文档或规范当作教条；发现历史架构残留、自相矛盾或不再合理的约束时，从第一性原理提出质疑并给出更优方案，经确认后同步演进 Spec 与代码，不用代码特例迁就过时规范。
- **果断重构，不留历史包袱**：本项目尚未发布，优先选择长期最清晰的架构与模块边界，同步更新所有调用方与测试，不为旧实现或旧格式保留兼容层。
- **契约追溯用稳定符号**：代码注释与提交信息引用契约时用 `AC-*` / `G<n>` / `I<n>`，避免裸章节号（如 `// §7.1`）。
- **决策确认节奏**：涉及外部契约、核心架构或高风险取舍的多个独立问题，**逐项确认**（标 `1/N`）并给出推荐；低风险关联小项打包确认。

## 2. Worktree 与工作区红线

- **隔离开发**：所有业务代码改动必须在独立 worktree 分支（`worktree-<task-slug>`）内开发验证，完成后在主副本合并回 `master` 并回收清理（确认 `git worktree list` 无残留）。仅纯文档修订（先确认 `git status` 无代码夹带）与紧急回滚可直接在主副本进行。
- **禁止项**：
  - 禁止在 worktree 内 `push`、`merge` 到主分支或改写主副本 `HEAD`。
  - 禁止多个 worktree 共用同一份 `.ai-review/` 做写入验证。
  - 禁止在 worktree 中用 `mklink /J` 等目录联接复用主副本 `node_modules`（回收 worktree 会穿透联接清空主副本）；须独立安装依赖，或删除前先解除联接。
- **临时产物**：临时脚本与输出一律放 `.tmp/`，任务结束前清空。

## 3. 验证与测试红线

- **分层验证**：日常改动执行 `npm run typecheck`、受影响包 `build`，按范围运行 `npm run test:unit`（秒级冒烟）、单文件 `node scripts/run-tests.ts tests/<file>.test.mjs` 或对应套件（`unit` / `git` / `audit` / `central` / `svn` / `deploy` / `upgrade`，`fast` = `unit,git,audit,central`，支持 `--suite a,b`）。
- **严禁擅自跑全量测试**：`node scripts/run-tests.ts`（含子代理）**必须经用户明确授权**后方可运行；需要全量回归时先汇报定向验证结果并请示，多批次改动先合回 `master` 再按需请示。
- **测试编写规范**：
  - 纯逻辑/协议/UI 优先写无外部 VCS 的 `unit` 单测；需建仓时复用 `tests/helpers.mjs` 的模板拷贝（`createGitFixture` / `createEmptyGitRepo` / `cloneEmptySvnRepo`），不手写 `git init` / `svnadmin create`。
  - 新增测试须在 `scripts/run-tests.ts` 显式归组（未登记默认归入 `git`）；单文件 >90s 时拆分并同步 `HEAVY_PRIORITY`。
- **Windows 进程开销红线**：
  - 宿主层合并 VCS 命令，避免高频短命 `git`/`svn` 子进程及非零退出探测（如 `diff --quiet`、`git hook run -h`，会触发 `PcaSvc` 持续扫描拖卡整机）；不可变提交与固定路径复用只读缓存（严禁缓存工作区脏态）。
  - 勿调高 `scripts/run-tests.ts` 的 Windows 默认并发度，勿叠加文件内并发；保留 `tests/test-env-setup.mjs` 对 `git.exe` 的直调与 `PRIORITY_BELOW_NORMAL` 优化。

## 4. 提交、推送与发布门禁

- **提交信息**：中文，格式 `type(scope): 摘要`。
- **默认只 commit 不 push**：推送及发版（改版本号、打/推标签、发 Release）须经用户明确授权。
- **推送前干净环境复核**：待推 SHA 涉及依赖/打包/CI 变更，或未在 Node.js 24 + `svn`/`svnadmin` 完成全量验证时，经用户授权后在隔离副本依次执行 `npm ci --no-audit --no-fund`、`npm run typecheck`、`npm run build`、`node scripts/run-tests.ts`。
- **主分支与标签 CI 门禁**：推送 `master` 或版本标签前，须确认已授权候选分支上对应精确 SHA 的「三平台部署与启动」（Windows / Ubuntu / macOS）作业全部通过；变基或修改产生新 SHA 后须重验。
