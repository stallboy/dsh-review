import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
    deploy,
    deployCentral,
    launch,
    password,
    run,
    start,
    successful,
} from './deployment-helpers.mjs';

test('中央重复部署替换全部程序但保留数据库、账号和配置，启动不依赖源码', async (t) => {
    const { target, archive } = await deployCentral(t);
    const manifest = path.join(target, 'deployment.json');
    const config = JSON.parse(await readFile(manifest, 'utf8'));
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 0);
    await writeFile(path.join(target, 'app/obsolete.txt'), 'old program');
    await writeFile(path.join(config.dataDir, 'keep.txt'), '业务数据');
    successful(
        run(deploy, ['--role', 'central', '--target', target, '--package', archive], {
            env: { DSH_REVIEW_PASSWORD: '' },
        }),
    );
    assert.equal(existsSync(path.join(target, 'app/obsolete.txt')), false);
    assert.equal(await readFile(path.join(config.dataDir, 'keep.txt'), 'utf8'), '业务数据');
    assert.equal(JSON.parse(await readFile(manifest, 'utf8')).port, 0);
    assert.doesNotMatch(await readFile(manifest, 'utf8'), /deployment-test-password/);
    const { url } = await launch(t, target);
    assert.equal((await (await fetch(`${url}/health`)).json()).service, 'dsh-review-central');
    assert.equal((await fetch(`${url}/api/v1/auth/session`)).status, 401);
    const login = await fetch(`${url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'reviewer', password }),
    });
    assert.equal(login.status, 200);
    assert.equal((await fetch(url)).status, 200);
    assert.notEqual(run(start, ['--target', target]).status, 0);
    assert.notEqual(
        run(deploy, ['--role', 'central', '--target', target, '--package', archive]).status,
        0,
    );
});

test('独立中央以 HTTPS 公开地址默认监听外部网卡，缺省监听配置时仍须登录', async (t) => {
    const publicUrl = 'https://review.example.test';
    const { target } = await deployCentral(t, ['--public-url', publicUrl]);
    const manifest = path.join(target, 'deployment.json');
    const config = JSON.parse(await readFile(manifest, 'utf8'));
    assert.equal(config.host, '0.0.0.0');
    await t.test('显式回环监听优先并继续要求登录', async (t) => {
        const { target: explicitTarget, archive } = await deployCentral(t, [
            '--public-url',
            publicUrl,
        ]);
        successful(
            run(deploy, ['--target', explicitTarget, '--package', archive, '--host', '127.0.0.1']),
        );
        assert.equal(
            JSON.parse(await readFile(path.join(explicitTarget, 'deployment.json'), 'utf8')).host,
            '127.0.0.1',
        );
        const explicit = await launch(t, explicitTarget);
        assert.equal(explicit.host, '127.0.0.1');
        assert.equal((await fetch(`${explicit.url}/api/v1/workbench`)).status, 401);
    });
    delete config.host;
    await writeFile(manifest, JSON.stringify(config));
    const { host, url } = await launch(t, target);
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
});
