/**
 * 统一并行测试运行器：
 * - 基于 Node.js 原生 node:test 编程式 run() 严格按 LPT（最长耗时文件优先）顺序调度，
 *   绕过 `node --test` CLI 强制按字母序重排导致重型文件堆积在尾部的限制；
 * - 支持按职责分层的正交套件（unit / git / audit / central / svn / deploy / upgrade）及逗号组合，
 *   并提供 `fast`（排除 svn/deploy/upgrade）与 `all` 快捷别名；
 * - 通过 execArgv 注入 tests/test-env-setup.mjs，为每个测试 worker 进程分配独立 DSH_HOME、TMPDIR 并禁用 Git fsmonitor；
 * - 当待测集合包含多个部署/打包测试文件时，并发预打包只读 central/plugin 归档供复用；
 * - 结束或收到终止信号时统一回收本次运行的整个沙箱根目录，并向 stderr 输出最慢文件耗时摘要。
 */

import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run } from 'node:test';
import * as reporters from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type PrimaryTestSuite = 'unit' | 'git' | 'audit' | 'central' | 'svn' | 'deploy' | 'upgrade';

export type TestSuite = 'all' | 'fast' | PrimaryTestSuite;

export interface ParsedCliArgs {
    concurrency: number | null;
    reporter: string;
    timeout: number | null;
    suite: string;
    suites: TestSuite[];
    listOnly: boolean;
    targetFiles: string[];
}

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const TESTS_DIR = path.join(ROOT, 'tests');
const SETUP_HOOK = pathToFileURL(path.join(TESTS_DIR, 'test-env-setup.mjs')).href;
const PACK_SCRIPT = path.join(ROOT, 'scripts/pack.ts');

export const PRIMARY_SUITES: readonly PrimaryTestSuite[] = [
    'unit',
    'git',
    'audit',
    'central',
    'svn',
    'deploy',
    'upgrade',
];

const VALID_SUITES = new Set<string>(['all', 'fast', ...PRIMARY_SUITES]);

function isTestSuite(value: string): value is TestSuite {
    return VALID_SUITES.has(value);
}

/** 跨版本滚动升级矩阵（需外部传入上一版本包路径，默认仅由 --suite upgrade 或显式环境变量启用）。 */
const UPGRADE_SUITE_FILES = new Set<string>(['central-rolling-upgrade.test.mjs']);

/** 打包、安装与部署 E2E 测试集：由 `--suite deploy` 专项执行。 */
const DEPLOY_SUITE_FILES = new Set<string>([
    'deployment.test.mjs',
    'deployment-central.test.mjs',
    'deployment-central-public.test.mjs',
    'deployment-central-recovery.test.mjs',
    'package-install.test.mjs',
    'plugin-central-package.test.mjs',
    'plugin-central-package-downloadable.test.mjs',
]);

/** 依赖真实 svn / svnadmin 子进程的重型测试集：由 `--suite svn` 专项执行，`--suite fast` 默认排除。 */
const SVN_SUITE_FILES = new Set<string>([
    'audit-auto-fix-svn.test.mjs',
    'audit-unified-flow.test.mjs',
    'central-svn.test.mjs',
    'contract-accept-fix-session.test.mjs',
    'contract-approval-merge-guards.test.mjs',
    'contract-approval-merge.test.mjs',
    'contract-svn-approval-conflict.test.mjs',
    'contract-vcs-derived.test.mjs',
    'harness-review-boundaries.test.mjs',
    'issue-workflow.test.mjs',
    'p1-central-selftest.test.mjs',
    'p1-svn-approval.test.mjs',
    'p1-svn-approval-recovery.test.mjs',
    'phase2b-svn-shadow-git.test.mjs',
    'review-fixes-svn.test.mjs',
    'spec-workflow-closure.test.mjs',
    'vcs.test.mjs',
]);

