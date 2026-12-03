import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { describe } from 'node:test';
import { testConcurrency } from './helpers.mjs';
import {
    deploy,
    deployCentral,
    launch,
    password,
    run,
    start,
    successful,
} from './deployment-helpers.mjs';

describe('中央部署与公开监听验证', { concurrency: testConcurrency(3) }, () => {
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
});
