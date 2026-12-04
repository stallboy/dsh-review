import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { pathToFileURL } from 'node:url';
import { testConcurrency } from './helpers.mjs';
import { clonePredeployedCentral, deploy, root, run } from './deployment-helpers.mjs';

describe('中央部署失败恢复', { concurrency: testConcurrency(2) }, () => {
    test('安装失败不破坏旧部署，数据目录与程序重叠时拒绝', async (t) => {
        const { target, directory } = await clonePredeployedCentral(t);
        const before = await readFile(path.join(target, 'deployment.json'), 'utf8');
        const invalid = path.join(directory, 'invalid.tgz');
        await writeFile(invalid, 'not a package');
        assert.notEqual(run(deploy, ['--target', target, '--package', invalid]).status, 0);
        assert.equal(await readFile(path.join(target, 'deployment.json'), 'utf8'), before);
        assert.ok(existsSync(path.join(target, 'app/node_modules/@dsh-review/server/dist/cli.js')));
        assert.notEqual(
            run(deploy, [
                '--target',
                target,
                '--data-dir',
                path.join(target, 'app/data'),
                '--package',
                invalid,
            ]).status,
            0,
        );
        assert.equal(existsSync(path.join(target, '.deploy.lock')), false);
        assert.notEqual(run(deploy, ['--target', root, '--package', invalid]).status, 0);
    });

    test('发布配置失败时恢复旧程序和全部启动文件', async (t) => {
        const { target, directory, archive } = await clonePredeployedCentral(t);
        const files = [
            'scripts/start.ts',
            'scripts/deployment-common.ts',
            'start.cmd',
            'start.sh',
            'start.command',
        ];
        const before = new Map();
        for (const name of files) {
            const file = path.join(target, name),
                marker = name.endsWith('.cmd') ? '\r\nrem old-version\r\n' : '\n';
            const content = (await readFile(file, 'utf8')) + marker;
            await writeFile(file, content);
            before.set(name, content);
        }
        const configFile = path.join(target, 'deployment.json'),
            config = await readFile(configFile, 'utf8');
        const sentinel = path.join(target, 'app/old-version.txt');
        await writeFile(sentinel, 'old app');
        const preload = path.join(directory, 'fail-publish.mjs');
        await writeFile(
            preload,
            `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import path from 'node:path';const original=fs.promises.rename;fs.promises.rename=async function(source,dest){if(path.resolve(dest)===${JSON.stringify(configFile)})throw Object.assign(new Error('test-publication-failure'),{code:'EACCES'});return original.call(this,source,dest);};syncBuiltinESMExports();`,
        );
        const result = spawnSync(
            process.execPath,
            [
                '--import',
                pathToFileURL(preload).href,
                deploy,
                '--target',
                target,
                '--package',
                archive,
            ],
            { cwd: os.tmpdir(), encoding: 'utf8', timeout: 360000 },
        );
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /test-publication-failure/);
        for (const [name, content] of before)
            assert.equal(await readFile(path.join(target, name), 'utf8'), content);
        assert.equal(await readFile(sentinel, 'utf8'), 'old app');
        assert.equal(await readFile(configFile, 'utf8'), config);
        assert.equal(existsSync(path.join(target, '.deploy.lock')), false);
    });
});
