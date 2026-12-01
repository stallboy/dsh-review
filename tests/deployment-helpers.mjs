import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runPackIsolated } from './pack-helpers.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const deploy = path.join(root, 'scripts/deploy.mjs');
export const start = path.join(root, 'scripts/start.mjs');
export const password = 'deployment-test-password';

let artifacts;
let ownPackDir = null;
const processes = new WeakMap();

after(async () => {
    if (ownPackDir) {
        await rm(ownPackDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
        ownPackDir = null;
    }
});

export function run(file, args, options = {}) {
    return spawnSync(process.execPath, [file, ...args], {
        cwd: root,
        encoding: 'utf8',
        timeout: 180000,
        ...options,
        env: { ...process.env, DSH_REVIEW_PASSWORD: password, ...options.env },
    });
}

export function successful(result) {
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    return result;
}

export async function fixture(t) {
    const temporaryRoot = await realpath(os.tmpdir());
    const directory = await mkdtemp(path.join(temporaryRoot, 'dsh-deploy-test-'));
    t.after(async () => {
        for (const { child, target } of processes.get(t) ?? []) {
            let record;
            try {
                record = JSON.parse(await readFile(path.join(target, '.running.json'), 'utf8'));
            } catch {}
            if (record?.childPid) {
                try {
                    process.kill(record.childPid, 'SIGTERM');
                } catch (error) {
                    if (error.code !== 'ESRCH') throw error;
                }
            }
            if (child.exitCode === null && child.signalCode === null) {
                const timer = setTimeout(() => child.kill(), 5000);
                try {
                    await once(child, 'exit');
                } finally {
                    clearTimeout(timer);
                }
            }
        }
        assert.ok(path.resolve(directory).startsWith(temporaryRoot + path.sep));
        await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    });
    return directory;
}

export async function packages() {
    if (!artifacts) {
        artifacts = (async () => {
            const prebuilt = process.env.DSH_TEST_PACK_DIR?.trim();
            if (prebuilt) {
                const central = path.join(prebuilt, 'dsh-review-server-0.1.0.tgz');
                const node = path.join(prebuilt, 'dsh-code-review-0.3.0.tgz');
                if (existsSync(central) && existsSync(node)) return { central, node };
            }
            ownPackDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-deploy-pack-'));
            for (const role of ['central', 'plugin']) {
                runPackIsolated(role, ownPackDir);
            }
            return {
                central: path.join(ownPackDir, 'dsh-review-server-0.1.0.tgz'),
                node: path.join(ownPackDir, 'dsh-code-review-0.3.0.tgz'),
            };
        })();
    }
    return artifacts;
}

export async function deployCentral(t, extra = []) {
    const directory = await fixture(t);
    const target = path.join(directory, '部署 & space');
    const archive = (await packages()).central;
    successful(
        run(deploy, [
            '--role',
            'central',
            '--target',
            target,
            '--package',
            archive,
            '--port',
            '0',
            ...extra,
        ]),
    );
    return { directory, target, archive };
}

export async function launch(t, target) {
    const command = process.platform === 'win32' ? 'cmd.exe' : path.join(target, 'start.sh');
    const args =
        process.platform === 'win32'
            ? ['/d', '/s', '/c', `""${path.join(target, 'start.cmd')}""`]
            : [];
    const child = spawn(command, args, {
        cwd: os.tmpdir(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: process.platform === 'win32',
    });
    processes.set(t, [...(processes.get(t) ?? []), { child, target }]);
    const listening = await new Promise((resolve, reject) => {
        let stderr = '',
            stdout = '';
        const timer = setTimeout(() => reject(new Error('启动超时')), 30000);
        child.once('error', reject);
        child.stderr.on('data', (data) => {
            stderr += data;
        });
        child.stdout.on('data', (data) => {
            stdout += data;
            const match = /(?:http:\/\/|监听地址：)(127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/.exec(
                stdout,
            );
            if (match) {
                clearTimeout(timer);
                resolve({ child, host: match[1], url: `http://127.0.0.1:${match[2]}` });
            }
        });
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`启动提前结束：${code}\n${stderr}`));
        });
    });
    const marker = path.join(target, '.running.json');
    const deadline = Date.now() + 15000;
    while (!existsSync(marker)) {
        assert.ok(
            Date.now() < deadline && child.exitCode === null && child.signalCode === null,
            '启动脚本未发布运行标记',
        );
        await delay(25);
    }
    return listening;
}