/** 纯内存协议、解析、不变量、UI 逻辑与静态校验测试集：秒级反馈。 */
const UNIT_SUITE_FILES = new Set<string>([
    'audit-auto-fix-unit.test.mjs',
    'audit-direct-prompt.test.mjs',
    'audit-five-stage-unit.test.mjs',
    'audit-lifecycle.test.mjs',
    'audit-session-idle.test.mjs',
    'central-diff-ui.test.mjs',
    'central-protocol.test.mjs',
    'central-web.test.mjs',
    'mode-b-ledger-unit.test.mjs',
    'gate-precheck-observability.test.mjs',
    'client-bundle.test.mjs',
    'contract-lock.test.mjs',
    'contract-p1.test.mjs',
    'human-judgment.test.mjs',
    'issue-review.test.mjs',
    'p2-dual-ui.test.mjs',
    'package-boundaries.test.mjs',
    'patch.test.mjs',
    'phase5b-repo-hygiene.test.mjs',
    'plugin-central-ui.test.mjs',
    'review-data-validation.test.mjs',
    'review-fixes-web.test.mjs',
    'run-tests-runner.test.mjs',
    'task-tiered-logs.test.mjs',
    'win32-job-host.test.mjs',
]);

/** 审查引擎、阶段工具、流水线与会话协调测试集（不含已归入 svn/unit 的文件）。 */
const AUDIT_SUITE_FILES = new Set<string>([
    'audit-api.test.mjs',
    'audit-auto-fix-git.test.mjs',
    'audit-core.test.mjs',
    'audit-modes-and-batch-patch.test.mjs',
    'audit-pipeline-hardening.test.mjs',
    'audit-stage-session.test.mjs',
    'contract-audit-finalize.test.mjs',
    'p2-host-audit-modeb.test.mjs',
    'phase3-audit-tools.test.mjs',
    'session.test.mjs',
    'spec-workflow-closure-audit.test.mjs',
]);

/** 中央服务、定时调度与插件连接/网关/工作区管理测试集（不含已归入 svn/deploy/upgrade/unit 的文件）。 */
const CENTRAL_SUITE_FILES = new Set<string>([
    'audit-auto-fix-central.test.mjs',
    'central-audit-schedule.test.mjs',
    'central-audit-self-test.test.mjs',
    'central-commands.test.mjs',
    'central-database-migration.test.mjs',
    'central-delivery.test.mjs',
    'central-node.test.mjs',
    'central-operations.test.mjs',
    'central-review.test.mjs',
    'central-scheduled-audit-integrity.test.mjs',
    'central-scheduled-audit-node.test.mjs',
    'central-server.test.mjs',
    'central-snapshots.test.mjs',
    'p2-central-connection.test.mjs',
    'phase4-central-ui.test.mjs',
    'plugin-central-connection-local.test.mjs',
    'plugin-central-connection-switch.test.mjs',
    'plugin-central-connection.test.mjs',
    'plugin-central-gateway.test.mjs',
    'plugin-central-host.test.mjs',
    'plugin-central-lifecycle.test.mjs',
    'plugin-central-lock.test.mjs',
    'plugin-central-server.test.mjs',
    'plugin-central-workspaces.test.mjs',
    'review-fixes-central.test.mjs',
    'review-fixes-node.test.mjs',
]);

export function isDeployTestFile(file: string): boolean {
    const name = path.basename(file);
    return DEPLOY_SUITE_FILES.has(name) || /^deployment(?:-[^\\/]+)?\.test\.mjs$/.test(name);
}

/** 将任意测试文件精确划分到唯一主套件；未显式列出的新文件默认归入 `git`，避免被静默遗漏。 */
export function classifyTestFile(file: string): PrimaryTestSuite {
    const name = path.basename(file);
    if (UPGRADE_SUITE_FILES.has(name)) return 'upgrade';
    if (isDeployTestFile(name)) return 'deploy';
    if (SVN_SUITE_FILES.has(name)) return 'svn';
    if (UNIT_SUITE_FILES.has(name)) return 'unit';
    if (AUDIT_SUITE_FILES.has(name)) return 'audit';
    if (CENTRAL_SUITE_FILES.has(name)) return 'central';
    return 'git';
}

/**
 * 重型测试文件优先权重（值越大越早调度）。
 * 配合 node:test 编程式 run() 保证最重文件在 t=0 即占满并发槽，彻底消除尾部空闲核干等。
 */
