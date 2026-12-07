# dsh-code-review

DeepSeek Harness（DSH）代码评审插件与中央托管工作台，统一采用**中央托管架构**，遵循单一正式数据契约 `schema_version: 1`。

- **仓库即唯一评审事实源**：全部问题记录、不可变补丁账本、评论、人工处置与审查档案均保存在业务仓库的 `.ai-review/` 并随 Git / SVN 提交演进；中央服务的 SQLite 仅保存平台状态、指令事件与只读查询投影。
- **完整 Harness 自主调查**：总调度 Agent 在项目真实工作目录中委派独立子阶段自主读文件、搜索与取证，而不是由 Host 预裁代码片段做单轮问答。
- **确定性交付闭环**：人工批准或显式授权的阶段二自动修复均由 Host 基于补丁基准 `Base` 主导三方合并、在仓库根目录实跑全部 `gate_checks`，通过后将业务改动与 `review.md` 放入**单次原子提交**落回原生 VCS。

## 文档导航

| 文档 | 用途 |
| --- | --- |
| [SPEC.md](SPEC.md) | 唯一权威契约（数据模型、状态机、Host 事务、自动修复、中央协议、`I1–I20` 与 `AC-*`） |
| [SPEC_for_human.md](SPEC_for_human.md) | 面向研发与评审团队的工作流概览 |
| [docs/central-user-guide.md](docs/central-user-guide.md) | 中央工作台与插件端日常使用手册 |
| [docs/central-deployment.md](docs/central-deployment.md) | 中央服务、后台执行节点、HTTPS 与本机整合包部署运维指南 |
| [AGENTS.md](AGENTS.md) | 仓库工程协作、worktree 隔离与分层验证规范 |
| [THIRD-PARTY.md](THIRD-PARTY.md) | 第三方依赖许可说明 |

## 部署拓扑

| 运行模式 | 中央服务位置 | 执行位置（Agent / 门禁 / VCS） | 适用场景与鉴权 |
| --- | --- | --- | --- |
| **本机托管中央** | 本机 DSH 插件按需拉起的独立子进程（固定监听 `127.0.0.1`） | 本机 DSH 插件操作一个或多个本地工作副本 | 个人/单机统一工作台；通过私有 IPC 引导本机审核身份，工作台免登录，写请求校验 CSRF |
| **已有独立中央** | 团队服务器或版本机部署的独立 Node.js 24 中央服务（HTTPS + React Web） | 一台或多台开发机/版本机上的 DSH 插件节点（桌面交互节点或无头静态托管节点） | 团队多机多项目协作；用户通过账号密码 Cookie 登录 + CSRF，节点主动出站经预置凭据拉取指令（无需暴露节点入站端口） |

## 核心工作流

### 1. 阶段一：分阶段审查（Audit Repo，严守不应用原则）

- **总调度与独立子阶段**：总调度 Agent 在项目真实工作目录（cwd）的完整 Harness Agent Loop 中按序委派独立的 `scan`（初审）、`verify`（逐条独立复核，不继承初审推理/定级/修法）与 `patch`（方案生成，Mode A）子阶段。
- **多执行器优先与可配置降级**：按节点配置 `stageExecutors`（默认 `["codex", "claude"]`）优先委派外部专业执行器，按 `stageFallbackPolicy`（`on_failure` / `direct` / `never`）自动降级至本 Harness 独立子代理 `dsh-subagent` 并提供会话级熔断。
- **两阶段按需历史查阅**：严禁将历史问题或拒绝列表预注入提示词；总调度通过受租约约束的 `queryAuditHistory` 工具按需读取待跟进历史（`open` 含暂停项、`human_takeover` 含 `verification: "awaiting"`），且**严禁将历史 `accept_as_is` 拒绝理由透传给 `scan` 或 `verify`**；待独立复核成立后再查既往拒绝记录。
- **软引导 + Host 强还原**：Agent 优先在 `.ai-review/` 与 `.ai-review/.tmp/` 工作并将有效取证归档至 `evidence/`；Host 在子阶段交接与收尾前核验进程树完全停止，强制还原全部非 `.ai-review/` 改动并清空 `.ai-review/.tmp/`（不占用也不清理业务仓自带且被 VCS 忽略的根目录 `.tmp/`）。
- **审查分流与不应用**：
  - **A 类（`repair`）**：交付置信度最高的 **1–2 个**互斥完整补丁，仅做不改写业务文件的只读预检（Git `git apply --check` / SVN 影子 Git 预检或 `svn patch --dry-run`），阶段一**严禁**应用补丁验证修复效果。
  - **B 类（`confirm`）**：涉及业务取舍、重大重构或依赖前置问题时交付完整文字方案（0 补丁；受限于前置问题时声明稳定 `depends_on`，禁止生成顺序依赖补丁链）。

