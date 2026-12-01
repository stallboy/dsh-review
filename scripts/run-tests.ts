/**
 * 统一并行测试运行器：
 * - 基于 Node.js 原生 node:test 编程式 run() 严格按 LPT（最长耗时文件优先）顺序调度，
 *   绕过 `node --test` CLI 强制按字母序重排导致重型文件堆积在尾部的限制；
 * - 通过 execArgv 注入 tests/test-env-setup.mjs，为每个测试 worker 进程分配独立 DSH_HOME、TMPDIR 并禁用 Git fsmonitor；
 * - 当待测集合包含多个部署测试文件时，预先一次性打包只读 central/plugin 归档供共享；
 * - 结束或收到终止信号时统一回收本次运行的整个沙箱根目录，根治系统 %TEMP% 累积残留。
 */

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run } from 'node:test';
import * as reporters from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type TestSuite = 'all' | 'fast' | 'deploy';

export interface ParsedCliArgs {
    concurrency: number | null;
    reporter: string;
    timeout: number | null;
    suite: TestSuite;
    listOnly: boolean;
    targetFiles: string[];
}

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const TESTS_DIR = path.join(ROOT, 'tests');
const SETUP_HOOK = pathToFileURL(path.join(TESTS_DIR, 'test-env-setup.mjs')).href;
const PACK_SCRIPT = path.join(ROOT, 'scripts/pack.ts');

const VALID_SUITES = new Set<string>(['all', 'fast', 'deploy']);

function isTestSuite(value: string): value is TestSuite {
    return VALID_SUITES.has(value);
}

/** 打包、安装与部署 E2E 测试集：由 `--suite deploy` 专项执行，由 `--suite fast` 排除。 */
const DEPLOY_SUITE_FILES = new Set<string>([
    'deployment.test.mjs',
    'deployment-central.test.mjs',
    'deployment-central-recovery.test.mjs',
    'package-install.test.mjs',
    'plugin-central-package.test.mjs',
    'plugin-central-package-downloadable.test.mjs',
]);

export function isDeployTestFile(file: string): boolean {
    const name = path.basename(file);
    return DEPLOY_SUITE_FILES.has(name) || /^deployment(?:-[^\\/]+)?\.test\.mjs$/.test(name);
}

/**
 * 重型测试文件优先权重（值越大越早调度）。
 * 配合 node:test 编程式 run() 保证最重文件在 t=0 即占满并发槽，彻底消除尾部空闲核干等。
 */
const HEAVY_PRIORITY = new Map<string, number>([
    ['deployment-central.test.mjs', 100],
    ['deployment-central-recovery.test.mjs', 100],
    ['deployment.test.mjs', 98],
    ['contract-approval-merge.test.mjs', 96],
    ['contract-approval-merge-guards.test.mjs', 96],
    ['phase2b-svn-shadow-git.test.mjs', 94],
    ['plugin-central-package.test.mjs', 92],
    ['plugin-central-package-downloadable.test.mjs', 92],
    ['plugin-central-connection.test.mjs', 90],
    ['plugin-central-connection-switch.test.mjs', 90],
    ['spec-workflow-closure.test.mjs', 88],
    ['spec-workflow-closure-audit.test.mjs', 88],
    ['spec-v1-gaps.test.mjs', 85],
    ['phase3-audit-tools.test.mjs', 84],
    ['contract-accept-fix-session.test.mjs', 82],
    ['audit-stage-session.test.mjs', 78],
    ['phase2a-git-merge-mode-c.test.mjs', 75],
    ['harness-review-boundaries.test.mjs', 72],
    ['central-scheduled-audit-integrity.test.mjs', 70],
    ['central-operations.test.mjs', 68],
    ['central-svn.test.mjs', 66],
    ['review-fixes-svn.test.mjs', 65],
    ['issue-workflow.test.mjs', 64],
    ['package-install.test.mjs', 62],
    ['spec-v1-batch2-regression.test.mjs', 60],
    ['audit-unified-flow.test.mjs', 58],
    ['central-audit-schedule.test.mjs', 56],
    ['plugin-central-server.test.mjs', 54],
    ['plugin-central-ui.test.mjs', 52],
    ['plugin-central-workspaces.test.mjs', 50],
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
    const cap =
        process.platform === 'win32'
            ? Math.min(10, Math.max(4, Math.floor(cpus / 2)))
            : Math.min(12, Math.max(4, cpus - 1));
    return Math.min(cap, Math.max(1, fileCount));
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
    let concurrency: number | null = null;
    let reporter = 'tap';
    let timeout: number | null = null;
    let suite = 'all';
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
                throw new Error('缺少 --suite 参数值，可选：all | fast | deploy');
            }
            suite = next;
            i += 1;
        } else if (arg.startsWith('--suite=')) {
            suite = arg.slice('--suite='.length);
        } else if (arg === '--list') {
            listOnly = true;
        } else if (!arg.startsWith('-')) {
            targetFiles.push(arg);
        }
    }

    if (!isTestSuite(suite)) {
        throw new Error(`未知测试套件 "${suite}"，可选：all | fast | deploy`);
    }

    return { concurrency, reporter, timeout, suite, listOnly, targetFiles };
}