const HEAVY_PRIORITY = new Map<string, number>([
    ['spec-v1-gaps-mode-c.test.mjs', 114],
    ['spec-v1-gaps.test.mjs', 112],
    ['contract-approval-merge.test.mjs', 111],
    ['phase2b-svn-shadow-git.test.mjs', 110],
    ['p1-svn-approval.test.mjs', 109],
    ['p1-svn-approval-recovery.test.mjs', 108],
    ['phase3-audit-tools.test.mjs', 106],
    ['deployment-central-recovery.test.mjs', 105],
    ['plugin-central-package.test.mjs', 104],
    ['deployment-central.test.mjs', 103],
    ['deployment-central-public.test.mjs', 102],
    ['spec-workflow-closure.test.mjs', 101],
    ['central-scheduled-audit-integrity.test.mjs', 100],
    ['phase2a-git-merge-mode-c.test.mjs', 99],
    ['contract-approve-guard.test.mjs', 98],
    ['audit-unified-flow.test.mjs', 97],
    ['spec-workflow-closure-audit.test.mjs', 96],
    ['plugin-central-connection-local.test.mjs', 95],
    ['package-install.test.mjs', 94],
    ['plugin-central-package-downloadable.test.mjs', 93],
    ['harness-review-boundaries.test.mjs', 92],
    ['deployment.test.mjs', 91],
    ['central-scheduled-audit-node.test.mjs', 90],
    ['central-operations.test.mjs', 89],
    ['p2-host-audit-modeb.test.mjs', 88],
    ['audit-pipeline-hardening.test.mjs', 86],
    ['review-fixes-svn.test.mjs', 85],
    ['p1-safety-recovery.test.mjs', 84],
    ['contract-approval-merge-guards.test.mjs', 82],
    ['phase4-central-ui.test.mjs', 80],
    ['plugin-central-connection-switch.test.mjs', 78],
    ['contract-accept-fix-session.test.mjs', 76],
    ['central-audit-schedule.test.mjs', 74],
    ['plugin-central-connection.test.mjs', 72],
    ['p2-vcs-approval.test.mjs', 70],
    ['audit-modes-and-batch-patch.test.mjs', 69],
    ['audit-stage-session.test.mjs', 68],
    ['p1-central-selftest.test.mjs', 67],
    ['central-audit-self-test.test.mjs', 66],
    ['central-svn.test.mjs', 63],
    ['issue-workflow.test.mjs', 62],
    ['spec-v1-batch2-regression.test.mjs', 60],
    ['central-commands.test.mjs', 59],
    ['plugin-central-server.test.mjs', 56],
    ['plugin-central-workspaces.test.mjs', 54],
    ['phase1-core-safety.test.mjs', 52],
]);

function defaultConcurrency(fileCount: number): number {
    const envValue = Number.parseInt(process.env.TEST_CONCURRENCY ?? '', 10);
    if (Number.isInteger(envValue) && envValue > 0) {
        return Math.min(envValue, Math.max(1, fileCount));
    }
    const cpus =
        typeof os.availableParallelism === 'function'
            ? os.availableParallelism()
            : os.cpus().length;
    // Windows 下过高的并发子进程突发会触发 PcaSvc / Defender 扫描争抢并拖慢整机交互，默认控制为温和并发度（可用 --concurrency / TEST_CONCURRENCY 覆写）
    const cap =
        process.platform === 'win32'
            ? Math.min(6, Math.max(4, Math.floor(cpus / 3)))
            : Math.min(12, Math.max(4, cpus - 1));
    return Math.min(cap, Math.max(1, fileCount));
}

export const MAX_DEPLOY_CONCURRENCY = 2;

export interface ExecutionPhase {
    label: 'main' | 'deploy';
    files: string[];
    concurrency: number;
}