### 2. 可选阶段二：审查后置自动修复（`autoFix: true`）

仅当手动发起审查或配置定时审查计划时显式勾选 `autoFix: true`（默认关闭），且目标工作副本声明 `supportsAuditAutoFix` 能力时启用，与阶段一完全解耦：

1. **阶段一零侵入提交后衔接**：阶段一全部问题先按常规 `open` 原子提交落盘（若阶段一产物校验失败或 `reviewers.yml` 配置损坏则跳过阶段二）。
2. **Host 硬护栏初筛**：逐条强制校验，仅同时满足以下条件的问题进入候选池（按 `priority` + 目录 `id` 排序，受 `auto_fix_max_items` 截断）：`issue_kind == 'repair'`、**单收敛方案**（`options.length === 1`）、**零人工判断项**（`human_decisions.length === 0`）、置信度 `>= auto_fix_min_confidence`（默认 `0.9`）、未命中负向记忆窗口、归属当前审查操作者且无未解决评论、无历史门禁失败/跨轮复发/拒审包袱、门禁与提交信息合法。
3. **轻量只读 AI 复判**：单次短超时只读调用，仅挑选确属**局部、无歧义的低级疏漏**。Host 核验进程树停止以及业务工作区与 `.ai-review/` 零改动，任何超时、异常或违例一律整批安全降级为 0 条入选（不令整轮审查失败）；`manual` Runner 直接跳过。
4. **Host 确定性落地（强制禁用 Mode C）**：对入选条目逐条基于 `Base` 执行严格应用或无冲突三方合并并实跑全部 `gate_checks`：
   - 门禁全过 → 单次原子提交业务代码与 `review.md`，直接关闭为 `closed (resolution: auto_fixed, approval.mode: auto)`（不改写 `review.md.commit_message` 首行，仅在原生 VCS 提交说明中标注 `[auto-fix]` 与 `audit_id`）。
   - 遇真实合并冲突或门禁失败 → 立即停进程树、完整还原业务改动并安全退回 `open` 交由人工审阅（门禁失败永久封禁该补丁，零重试）。
5. **回写报告并交付**：整轮结束仅回写本轮 `audit.md` 的 `auto_fixes[]`（含精确原生 VCS `commit_revision`）与插件核验块，并完成远端交付。自动修复项在报告页与详情页以只读横幅完整呈现，无需再次审批。

### 3. 人工审核、权限边界与状态机

- **评论与 Mode B 提案修订**：
  - 在 `status == open` 态，**所有已认证用户**均可提交总体评论或绑定 `(option_id, patch_id, file, line, side)` 的行内评论（真实记录 `author`，支持批量提交、跨补丁锚点重定位与左/右侧上下文行）。
  - 当前共享 `owner` 可调整评论状态、触发 **Mode B** 提案修订（`ai-fix`）或新基线 `rebase`（在目标基线直接追加不可变新补丁编号，保留另一方案与全部历史，保持 `open`）。
- **Owner 归属与双轨流转**：新发现问题的初始 `owner` 统一归属本次审查的操作者身份（`actor.reviewIdentity`：手动为发起人，定时为计划绑定身份）；已有问题跨轮保留共享 `owner`。未关闭问题通过 `takeover` 支持 **Owner 主动派发给任意已登记评审用户** 与 **非 Owner 应急接管给自己**；所有共享写操作强制校验乐观锁三元组 `ConcurrencyGuard`（`expectedRevision + expectedOwner + expectedUpdatedAt`）。
- **4 个纯业务主状态与子态**：

