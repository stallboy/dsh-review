/**
 * 隔离打包测试助手：
 * 直接基于已构建产物调用 scripts/pack.mjs 并将输出、缓存与暂存目录全部重定向到隔离临时目录，
 * 避免测试并发期间覆写工作区 dist/、apps/server/dist/public/ 或共享 .npm-cache/。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const PACK_SCRIPT = path.join(REPO_ROOT, 'scripts/pack.mjs');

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

/** 优先复用测试运行器预生成的只读包目录（若存在），否则在调用方隔离目录内按需现打。 */
export async function resolvePrebuiltArchives(t) {
    const prebuiltDir = process.env.DSH_TEST_PACK_DIR?.trim();
    if (prebuiltDir) {
        const central = path.join(prebuiltDir, 'dsh-review-server-0.1.0.tgz');
        const node = path.join(prebuiltDir, 'dsh-code-review-0.3.0.tgz');
        if (existsSync(central) && existsSync(node)) {
            return { central, node, outDir: prebuiltDir };
        }
    }
    const outDir = await createPackDir(t, 'dsh-deploy-pack-');
    runPackIsolated('central', outDir);
    runPackIsolated('plugin', outDir);
    return {
        central: path.join(outDir, 'dsh-review-server-0.1.0.tgz'),
        node: path.join(outDir, 'dsh-code-review-0.3.0.tgz'),
        outDir,
    };
}

export function runNpm(command, cwd) {
    const result = spawnSync(command, {
        cwd,
        shell: true,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 180000,
        env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
    });
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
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
    runNpm(
        'npm install ./artifact.tgz --offline --omit=dev --ignore-scripts --no-audit --no-fund --cache ./cache',
        directory,
    );
    return directory;
}