export function resolveDeployConcurrencyCap(
    envValue = process.env.DSH_TEST_DEPLOY_CONCURRENCY,
): number {
    const parsed = Number.parseInt(envValue ?? '', 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
    return MAX_DEPLOY_CONCURRENCY;
}

/**
 * 在不调高 Windows 总并发度的前提下，为包含 `npm ci/install` 重磁盘 I/O 的 `deploy` 套件提供独立并发上限（默认 ≤ 2）：
 * - 纯非 deploy 文件：单阶段按 `baseConcurrency` 运行；
 * - 纯 deploy 文件：单阶段按 `Math.min(baseConcurrency, deployCap)` 运行（若显式传入 `--concurrency` 则尊重用户指定）；
 * - 混合套件（如 `all`）：拆为 `main` 与 `deploy` 两阶段顺序执行，避免多个 `npm install` 与大量 git/svn 仓库测试并发争抢 NTFS I/O 触发超时。
 */
export function resolveExecutionPhases(
    files: readonly string[],
    baseConcurrency: number,
    options?: {
        explicitConcurrency?: boolean;
        deployCap?: number;
    },
): ExecutionPhase[] {
    const deployFiles = files.filter((file) => isDeployTestFile(file));
    const nonDeployFiles = files.filter((file) => !isDeployTestFile(file));
    const deployCap = Math.max(1, options?.deployCap ?? resolveDeployConcurrencyCap());
    const effectiveDeployConcurrency = options?.explicitConcurrency
        ? Math.min(baseConcurrency, deployFiles.length)
        : Math.min(baseConcurrency, deployCap, deployFiles.length);

    if (deployFiles.length === 0) {
        return nonDeployFiles.length > 0
            ? [
                  {
                      label: 'main',
                      files: nonDeployFiles,
                      concurrency: Math.min(baseConcurrency, nonDeployFiles.length),
                  },
              ]
            : [];
    }
    if (nonDeployFiles.length === 0) {
        return [
            {
                label: 'deploy',
                files: deployFiles,
                concurrency: effectiveDeployConcurrency,
            },
        ];
    }
    return [
        {
            label: 'main',
            files: nonDeployFiles,
            concurrency: Math.min(baseConcurrency, nonDeployFiles.length),
        },
        {
            label: 'deploy',
            files: deployFiles,
            concurrency: effectiveDeployConcurrency,
        },
    ];
}

function defaultInnerConcurrency(fileCount: number): number {
    const envValue = Number.parseInt(process.env.DSH_TEST_INNER_CONCURRENCY ?? '', 10);
    if (Number.isInteger(envValue) && envValue > 0) return envValue;
    // 多文件外层并行已占满 Windows 进程/NTFS 吞吐，仅在少量定向文件时启用文件内并发避免过度争抢
    if (fileCount <= 2) return 3;
    if (fileCount <= 4) return 2;
    return 1;
}

function parseSuiteSpec(raw: string): TestSuite[] {
    const tokens = raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    if (tokens.length === 0) {
        throw new Error(
            '缺少 --suite 参数值，可选：all | fast | unit | git | audit | central | svn | deploy | upgrade（支持逗号组合）',
        );
    }
    const parsed: TestSuite[] = [];
    for (const token of tokens) {
        if (!isTestSuite(token)) {
            throw new Error(
                `未知测试套件 "${token}"，可选：all | fast | unit | git | audit | central | svn | deploy | upgrade`,
            );
        }
        if (!parsed.includes(token)) parsed.push(token);
    }
    return parsed;
}

function expandSuites(suites: readonly TestSuite[]): Set<PrimaryTestSuite> {
    const expanded = new Set<PrimaryTestSuite>();
    const hasPreviousPackages = Boolean(
        process.env.DSH_PREVIOUS_CENTRAL_PACKAGE?.trim() ||
            process.env.DSH_PREVIOUS_NODE_PACKAGE?.trim(),
    );
    for (const suite of suites) {
        if (suite === 'all') {
            for (const primary of ['unit', 'git', 'audit', 'central', 'svn', 'deploy'] as const) {
                expanded.add(primary);
            }
            if (hasPreviousPackages) expanded.add('upgrade');
        } else if (suite === 'fast') {
            for (const primary of ['unit', 'git', 'audit', 'central'] as const) {
                expanded.add(primary);
            }
        } else {
            expanded.add(suite);
        }
    }
    return expanded;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
    let concurrency: number | null = null;
    let reporter = 'tap';
    let timeout: number | null = null;
    let suiteRaw = 'all';
    let listOnly = false;
    const targetFiles: string[] = [];

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === undefined) continue;
        const next = argv[i + 1];
        if (arg === '--concurrency' && next) {
            concurrency = Number.parseInt(next, 10);
            i += 1;
        } else if (arg.startsWith('--concurrency=')) {
            concurrency = Number.parseInt(arg.slice('--concurrency='.length), 10);
        } else if (arg.startsWith('--test-concurrency=')) {
            concurrency = Number.parseInt(arg.slice('--test-concurrency='.length), 10);
        } else if (arg === '--reporter' && next) {
            reporter = next;
            i += 1;
        } else if (arg.startsWith('--reporter=')) {
            reporter = arg.slice('--reporter='.length);
        } else if (arg.startsWith('--test-reporter=')) {
            reporter = arg.slice('--test-reporter='.length);
        } else if (arg === '--timeout' && next) {
            timeout = Number.parseInt(next, 10);
            i += 1;
        } else if (arg.startsWith('--timeout=')) {
            timeout = Number.parseInt(arg.slice('--timeout='.length), 10);
        } else if (arg.startsWith('--test-timeout=')) {
            timeout = Number.parseInt(arg.slice('--test-timeout='.length), 10);
        } else if (arg === '--suite') {
            if (!next) {
                throw new Error(
                    '缺少 --suite 参数值，可选：all | fast | unit | git | audit | central | svn | deploy | upgrade',
                );
            }
            suiteRaw = next;
            i += 1;
        } else if (arg.startsWith('--suite=')) {
            suiteRaw = arg.slice('--suite='.length);
        } else if (arg === '--list') {
            listOnly = true;
        } else if (!arg.startsWith('-')) {
            targetFiles.push(arg);
        }
    }

    const suites = parseSuiteSpec(suiteRaw);
    return {
        concurrency,
        reporter,
        timeout,
        suite: suites.join(','),
        suites,
        listOnly,
        targetFiles,
    };
}

