/**
 * 隔离打包测试助手：
 * 直接基于已构建产物调用 scripts/pack.ts 并将输出、缓存与暂存目录全部重定向到隔离临时目录，
 * 避免测试并发期间覆写工作区 dist/、apps/server/dist/public/ 或共享 .npm-cache/。
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const PACK_SCRIPT = path.join(REPO_ROOT, 'scripts/pack.ts');
export const DEFAULT_TEST_RELEASE_BASE = 'https://example.test/releases/download/v0.1.0';
export const DEFAULT_TEST_RELEASE_VERSION =
    'https://example.test/releases/latest/download/dsh-review-central-version.json';

let cachedNpmCli = null;

export function resolveNpmCli() {
    if (cachedNpmCli) return cachedNpmCli;
    const candidates = [
        process.env.npm_execpath,
        path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
        path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    ];
    for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
        if (!directory) continue;
        const file = path.join(directory, 'npm');
        if (existsSync(file)) {
            try {
                candidates.push(realpathSync(file));
            } catch {
                // 忽略不可解析的符号链接
            }
        }
    }
    const cli = candidates.find(
        (file) => typeof file === 'string' && /\.(?:c?js|mjs)$/.test(file) && existsSync(file),
    );
    if (!cli) throw new Error('未找到 npm CLI，请确认 Node.js/npm 已完整安装');
    cachedNpmCli = cli;
    return cli;
}

export function runPackIsolated(mode, outDir, extraArgs = []) {
    const cacheDir = path.join(outDir, '.npm-cache');
    const stageRoot = path.join(outDir, '.pack-stage');
    const result = spawnSync(
        process.execPath,
        [
            PACK_SCRIPT,
            '--out-dir',
            outDir,
            '--cache-dir',
            cacheDir,
            '--stage-root',
            stageRoot,
            mode,
            ...extraArgs,
        ],
        {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            windowsHide: true,
            timeout: 180000,
            env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
        },
    );
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
}

export async function createPackDir(t, prefix = 'dsh-pack-out-') {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
    return dir;
}

let fallbackPackPromise = null;
let fallbackPackDir = null;

after(async () => {
    if (fallbackPackDir) {
        const dir = fallbackPackDir;
        fallbackPackDir = null;
        fallbackPackPromise = null;
        await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
            () => undefined,
        );
    }
});

/** 优先复用测试运行器预生成的只读包目录（若存在），否则在进程级隔离目录内按需现打一次供本进程复用。 */
export async function resolvePrebuiltArchives() {
    const prebuiltDir = process.env.DSH_TEST_PACK_DIR?.trim();
    if (prebuiltDir) {
        const central = path.join(prebuiltDir, 'dsh-review-server-0.1.0.tgz');
        const node = path.join(prebuiltDir, 'dsh-code-review-0.3.0.tgz');
        const local = path.join(prebuiltDir, 'dsh-code-review-local-0.3.0.tgz');
        const downloadable = path.join(prebuiltDir, 'dsh-code-review-downloadable-0.3.0.tgz');
        const versionFile = path.join(prebuiltDir, 'dsh-review-central-version.json');
        if (existsSync(central) && existsSync(node)) {
            return {
                central,
                node,
                local: existsSync(local) ? local : null,
                downloadable: existsSync(downloadable) ? downloadable : null,
                versionFile: existsSync(versionFile) ? versionFile : null,
                outDir: prebuiltDir,
            };
        }
    }
    if (!fallbackPackPromise) {
        fallbackPackPromise = (async () => {
            const outDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-deploy-pack-'));
            fallbackPackDir = outDir;
            runPackIsolated('all', outDir, [
                '--release-base',
                DEFAULT_TEST_RELEASE_BASE,
                '--release-version',
                DEFAULT_TEST_RELEASE_VERSION,
            ]);
            return {
                central: path.join(outDir, 'dsh-review-server-0.1.0.tgz'),
                node: path.join(outDir, 'dsh-code-review-0.3.0.tgz'),
                local: path.join(outDir, 'dsh-code-review-local-0.3.0.tgz'),
                downloadable: path.join(outDir, 'dsh-code-review-downloadable-0.3.0.tgz'),
                versionFile: path.join(outDir, 'dsh-review-central-version.json'),
                outDir,
            };
        })().catch((error) => {
            fallbackPackPromise = null;
            throw error;
        });
    }
    return fallbackPackPromise;
}

function splitNpmArgs(command) {
    const tokens = command.trim().split(/\s+/).filter(Boolean);
    return tokens[0] === 'npm' ? tokens.slice(1) : tokens;
}

export function runNpm(command, cwd, env = {}) {
    const args = Array.isArray(command) ? command : splitNpmArgs(command);
    const result = spawnSync(process.execPath, [resolveNpmCli(), ...args], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 180000,
        env: { ...process.env, ...env, NODE_PATH: '', NODE_OPTIONS: '' },
    });
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
}

export function runNpmArgsAsync(args, cwd, env = {}, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [resolveNpmCli(), ...args], {
            cwd,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, ...env, NODE_PATH: '', NODE_OPTIONS: '' },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
        });
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`npm 命令超时：npm ${args.join(' ')}\n${stdout}\n${stderr}`));
        }, timeoutMs);
        child.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.once('close', (status) => {
            clearTimeout(timer);
            if (status === 0) resolve(stdout);
            else
                reject(new Error(`npm 命令失败（exit ${String(status)}）：\n${stdout}\n${stderr}`));
        });
    });
}

export function runNpmAsync(command, cwd, env = {}) {
    const args = Array.isArray(command) ? command : splitNpmArgs(command);
    return runNpmArgsAsync(args, cwd, env);
}

export async function installArchiveIsolated(t, archivePath, prefix = 'dsh-pkg-install-') {
    const scratch = os.tmpdir();
    await mkdir(scratch, { recursive: true });
    const directory = await mkdtemp(path.join(scratch, prefix));
    t.after(async () => {
        assert.ok(path.resolve(directory).startsWith(path.resolve(scratch) + path.sep));
        await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    });
    await writeFile(path.join(directory, 'package.json'), '{"private":true,"type":"module"}\n');
    await copyFile(archivePath, path.join(directory, 'artifact.tgz'));
    await runNpmArgsAsync(
        [
            'install',
            './artifact.tgz',
            '--offline',
            '--omit=dev',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            '--cache',
            './cache',
        ],
        directory,
    );
    return directory;
}