| 主状态 | 专属子态 / 标记 | 触发方式与规则 |
| --- | --- | --- |
| `open` | `pause: null \| PauseInfo` | 初始态；`defer` 写入顶层 `pause`（可设复查日期/条件）暂停批准，须显式 `resume_review` 解除；未解决评论由批准时显式 `acknowledgeUnresolvedComments: true` 保护；门禁失败的 `(option_id, patch_id)` 记入 `repair_attempts[]` 永久封禁 |
| `human_takeover` | `verification: in_progress \| awaiting` | `human_takeover` 转交外部修复，期间可用 `add_repair_hint` 补线索；反馈 `external_completed` 进 `awaiting`，等待后续审查以代码证据独立核验（不直接关闭） |
| `rejected` | `rejection`（非空） | `accept_as_is` 拒绝修复并进入负向记忆阻止窗口（默认 30 天，规范 JSON 指纹前置拦截重复提报与审批）；可经 `resume_review` 恢复 |
| `closed` | `resolution: approved \| auto_fixed \| external_verified` | 程序批准关闭（`approved`）、阶段二自动修复关闭（`auto_fixed`）或后续审查凭独立代码证据核验关闭（`external_verified`）；对普通写只读，仅后续正常审查发现实质新代码证据时沿原记录重开（旧批准转存 `approval_history[]`） |

### 4. 人工批准、基于基准的确定性合并与原子交付

- 审核人在详情页内展开的审批面板中显式选定未封禁的 `(optionId, patchId)`、精确覆盖全部 `human_decisions`（确认或填理由放弃）并核对完整明文 `gate_checks` 后确认批准。
- **Host 主导基于 `Base` 的三方合并**：
  - **原生 Git**：从 `patches[].base_revision` 使用临时索引构造临时补丁提交并执行原生 `git merge --no-commit --no-ff`（零整仓检出、不动无关文件时间戳），最终落地为单父线性原子提交。
  - **原生 SVN**：在项目外纯元数据影子 Git（`shadowGitRoot`）执行同等三方合并，绝不向 SVN 工作副本写入 `.git`、不做全仓源码拷贝；支持通过 `reviewers.yml` 配置 `shadow_git.include_paths` 跳过美术/音频大资源目录。
- **按需 Mode C 冲突解决**：仅当人工批准产生真实合并冲突且启用 `autoFixOnFailure` 时，才唤起 **Mode C** Agent 在项目工作区解决冲突（**严禁**修改 `.ai-review/` 或执行 VCS `commit / merge / push / 切分支 / svn switch / svn update`）。Agent 输出结构化声明并经 Host 范围硬护栏核验：`equivalent` 则继续门禁；`material_change` 或仅业务路径越界则先导出新补丁、中止合并还原并返回 `FALLBACK_TO_OPEN` 重新人审。
- **实跑门禁与原子交付**：
  - 全部 `gate_checks` 通过 → 将业务代码与 `review.md` 放入**单次原子提交**（补丁文件永不删除），直接进入 `closed (approved)`（不追加成功复核 Agent）；业务提交哈希由 Host 从 VCS 历史只读派生；Git 随后由 `managed-delivery` 推送并核验远端 `delivered`，SVN 提交即远端交付。
  - 任一门禁失败 → 终止并等待整个后代进程树退出，中止合并还原业务改动、写入 `repair_attempts[]` 永久封禁该 `(option_id, patch_id)` 并返回 `REPAIR_FAILED`（业务 `status` 保持 `open`），**绝不自动调用 AI 修正**。
  - 若进程树未确认停止、还原不完整或提交/同步结果不明，持久化 `RECOVERY_REQUIRED` 并仅阻断所属项目（不连坐同节点其他正常项目）；人工确认现场清理干净后经 `recovery-clear` 解锁。

## 数据契约（`schema_version: 1`）

