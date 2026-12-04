import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { appendFile, chmod, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 批量测试临时仓库时，fsmonitor 守护进程会累积并让 git add 卡在 IPC。
// 用可继承的 GIT_CONFIG_* 禁用它，使测试与被测插件启动的 Git 子进程都生效。
function ensureFsmonitorDisabled() {
    const existingCount = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10);
    const count = Number.isInteger(existingCount) && existingCount > 0 ? existingCount : 0;
    for (let i = 0; i < count; i += 1) {
        if ((process.env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase() === 'core.fsmonitor') {
            process.env[`GIT_CONFIG_VALUE_${i}`] = 'false';
            return;
        }
    }
    process.env.GIT_CONFIG_COUNT = String(count + 1);
    process.env[`GIT_CONFIG_KEY_${count}`] = 'core.fsmonitor';
    process.env[`GIT_CONFIG_VALUE_${count}`] = 'false';
}

ensureFsmonitorDisabled();

const trackedTempDirs = new Set();

function trackTempDir(dir) {
    trackedTempDirs.add(dir);
    return dir;
}

// 进程退出兜底回收，避免单跑任意测试文件且未显式 t.after(rm) 时向系统 %TEMP% 持续泄漏目录。
process.on('exit', () => {
    for (const dir of trackedTempDirs) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            // 忽略退出阶段瞬态占用
        }
    }
});

// 若未由统一运行器注入隔离 DSH_HOME，则按进程自动分配临时 DSH_HOME，
// 避免直接运行原生 `node --test tests/*.test.mjs` 时跨进程竞态写入真实 ~/.dsh/dsh-code-review/*。
if (!process.env.DSH_HOME) {
    const isolatedHome = mkdtempSync(path.join(os.tmpdir(), 'dsh-test-home-'));
    trackTempDir(isolatedHome);
    process.env.DSH_HOME = isolatedHome;
}

const fixturesDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureGitName = 'audit-test';
const fixtureGitEmail = 'audit-test@example.com';

/**
 * 读取统一测试运行器注入的文件内并发度（未设置时默认 2），
 * 允许重型测试文件在独立临时目录的前提下并发执行独立用例，避免过度抢占系统 I/O。
 */
export function testConcurrency(cap = 4) {
    const raw = Number.parseInt(process.env.DSH_TEST_INNER_CONCURRENCY ?? '', 10);
    const resolved = Number.isInteger(raw) && raw > 0 ? raw : 2;
    return Math.max(1, Math.min(cap, resolved));
}

export function runCommand(command, args, cwd, input) {
    const result = spawnSync(command, args, {
        cwd,
        encoding: 'utf8',
        input,
        windowsHide: true,
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: fixtureGitName,
            GIT_AUTHOR_EMAIL: fixtureGitEmail,
            GIT_COMMITTER_NAME: fixtureGitName,
            GIT_COMMITTER_EMAIL: fixtureGitEmail,
        },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error(
            `${command} ${args.join(' ')} 失败（exit ${String(result.status)}）：\n${result.stdout}\n${result.stderr}`,
        );
    }
    return result;
}

let templateGitPromise = null;
let templateEmptyGitPromise = null;
let templateEmptySvnPromise = null;
const FIXTURE_GIT_CONFIG_BLOCK = `\n[user]\n\tname = ${fixtureGitName}\n\temail = ${fixtureGitEmail}\n[core]\n\tautocrlf = false\n\tfsmonitor = false\n`;

async function ensureGitFixtureTemplate() {
    const shared = process.env.DSH_TEST_GIT_FIXTURE_TPL?.trim();
    if (shared && existsSync(shared)) return shared;
    if (!templateGitPromise) {
        templateGitPromise = (async () => {
            const template = trackTempDir(await mkdtemp(path.join(os.tmpdir(), 'dsh-audit-tpl-')));
            await mkdir(path.join(template, 'src'), { recursive: true });
            await writeFile(
                path.join(template, 'src', 'math.js'),
                'export const add = (a, b) => a - b;\n',
                'utf8',
            );
            await writeFile(
                path.join(template, 'package.json'),
                `${JSON.stringify({ name: 'audit-fixture', private: true, type: 'module' }, null, 2)}\n`,
                'utf8',
            );
            runCommand('git', ['init', '-q'], template);
            await appendFile(
                path.join(template, '.git', 'config'),
                FIXTURE_GIT_CONFIG_BLOCK,
                'utf8',
            );
            runCommand('git', ['add', '-A'], template);
            runCommand('git', ['commit', '-q', '-m', 'baseline'], template);
            return template;
        })().catch((error) => {
            templateGitPromise = null;
            throw error;
        });
    }
    return templateGitPromise;
}

/** 从进程内只读模板快速拷贝独立 Git 仓库，减少重复子进程启动并自动追踪退出清理。 */
export async function createGitFixture(t) {
    const template = await ensureGitFixtureTemplate();
    const root = trackTempDir(await mkdtemp(path.join(os.tmpdir(), 'dsh-audit-test-')));
    await cp(template, root, { recursive: true });
    if (t && typeof t.after === 'function') {
        t.after(async () => {
            trackedTempDirs.delete(root);
            await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
                () => undefined,
            );
        });
    }
    return root;
}