function resolveReporter(name: string) {
    if (name === 'spec') return new reporters.spec();
    if (name === 'dot') return reporters.dot;
    if (name === 'junit') return reporters.junit;
    return reporters.tap;
}

function matchesSuite(file: string, suite: TestSuite): boolean {
    if (suite === 'fast') return !isDeployTestFile(file);
    if (suite === 'deploy') return isDeployTestFile(file);
    return true;
}

export function discoverTestFiles(targetFiles: readonly string[], suite: string = 'all'): string[] {
    if (!isTestSuite(suite)) {
        throw new Error(`未知测试套件 "${suite}"，可选：all | fast | deploy`);
    }
    if (targetFiles.length > 0) {
        return targetFiles
            .map((file) => path.resolve(ROOT, file))
            .filter((file) => matchesSuite(file, suite));
    }
    return readdirSync(TESTS_DIR)
        .filter((name) => name.endsWith('.test.mjs') && matchesSuite(name, suite))
        .sort((left, right) => {
            const diff = (HEAVY_PRIORITY.get(right) ?? 0) - (HEAVY_PRIORITY.get(left) ?? 0);
            return diff !== 0 ? diff : left.localeCompare(right);
        })
        .map((name) => path.join(TESTS_DIR, name));
}

function prebuildDeployArchives(packDir: string): void {
    const cacheDir = path.join(packDir, '.npm-cache');
    const stageRoot = path.join(packDir, '.pack-stage');
    for (const role of ['central', 'plugin'] as const) {
        const result = spawnSync(
            process.execPath,
            [
                PACK_SCRIPT,
                '--out-dir',
                packDir,
                '--cache-dir',
                cacheDir,
                '--stage-root',
                stageRoot,
                role,
            ],
            {
                cwd: ROOT,
                encoding: 'utf8',
                windowsHide: true,
                timeout: 180000,
                env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
            },
        );
        if (result.status !== 0) {
            throw new Error(`预打包 ${role} 失败：\n${result.stdout}\n${result.stderr}`);
        }
    }
}

async function main(): Promise<void> {
    let parsed: ParsedCliArgs;
    try {
        parsed = parseCliArgs(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
    const files = discoverTestFiles(parsed.targetFiles, parsed.suite);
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

    const concurrency =
        parsed.concurrency !== null &&
        Number.isInteger(parsed.concurrency) &&
        parsed.concurrency > 0
            ? Math.min(parsed.concurrency, files.length)
            : defaultConcurrency(files.length);

    const runRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-test-run-'));
    const prevRunRoot = process.env.DSH_TEST_RUN_ROOT;
    const prevPackDir = process.env.DSH_TEST_PACK_DIR;
    process.env.DSH_TEST_RUN_ROOT = runRoot;

    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    let failed = false;
    let totalTests = 0;

    try {
        const deployTests = files.filter((file) =>
            /^deployment(?:-[^\\/]+)?\.test\.mjs$/.test(path.basename(file)),
        );
        if (deployTests.length >= 2) {
            const packDir = path.join(runRoot, 'prebuilt-packs');
            await mkdir(packDir, { recursive: true });
            prebuildDeployArchives(packDir);
            process.env.DSH_TEST_PACK_DIR = packDir;
        }

        const stream = run({
            files,
            concurrency,
            isolation: 'process',
            execArgv: ['--import', SETUP_HOOK],
            signal: controller.signal,
            ...(parsed.timeout !== null && Number.isInteger(parsed.timeout) && parsed.timeout > 0
                ? { timeout: parsed.timeout }
                : {}),
        });

        stream.on('test:fail', () => {
            failed = true;
        });
        stream.on('test:pass', () => {
            totalTests += 1;
        });

        const formatted = stream.compose(resolveReporter(parsed.reporter));
        formatted.pipe(process.stdout);

        await new Promise<void>((resolve, reject) => {
            formatted.once('end', () => resolve());
            formatted.once('error', reject);
            stream.once('error', reject);
        });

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
