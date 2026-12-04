import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { describe } from 'node:test';
import { testConcurrency } from './helpers.mjs';
import { deploy, deployCentral, launch, password, run, successful } from './deployment-helpers.mjs';

async function stopLaunched(target, child) {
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

describe('中央公开地址与回环监听验证', { concurrency: testConcurrency(3) }, () => {
    test('独立中央以 HTTPS 公开地址默认监听外部网卡，覆盖 --host 127.0.0.1 后显式回环优先并继续要求登录', async (t) => {
        const publicUrl = 'https://review.example.test';
        const { target, archive } = await deployCentral(t, ['--public-url', publicUrl]);
        const manifest = path.join(target, 'deployment.json');
        const config = JSON.parse(await readFile(manifest, 'utf8'));
        assert.equal(config.host, '0.0.0.0');
        delete config.host;
        await writeFile(manifest, JSON.stringify(config));
        const { child, host, url } = await launch(t, target);
        assert.equal(host, '0.0.0.0');
        assert.equal((await fetch(`${url}/api/v1/workbench`)).status, 401);
        const login = await fetch(`${url}/api/v1/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'reviewer', password }),
        });
        assert.equal(login.status, 200);
        assert.match(login.headers.get('set-cookie'), /; Secure/);
        const cookie = login.headers.get('set-cookie').split(';')[0];
        assert.equal((await fetch(`${url}/api/v1/workbench`, { headers: { cookie } })).status, 200);

        // 停服后覆盖部署显式指定回环地址，验证显式回环优先并继续要求登录
        await stopLaunched(target, child);
        successful(
            run(deploy, ['--target', target, '--package', archive, '--host', '127.0.0.1'], {
                env: { DSH_REVIEW_PASSWORD: '' },
            }),
        );
        assert.equal(JSON.parse(await readFile(manifest, 'utf8')).host, '127.0.0.1');
        const explicit = await launch(t, target);
        assert.equal(explicit.host, '127.0.0.1');
        assert.equal((await fetch(`${explicit.url}/api/v1/workbench`)).status, 401);
    });
});