function resolveReporter(name: string) {
    if (name === 'spec') return new reporters.spec();
    if (name === 'dot') return reporters.dot;
    if (name === 'junit') return reporters.junit;
    return reporters.tap;
}

export function discoverTestFiles(
    targetFiles: readonly string[],
    suite: string | readonly TestSuite[] = 'all',
): string[] {
    const parsedSuites = typeof suite === 'string' ? parseSuiteSpec(suite) : [...suite];
    const allowedPrimary = expandSuites(parsedSuites);

    if (targetFiles.length > 0) {
        const isExplicitDefaultAll = parsedSuites.length === 1 && parsedSuites[0] === 'all';
        return targetFiles
            .map((file) => path.resolve(ROOT, file))
            .filter((file) => isExplicitDefaultAll || allowedPrimary.has(classifyTestFile(file)));
    }
    return readdirSync(TESTS_DIR)
        .filter((name) => name.endsWith('.test.mjs') && allowedPrimary.has(classifyTestFile(name)))
        .sort((left, right) => {
            const diff = (HEAVY_PRIORITY.get(right) ?? 0) - (HEAVY_PRIORITY.get(left) ?? 0);
            return diff !== 0 ? diff : left.localeCompare(right);
        })
        .map((name) => path.join(TESTS_DIR, name));
}

const FIXTURE_GIT_CONFIG_BLOCK =
    '\n[user]\n\tname = audit-test\n\temail = audit-test@example.com\n[core]\n\tautocrlf = false\n\tfsmonitor = false\n';

function runToolAsync(command: string, args: readonly string[], cwd: string): Promise<boolean> {
    return new Promise((resolve) => {
        const child = spawn(command, args, {
            cwd,
            windowsHide: true,
            stdio: 'ignore',
            env: {
                ...process.env,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_TERMINAL_PROMPT: '0',
                GIT_AUTHOR_NAME: 'audit-test',
                GIT_AUTHOR_EMAIL: 'audit-test@example.com',
                GIT_COMMITTER_NAME: 'audit-test',
                GIT_COMMITTER_EMAIL: 'audit-test@example.com',
            },
        });
        child.once('error', () => resolve(false));
        child.once('close', (code) => resolve(code === 0));
    });
}