```text
.ai-review/
├── reviewers.yml                         # 可选：仓库级周期、自动修复门槛与 SVN 影子 Git 配置
├── YYYY-MM/
│   └── <slug>/                           # 问题目录 ID：YYYY-MM/<slug>（小写 ASCII，创建后不变）
│       ├── review.md                     # 唯一权威问题事实源（YAML Frontmatter + 6 个必填一级标题）
│       ├── 001.patch                     # 不可变、只增不删的补丁账本（完整 Unified Diff + SHA-256 + base_revision）
│       ├── 002.patch
│       └── evidence/                     # 可选：问题级归档取证材料
└── audits/
    └── <YYYYMMDD>-<HHmmss>-<slug>/       # 审查档案目录 ID（UTC 时间戳）
        ├── audit.md                      # 本轮纯索引、覆盖说明与阶段二不可变 auto_fixes[] 账本
        └── evidence/                     # 可选：本轮归档取证材料
```

- **共享快照与本地视图**：共享读取严格绑定已提交的 Git `HEAD` / SVN Base 快照；未提交本地改动仅作诊断视图（`local: true`）且禁止作为共享写入基线；损坏记录标为 `health: 'broken'` 不拖垮队列。
- **可选 `reviewers.yml` 示例**（文件缺失时全部字段使用默认值，绝不阻断手动或定时审查；历史键如 `default_owner`、`rules`、`allowed_gate_commands` 向后忽略）：

```yaml
stale_days: 14                            # UI 长期未处理提示天数（默认 14）
rejection_memory_days: 30                 # 负向记忆阻止窗口天数（默认 30）
auto_fix_min_confidence: 0.9              # 阶段二自动修复方案置信度下限 [0.5, 1]（默认 0.9）
auto_fix_max_items: 10                    # 单轮审查阶段二最大自动修复条数（默认 10）
shadow_git:                               # 仅对原生 SVN 外部影子 Git 生效
  include_paths: ["src", "scripts", "config"]
  exclude_paths: ["*.png", "*.fbx", "*.wav", "*.mp3", "*.uasset"]
```

### 只读数据校验 CLI

构建插件后，可校验任意 `review.md` 或 `audit.md`（输出 JSON；全部通过退出 `0`，校验失败退出 `1`，缺少参数退出 `2`）：

```bash
npm run --silent validate:review-data -- "<路径>/review.md" "<路径>/audit.md"
```

安装插件包后也可直接运行：

```bash
npm exec --offline -- dsh-review-validate -- "<路径>/review.md" "<路径>/audit.md"
```

## 外部接口与节点配置概览

- **中央用户 API（`/api/v1`）**：
  - 认证与用户目录：登录/会话/退出、只读评审用户列表 `GET /api/v1/users`。
  - 项目只读视图（`/api/v1/projects/:projectId/...`）：`queue`、`candidate`、`patch`、`diff`、`audits`、`audit`（单份报告回源详情）、`findings`、`reviewers`。
  - 统一项目写指令信封 `POST /api/v1/projects/:projectId/commands`（携带 `operation`、`payload`、`guard`、`idempotencyKey`）：支持 14 个规范 `operation`——`audit`、`audit-finalize`、`audit-release`、`recovery-clear`、`candidate-finalize`、`comments`、`comments-batch`、`comment-status`、`takeover`、`finding-decision`、`approve`、`ai-fix`、`rebase`、`sync`。
  - 定时审查计划：`/api/v1/projects/:projectId/audit-plans`（支持多计划、时区/频率、`auditMode`、`autoFix`、`reviewIdentity` 与 `note`）。
  - 任务管控、恢复与节点自检：任务列表与日志（`/api/v1/tasks`、`/api/v1/tasks/:commandId/logs`）、取消（`POST /api/v1/commands/:commandId/cancel`）、中断恢复（`POST /api/v1/commands/:commandId/recover`，支持 `discardUnpublishedAudit` 安全清理未提交的阶段一残留）与节点流程自检（`POST /api/v1/test`）。