async function ensureEmptyGitTemplate() {
    const shared = process.env.DSH_TEST_GIT_EMPTY_TPL?.trim();
    if (shared && existsSync(shared)) return shared;
    if (!templateEmptyGitPromise) {
        templateEmptyGitPromise = (async () => {
            const template = trackTempDir(
                await mkdtemp(path.join(os.tmpdir(), 'dsh-git-empty-tpl-')),
            );
            runCommand('git', ['init', '-q'], template);
            await appendFile(
                path.join(template, '.git', 'config'),
                FIXTURE_GIT_CONFIG_BLOCK,
                'utf8',
            );
            return template;
        })().catch((error) => {
            templateEmptyGitPromise = null;
            throw error;
        });
    }
    return templateEmptyGitPromise;
}

/** 从进程内空 Git 模板快速拷贝并预设基本配置，避免反复触发 `git init` 与多次 `git config`。 */
export async function createEmptyGitRepo(t, prefix = 'dsh-git-empty-') {
    const template = await ensureEmptyGitTemplate();
    const root = trackTempDir(await mkdtemp(path.join(os.tmpdir(), prefix)));
    await cp(template, root, { recursive: true });
    if (t && typeof t.after === 'function') {
        t.after(async () => {
            trackedTempDirs.delete(root);
            await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
                () => undefined,
            );
        });
    }
    return root;
}

async function ensureEmptySvnRepoTemplate() {
    const shared = process.env.DSH_TEST_SVN_EMPTY_TPL?.trim();
    if (shared && existsSync(shared)) return shared;
    if (!templateEmptySvnPromise) {
        templateEmptySvnPromise = (async () => {
            const template = trackTempDir(
                await mkdtemp(path.join(os.tmpdir(), 'dsh-svn-repo-tpl-')),
            );
            const repoDir = path.join(template, 'repo');
            runCommand('svnadmin', ['create', repoDir], template);
            return repoDir;
        })().catch((error) => {
            templateEmptySvnPromise = null;
            throw error;
        });
    }
    return templateEmptySvnPromise;
}

/** 从进程内空 SVN 仓库模板快速拷贝到目标路径，避免每个用例重复运行 `svnadmin create`。 */
export async function cloneEmptySvnRepo(targetRepoPath) {
    const templateRepo = await ensureEmptySvnRepoTemplate();
    await cp(templateRepo, targetRepoPath, { recursive: true });
    return targetRepoPath;
}

/** 零进程门禁 stub：专供不测门禁执行本身的审批/合并/恢复测试注入 `runGates` 或 `auditStageGates`，省去 `cmd /c node --version` 进程税。 */
export async function passGatesStub(commands) {
    return commands.map((command) => ({
        command,
        exitCode: 0,
        passed: true,
        timedOut: false,
        durationMs: 1,
        outputTail: 'ok',
        processTreeStopped: true,
    }));
}

/** 创建自动回收的独立 runtime-state.json 路径，避免 ReviewApi 回落共享状态文件。 */
export async function createIsolatedStatePath(t, prefix = 'dcr-state-') {
    const dir = trackTempDir(await mkdtemp(path.join(os.tmpdir(), prefix)));
    if (t && typeof t.after === 'function') {
        t.after(async () => {
            trackedTempDirs.delete(dir);
            await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
                () => undefined,
            );
        });
    }
    return path.join(dir, 'runtime-state.json');
}

/** 默认审查替身会为成功路径生成一份候选和一份报告。 */
export function fakeAuditAgentPath() {
    return path.join(fixturesDir, 'fixtures', 'fake-audit-agent.mjs');
}

export function failAuditAgentPath() {
    return path.join(fixturesDir, 'fixtures', 'fail-audit-agent.mjs');
}

/** 仅生成 B 类报告，用于覆盖收尾无候选的路径。 */
export function reportOnlyAgentPath() {
    return path.join(fixturesDir, 'fixtures', 'report-only-agent.mjs');
}

export function invalidCandidateAgentPath() {
    return path.join(fixturesDir, 'fixtures', 'invalid-candidate-agent.mjs');
}

/** 替身可在 DSH 命令入口后直接运行审查夹具，测试无需调用模型。 */
export async function createFakeDshCommand(t) {
    const dir = trackTempDir(await mkdtemp(path.join(os.tmpdir(), 'dsh-audit-dsh-')));
    if (t && typeof t.after === 'function') {
        t.after(async () => {
            trackedTempDirs.delete(dir);
            await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
                () => undefined,
            );
        });
    }
    if (process.platform === 'win32') {
        const file = path.join(dir, 'dsh.cmd');
        await writeFile(
            file,
            `@echo off\r\n"${process.execPath}" "${fakeAuditAgentPath()}"\r\n`,
            'utf8',
        );
        return file;
    }
    const file = path.join(dir, 'dsh');
    await writeFile(
        file,
        `#!/bin/sh\nexec "${process.execPath}" "${fakeAuditAgentPath()}" "$@"\n`,
        'utf8',
    );
    await chmod(file, 0o755);
    return file;
}