/** 在测试主进程预先并发生成只读 Git/SVN 基础模板，避免数十个 worker 进程各自重复初始化模板仓库。 */
async function prepareSharedTemplates(
    runRoot: string,
    files: readonly string[],
): Promise<{
    gitFixture?: string;
    gitEmpty?: string;
    svnEmpty?: string;
}> {
    if (files.length < 2) return {};
    const suites = new Set(files.map((file) => classifyTestFile(file)));
    const needsGitFixture = [...suites].some((suite) => suite !== 'unit');
    const needsGitEmpty = suites.has('git') || suites.has('audit') || suites.has('svn');
    const needsSvnEmpty = suites.has('svn');
    if (!needsGitFixture && !needsGitEmpty && !needsSvnEmpty) return {};

    const tplRoot = path.join(runRoot, 'templates');
    await mkdir(tplRoot, { recursive: true });
    const out: { gitFixture?: string; gitEmpty?: string; svnEmpty?: string } = {};

    const tasks: Promise<void>[] = [];
    if (needsGitFixture) {
        tasks.push(
            (async () => {
                const dir = path.join(tplRoot, 'git-fixture');
                await mkdir(path.join(dir, 'src'), { recursive: true });
                await writeFile(
                    path.join(dir, 'src', 'math.js'),
                    'export const add = (a, b) => a - b;\n',
                    'utf8',
                );
                await writeFile(
                    path.join(dir, 'package.json'),
                    `${JSON.stringify({ name: 'audit-fixture', private: true, type: 'module' }, null, 2)}\n`,
                    'utf8',
                );
                if (!(await runToolAsync('git', ['init', '-q'], dir))) return;
                await appendFile(
                    path.join(dir, '.git', 'config'),
                    FIXTURE_GIT_CONFIG_BLOCK,
                    'utf8',
                );
                if (!(await runToolAsync('git', ['add', '-A'], dir))) return;
                if (!(await runToolAsync('git', ['commit', '-q', '-m', 'baseline'], dir))) return;
                out.gitFixture = dir;
            })(),
        );
    }
    if (needsGitEmpty) {
        tasks.push(
            (async () => {
                const dir = path.join(tplRoot, 'git-empty');
                await mkdir(dir, { recursive: true });
                if (!(await runToolAsync('git', ['init', '-q'], dir))) return;
                await appendFile(
                    path.join(dir, '.git', 'config'),
                    FIXTURE_GIT_CONFIG_BLOCK,
                    'utf8',
                );
                out.gitEmpty = dir;
            })(),
        );
    }
    if (needsSvnEmpty) {
        tasks.push(
            (async () => {
                const dir = path.join(tplRoot, 'svn-empty');
                const repoDir = path.join(dir, 'repo');
                await mkdir(dir, { recursive: true });
                if (
                    (await runToolAsync('svnadmin', ['create', repoDir], dir)) &&
                    existsSync(repoDir)
                ) {
                    out.svnEmpty = repoDir;
                }
            })(),
        );
    }
    await Promise.all(tasks);
    return out;
}

const DEFAULT_PREPACK_RELEASE_BASE = 'https://example.test/releases/download/v0.1.0';
const DEFAULT_PREPACK_RELEASE_VERSION =
    'https://example.test/releases/latest/download/dsh-review-central-version.json';

function prebuildDeployArchives(packDir: string): Promise<void> {
    const cacheDir = path.join(packDir, '.npm-cache-all');
    const stageRoot = path.join(packDir, '.pack-stage-all');
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            [
                PACK_SCRIPT,
                '--out-dir',
                packDir,
                '--cache-dir',
                cacheDir,
                '--stage-root',
                stageRoot,
                '--release-base',
                DEFAULT_PREPACK_RELEASE_BASE,
                '--release-version',
                DEFAULT_PREPACK_RELEASE_VERSION,
                'all',
            ],
            {
                cwd: ROOT,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
            },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`预打包全部产物超时：\n${stdout}\n${stderr}`));
        }, 180_000);
        child.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.once('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else
                reject(
                    new Error(`预打包全部产物失败（exit ${String(code)}）：\n${stdout}\n${stderr}`),
                );
        });
    });
}