- **节点协议（`/node-api/v1`）**：节点注册与能力协商（含 `supportsAuditAutoFix`、`auditSelfTest` 及双向滚动升级版本协商）、心跳、快照上报、按需回源查询、事件流回报与指令执行。
- **插件本地管理与网关**：`/dsh-code-review/connection`（中央连接、项目接入与节点执行配置）与 `/dsh-code-review/central`（同源内嵌中央工作台网关）；原纯本地 `/dsh-code-review/api` 及 `reviewers-init` 等旧端点均已废止。
- **节点本地执行配置**（严禁由中央下发任意本机路径或 shell 命令）：
  - 桌面交互节点存于 `<DSH_HOME>/dsh-code-review/connection.json`；无头静态托管节点存于 `<DSH_HOME>/dsh-code-review/managed-node.json`。
  - 支持节点级默认值与按工作副本覆盖：核心键包括 `runner`（`dsh / manual / external`）、`dshCommand`、`externalCommand`、`stageExecutors`（默认 `["codex", "claude"]`）、`stageFallbackPolicy`（默认 `on_failure`）、`shadowGitRoot`、`autoFixOnFailure`（仅控合并冲突 Mode C）、`gateTimeoutMs`（默认 `600000`）与 `syncBeforeApprove`（默认 `true`）。

## 安装、构建与部署

### 环境要求

- **Node.js 24+**（运行插件的 **DSH Host 自身运行时**同样要求 Node.js 24+）
- 待评审仓库对应的 `git` 或 `svn`（运行 SVN 自动化测试套件时还需 `svnadmin`）

### 源码构建与静态检查

```bash
npm ci
npm run typecheck          # 全仓 TypeScript 类型检查（含 scripts）
npm run check              # Biome 格式化与 Lint 门禁
npm run build              # 构建 protocol、plugin、web、server 并汇总静态资源
```

按需局部构建：`npm run build:protocol`、`npm run build:plugin`、`npm run build:central`。

### 本地开发与预览

- **本地开发链接插件**：运行 `npm run build:plugin` 后，在 DSH Plugin Manager 中安装 `packages/dsh-plugin` 的**绝对路径**（根目录 `package.json` 仅为工作区清单，不含 `dsh.bundle`）。修改 Host 后在插件管理中禁用再启用即可重载；仅改 client 刷新页面即可。
- **本地运行独立中央服务**：执行 `npm run build:central`，设置环境变量 `DSH_REVIEW_PASSWORD` 后运行 `node apps/server/dist/cli.js user-add --data-dir <数据目录> --username <用户名> --review-identity <评审身份>` 创建账号，再执行 `node apps/server/dist/cli.js serve --data-dir <数据目录> --host 127.0.0.1 --port 3081` 启动服务；前端热更新可另开终端运行 `npm run dev --workspace @dsh-review/web`（默认代理 `/api` 到 `127.0.0.1:3081`）。
- **本机插件市场预览**：运行 `npm run preview:market`（或轻量按需下载预览 `npm run preview:market -- --lightweight`），在独立 `DSH_HOME` 的 DSH 自定义插件索引中添加输出的本机 `index.json` 地址。

### 打包交付物

| 命令 | 产物（位于 `dist/`） | 适用场景 |
| --- | --- | --- |
| `npm run pack:plugin` | `dsh-code-review-<ver>.tgz` | 普通插件包（不含中央运行时），用于连接已有独立中央或无头执行节点 |
| `npm run pack:local` | `dsh-code-review-local-<ver>.tgz` | 本机整合插件包（内置中央服务与 Web 静态资源），支持单机离线启动本机中央 |
| `npm run pack:downloadable -- <HTTPS 附件目录> <HTTPS 版本文件 URL>` | `dsh-code-review-downloadable-<ver>.tgz` + `dsh-review-server-<ver>.tgz` + `dsh-review-central-version.json` | 轻量可下载版插件，首次启用本机中央时经用户确认下载并校验 SHA-256 缓存 |
| `npm run pack:central` | `dsh-review-server-<ver>.tgz` | 独立中央服务安装包（含托管 Web 静态资源），适合团队服务器长期部署 |

Windows 下也可直接运行根目录快捷脚本 `pack.cmd`（默认 `pack:local`，或传 `pack.cmd plugin`）。

### 三平台一键部署与独立启动

仓库根目录提供部署与启动分离的三平台脚本（`deploy` 负责安装/升级且保留业务数据，`start` 仅启动已部署实例）：

- **Windows**：`deploy.cmd` / `start.cmd`
- **Linux**：`deploy.sh` / `start.sh`
- **macOS**：`deploy.command` / `start.command`

支持 `--role central`（部署独立中央）与 `--role node`（部署后台静态托管节点并生成 `managed-node.json`），亦可通过 `npm run deploy -- --help` / `npm run start -- --help` 查看完整参数；HTTPS 反向代理、节点凭据、多版本机配置与数据备份恢复详见 [docs/central-deployment.md](docs/central-deployment.md)。

## 验证与测试

### 分层自动化测试

`scripts/run-tests.ts` 基于 Node.js 原生 `node:test` 实现了 LPT（长尾优先）调度、按测试进程隔离的临时目录与 `DSH_HOME` 沙箱，支持以下正交套件：

| 命令 / 套件 | 覆盖范围 |
| --- | --- |
| `npm run test:unit` | 纯内存协议、解析、不变量、UI 逻辑与静态校验（秒级冒烟） |
| `npm run test:fast` | 组合套件：`unit + git + audit + central`（不含重型 `svn / deploy / upgrade`） |
| `npm run test:git` | Git 适配、审批合并、冲突与恢复契约测试 |
| `npm run test:audit` | 审查引擎、阶段工具、后置自动修复（Git）与会话协调测试 |
| `npm run test:central` | 中央服务、鉴权、定时计划、快照与托管节点连接测试 |
| `npm run test:svn` | 依赖真实 `svn` / `svnadmin` 的影子 Git、审批与自动修复测试 |
| `npm run test:deploy` | 打包产物、离线安装、三平台部署与启动 E2E 测试 |
| `npm run test:upgrade` | 跨版本双向滚动升级矩阵（需提供上一版本包路径） |
| `npm run test:only` / `node scripts/run-tests.ts` | 全量测试套件 |

支持组合套件、单文件运行与并发控制：

```bash
node scripts/run-tests.ts --suite unit,audit
node scripts/run-tests.ts tests/audit-auto-fix-unit.test.mjs
node scripts/run-tests.ts --suite fast --concurrency=4
```

### 节点实机链路自检

中央服务与节点上线后，可在中央 Web 或通过已认证的 `POST /api/v1/test`（`{projectId, idempotencyKey}`）触发节点审查流程自检（`AC-SELF-TEST-01`）。节点会在独立临时目录中通过**与生产同源的真实总调度主代理**完整跑通 `queryAuditHistory → scan → verify → publishAuditArtifacts`、大文件末行读取、临时取证清理与 `schema_version: 1` 读写核验，并如实报告外部执行器与 `dsh-subagent` 可用性（不产生业务租约或仓库提交）。

## 目录结构

```text
apps/
├── server/                       独立中央服务（Fastify + SQLite 状态机、定时调度、查询投影与托管 Web）
└── web/                          中央 React + Vite 工作台
packages/
├── protocol/                     共享协议 DTO、校验器、筛选与跨端纯 UI 规则
└── dsh-plugin/                   DSH 评审插件与托管执行节点
    └── src/
        ├── host/                 节点执行引擎（api / approval / audit / domain / dsh / runtime / store / vcs）
        ├── managed/              托管节点配置、工作副本绑定、指令循环与远端交付核验
        ├── connection/           中央连接控制器、本机托管进程管理与同源工作台网关
        └── client/               DSH 左侧栏评审面板前端（中央连接 / 项目接入 / 内嵌工作台）
scripts/                          打包（pack.ts）、部署/启动（deploy.ts / start.ts）、市场预览与并行测试运行器
tests/                            契约、审批合并、SVN 影子 Git、自动修复、中央托管、部署与双端 UI 测试
docs/                             中央使用手册（central-user-guide.md）与部署运维说明（central-deployment.md）
deploy.* / start.* / pack.cmd     三平台一键部署/启动与 Windows 快捷打包脚本
SPEC.md / SPEC_for_human.md       权威契约规范与团队说明
AGENTS.md                         仓库工程与协作规范
```