async function main(): Promise<void> {
    let parsed: ParsedCliArgs;
    try {
        parsed = parseCliArgs(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
    const files = discoverTestFiles(parsed.targetFiles, parsed.suites);
    if (files.length === 0) {
        console.error('未发现可执行的测试文件。');
        process.exit(1);
    }

    if (parsed.listOnly) {
        for (const file of files) {
            console.log(path.relative(ROOT, file).replace(/\\/g, '/'));
        }
        return;
    }

    // 在 Windows 下将测试主进程（及所有继承该优先级的 worker / git / svn 子进程）设为低于正常优先级，避免抢占桌面交互
    if (process.platform === 'win32') {
        try {
            os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
            // 忽略无权限环境
        }
    }

    const hasExplicitConcurrency =
        parsed.concurrency !== null &&
        Number.isInteger(parsed.concurrency) &&
        parsed.concurrency > 0;
    const concurrency = hasExplicitConcurrency
        ? Math.min(parsed.concurrency as number, files.length)
        : defaultConcurrency(files.length);
    const phases = resolveExecutionPhases(files, concurrency, {
        explicitConcurrency: hasExplicitConcurrency,
    });

    const runRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-test-run-'));
    const prevRunRoot = process.env.DSH_TEST_RUN_ROOT;
    const prevPackDir = process.env.DSH_TEST_PACK_DIR;
    const prevInnerConcurrency = process.env.DSH_TEST_INNER_CONCURRENCY;
    const prevGitFixtureTpl = process.env.DSH_TEST_GIT_FIXTURE_TPL;
    const prevGitEmptyTpl = process.env.DSH_TEST_GIT_EMPTY_TPL;
    const prevSvnEmptyTpl = process.env.DSH_TEST_SVN_EMPTY_TPL;
    process.env.DSH_TEST_RUN_ROOT = runRoot;
    if (!prevInnerConcurrency) {
        process.env.DSH_TEST_INNER_CONCURRENCY = String(defaultInnerConcurrency(files.length));
    }
    const templates = await prepareSharedTemplates(runRoot, files);
    if (templates.gitFixture) process.env.DSH_TEST_GIT_FIXTURE_TPL = templates.gitFixture;
    if (templates.gitEmpty) process.env.DSH_TEST_GIT_EMPTY_TPL = templates.gitEmpty;
    if (templates.svnEmpty) process.env.DSH_TEST_SVN_EMPTY_TPL = templates.svnEmpty;

    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    let failed = false;
    let totalTests = 0;
    const startedAt = Date.now();
    let prepackMs = 0;
    const fileDurations = new Map<string, number>();

    try {
        const recordTiming = (event: {
            file?: string;
            nesting?: number;
            details?: { duration_ms?: number };
        }): void => {
            if (!event.file || event.nesting !== 0) return;
            const duration = event.details?.duration_ms;
            if (typeof duration !== 'number' || !Number.isFinite(duration)) return;
            const key = path.basename(event.file);
            fileDurations.set(key, (fileDurations.get(key) ?? 0) + duration);
        };

        const deployPhase = phases.find((phase) => phase.label === 'deploy');
        const shouldPrepack = Boolean(deployPhase && deployPhase.files.length >= 2);
        const prepackDir = path.join(runRoot, 'prebuilt-packs');
        let prepackPromise: Promise<void> | null = null;
        let prepackStartedAt = 0;

        const startPrepackIfNeeded = (): void => {
            if (!shouldPrepack || prepackPromise || controller.signal.aborted) return;
            prepackStartedAt = Date.now();
            prepackPromise = mkdir(prepackDir, { recursive: true })
                .then(() => prebuildDeployArchives(prepackDir))
                .then(() => {
                    prepackMs = Date.now() - prepackStartedAt;
                });
            // 防止在 main 阶段提前失败时产生未处理的 rejection
            prepackPromise.catch(() => undefined);
        };

        for (const phase of phases) {
            if (controller.signal.aborted) break;
            if (phase.label === 'deploy' && shouldPrepack) {
                startPrepackIfNeeded();
                await prepackPromise;
                process.env.DSH_TEST_PACK_DIR = prepackDir;
            }

            const stream = run({
                files: phase.files,
                concurrency: phase.concurrency,
                isolation: 'process',
                execArgv: ['--import', SETUP_HOOK],
                signal: controller.signal,
                ...(parsed.timeout !== null &&
                Number.isInteger(parsed.timeout) &&
                parsed.timeout > 0
                    ? { timeout: parsed.timeout }
                    : {}),
            });

            const completedPhaseFiles = new Set<string>();
            const trackPhaseFileDone = (event: { file?: string; nesting?: number }): void => {
                if (!event.file || event.nesting !== 0) return;
                completedPhaseFiles.add(event.file);
                // 混合运行且 main 阶段尾部空出 >=2 个并发槽位时，在不突破 Windows 并发上限的前提下提前启动单进程预打包
                if (
                    phase.label === 'main' &&
                    shouldPrepack &&
                    !prepackPromise &&
                    phase.files.length - completedPhaseFiles.size <=
                        Math.max(1, phase.concurrency - 2)
                ) {
                    startPrepackIfNeeded();
                }
            };

            stream.on('test:fail', (event) => {
                failed = true;
                recordTiming(event);
                trackPhaseFileDone(event);
            });
            stream.on('test:pass', (event) => {
                totalTests += 1;
                recordTiming(event);
                trackPhaseFileDone(event);
            });

            const formatted = stream.compose(resolveReporter(parsed.reporter));
            formatted.pipe(process.stdout, { end: false });

            await new Promise<void>((resolve, reject) => {
                formatted.once('end', () => resolve());
                formatted.once('error', reject);
                stream.once('error', reject);
            });
        }

        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
        if (files.length >= 4) {
            const topSlow = [...fileDurations.entries()]
                .sort((left, right) => right[1] - left[1])
                .slice(0, 10);
            const prepackNote = prepackMs > 0 ? `, prepack=${(prepackMs / 1000).toFixed(1)}s` : '';
            const phaseNote =
                phases.length > 1
                    ? `, phases=${phases.map((p) => `${p.label}:${String(p.concurrency)}`).join('+')}`
                    : '';
            console.error(
                `\n[run-tests] suite=${parsed.suite}, files=${String(files.length)}, concurrency=${String(concurrency)}${phaseNote}, inner=${process.env.DSH_TEST_INNER_CONCURRENCY ?? '1'}, elapsed=${elapsedSec}s${prepackNote}`,
            );
            if (topSlow.length > 0) {
                console.error(
                    '[run-tests] slowest files:\n' +
                        topSlow
                            .map(
                                ([name, ms]) => `  - ${name.padEnd(44)} ${(ms / 1000).toFixed(2)}s`,
                            )
                            .join('\n'),
                );
            }
        }

        if (failed || controller.signal.aborted || totalTests === 0) {
            process.exitCode = 1;
        }
    } finally {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        if (prevRunRoot === undefined) delete process.env.DSH_TEST_RUN_ROOT;
        else process.env.DSH_TEST_RUN_ROOT = prevRunRoot;
        if (prevPackDir === undefined) delete process.env.DSH_TEST_PACK_DIR;
        else process.env.DSH_TEST_PACK_DIR = prevPackDir;
        if (prevInnerConcurrency === undefined) delete process.env.DSH_TEST_INNER_CONCURRENCY;
        else process.env.DSH_TEST_INNER_CONCURRENCY = prevInnerConcurrency;
        if (prevGitFixtureTpl === undefined) delete process.env.DSH_TEST_GIT_FIXTURE_TPL;
        else process.env.DSH_TEST_GIT_FIXTURE_TPL = prevGitFixtureTpl;
        if (prevGitEmptyTpl === undefined) delete process.env.DSH_TEST_GIT_EMPTY_TPL;
        else process.env.DSH_TEST_GIT_EMPTY_TPL = prevGitEmptyTpl;
        if (prevSvnEmptyTpl === undefined) delete process.env.DSH_TEST_SVN_EMPTY_TPL;
        else process.env.DSH_TEST_SVN_EMPTY_TPL = prevSvnEmptyTpl;
        await rm(runRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(
            () => undefined,
        );
    }
}

const IS_DIRECT_RUN =
    typeof process.argv[1] === 'string' &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_DIRECT_RUN) {
    await main();
}
