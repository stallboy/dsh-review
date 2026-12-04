import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createGitFixture, runCommand, testConcurrency } from './helpers.mjs';
import { deploy, fixture, packages, root, run, start, successful } from './deployment-helpers.mjs';

describe('一键部署与启动入口', { concurrency: testConcurrency(3) }, () => {
    test('部署和启动是不同入口，启动拒绝 Git 更新参数，Node 低版本被拒绝', async () => {
        assert.ok(existsSync(deploy), '需要独立的一键部署脚本');
        assert.ok(existsSync(start), '需要独立的一键启动脚本');
        successful(run(deploy, ['--help']));
        successful(run(start, ['--help']));
        assert.notEqual(run(start, ['--git']).status, 0);
        const { assertNodeVersion } = await import('../scripts/deployment-common.ts');
        assert.throws(() => assertNodeVersion('22.15.0'), /24/);
        assert.doesNotThrow(() => assertNodeVersion('24.15.0'));
    });

    test('程序目录短暂占用结束后仍可完成替换', async (t) => {
        const directory = await fixture(t),
            source = path.join(directory, 'source'),
            target = path.join(directory, 'target');
        await mkdir(source);
        const child = spawn(
            process.execPath,
            ['-e', 'console.log("ready");setTimeout(()=>{},300)'],
            {
                cwd: source,
            },
        );
        const stopped = once(child, 'exit');
        try {
            await once(child.stdout, 'data');
            const { moveDirectory } = await import('../scripts/deployment-common.ts');
            await moveDirectory(source, target);
            assert.equal(existsSync(source), false);
            assert.ok(existsSync(target));
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await stopped;
        }
    });

    test('启动在获得操作锁后读取最新部署配置', async (t) => {
        const directory = await fixture(t),
            target = path.join(directory, 'node');
        await mkdir(target);
        const fake = path.join(directory, 'fake-dsh.mjs'),
            preload = path.join(directory, 'schedule.mjs');
        await writeFile(fake, 'console.log(process.argv[2]);');
        const configFile = path.join(target, 'deployment.json');
        const config = {
            schemaVersion: 1,
            role: 'node',
            dshHome: directory,
            dshCommand: process.execPath,
            dshArgs: [fake, 'old-configuration'],
        };
        await writeFile(configFile, JSON.stringify(config));
        await writeFile(
            preload,
            `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import path from 'node:path';const original=fs.promises.mkdir;let changed=false;fs.promises.mkdir=async function(file,...args){if(!changed&&path.resolve(file)===${JSON.stringify(target)}){changed=true;fs.writeFileSync(${JSON.stringify(configFile)},${JSON.stringify(JSON.stringify({ ...config, dshArgs: [fake, 'new-configuration'] }))});}return original.call(this,file,...args);};syncBuiltinESMExports();`,
        );
        const result = successful(
            spawnSync(
                process.execPath,
                ['--import', pathToFileURL(preload).href, start, '--target', target],
                { cwd: os.tmpdir(), encoding: 'utf8', timeout: 15000 },
            ),
        );
        assert.match(result.stdout, /new-configuration/);
        assert.doesNotMatch(result.stdout, /old-configuration/);
    });

    test('平台入口实际调用不同脚本并传递退出状态', () => {
        if (process.platform === 'win32') {
            for (const name of ['deploy.cmd', 'start.cmd']) {
                const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `${name} --help`], {
                    cwd: root,
                    encoding: 'utf8',
                });
                successful(result);
                assert.match(result.stdout, name === 'deploy.cmd' ? /部署：/ : /启动已部署/);
            }
        }
        const shell =
            process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/sh';
        if (existsSync(shell)) {
            for (const name of ['deploy.sh', 'start.sh', 'deploy.command', 'start.command']) {
                const result =
                    process.platform === 'win32'
                        ? spawnSync(shell, [path.join(root, name), '--help'], {
                              cwd: os.tmpdir(),
                              encoding: 'utf8',
                          })
                        : spawnSync(path.join(root, name), ['--help'], {
                              cwd: os.tmpdir(),
                              encoding: 'utf8',
                          });
                successful(result);
                assert.match(result.stdout, name.startsWith('deploy') ? /部署：/ : /启动已部署/);
            }
        }
    });

    test('节点覆盖部署保留连接与执行记录，独立启动传递 DSH_HOME 和凭据环境', async (t) => {
        const directory = await fixture(t);
        const workspace = await createGitFixture(t);
        t.after(() => rm(workspace, { recursive: true, force: true }));
        const target = path.join(directory, 'node'),
            home = path.join(directory, 'dsh-home');
        const fake = path.join(directory, 'fake-dsh.mjs'),
            output = path.join(directory, 'node-start.json');
        await writeFile(
            fake,
            `import fs from 'node:fs';fs.writeFileSync(process.argv[2],JSON.stringify({home:process.env.DSH_HOME,token:process.env.DSH_REVIEW_NODE_TOKEN}));`,
        );
        const archive = (await packages()).node;
        successful(
            run(deploy, [
                '--role',
                'node',
                '--target',
                target,
                '--package',
                archive,
                '--dsh-home',
                home,
                '--dsh',
                process.execPath,
                '--dsh-args',
                JSON.stringify([fake, output]),
                '--center-url',
                'http://127.0.0.1:3081',
                '--node-id',
                'node-a',
                '--workspace',
                workspace,
            ]),
        );
        const managed = path.join(home, 'dsh-code-review/managed-node.json');
        const before = await readFile(managed, 'utf8');
        await mkdir(path.join(home, 'dsh-code-review/managed'), { recursive: true });
        await writeFile(path.join(home, 'dsh-code-review/managed/journal.sqlite'), '持久执行记录');
        successful(run(deploy, ['--role', 'node', '--target', target, '--package', archive]));
        assert.equal(await readFile(managed, 'utf8'), before);
        assert.equal(
            await readFile(path.join(home, 'dsh-code-review/managed/journal.sqlite'), 'utf8'),
            '持久执行记录',
        );
        successful(
            run(path.join(target, 'scripts/start.ts'), [], {
                cwd: os.tmpdir(),
                env: { DSH_REVIEW_NODE_TOKEN: 'test-node-token' },
            }),
        );
        assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), {
            home,
            token: 'test-node-token',
        });
        assert.doesNotMatch(
            await readFile(path.join(target, 'deployment.json'), 'utf8'),
            /test-node-token/,
        );
    });

    test('沿用节点配置时拒绝覆盖 app 内的业务工作副本', async (t) => {
        const directory = await fixture(t),
            target = path.join(directory, 'node'),
            home = path.join(directory, 'home');
        const workspace = path.join(target, 'app/workspace');
        await mkdir(workspace, { recursive: true });
        await mkdir(path.join(home, 'dsh-code-review'), { recursive: true });
        const sentinel = path.join(workspace, 'business.txt');
        await writeFile(sentinel, '必须保留');
        const managedFile = path.join(home, 'dsh-code-review/managed-node.json');
        const managed = JSON.stringify({
            centerUrl: 'http://127.0.0.1:3081',
            nodeId: 'node-a',
            tokenReference: 'DSH_REVIEW_NODE_TOKEN',
            workspaces: [{ workspaceId: 'existing', root: workspace }],
        });
        await writeFile(managedFile, managed);
        const configFile = path.join(target, 'deployment.json');
        const config = JSON.stringify({
            schemaVersion: 1,
            role: 'node',
            dshHome: home,
            dshCommand: process.execPath,
            dshArgs: [],
        });
        await writeFile(configFile, config);
        const result = run(deploy, [
            '--target',
            target,
            '--package',
            path.join(directory, 'not-needed.tgz'),
        ]);
        assert.notEqual(result.status, 0, '既有工作副本也必须通过覆盖路径检查');
        assert.match(result.stderr, /不能.*app/);
        assert.equal(await readFile(sentinel, 'utf8'), '必须保留');
        assert.equal(await readFile(managedFile, 'utf8'), managed);
        assert.equal(await readFile(configFile, 'utf8'), config);
    });

    test('--git 每次获取仓库最新提交并部署新产物', async (t) => {
        const directory = await fixture(t),
            repository = path.join(directory, 'remote'),
            target = path.join(directory, 'git-deploy');
        await mkdir(path.join(repository, 'apps/server'), { recursive: true });
        await mkdir(path.join(repository, 'scripts'), { recursive: true });
        for (const name of [
            'start.cmd',
            'start.sh',
            'start.command',
            'scripts/start.ts',
            'scripts/deployment-common.ts',
        ]) {
            await copyFile(path.join(root, name), path.join(repository, name));
        }
        const remoteStart = path.join(repository, 'scripts/start.ts'),
            launcher = await readFile(remoteStart, 'utf8');
        await writeFile(remoteStart, `${launcher}\nexport const launcherGeneration = '0.1.1';\n`);
        // 构造 0 外部依赖的极简 @dsh-review/server 假包（内置 node:sqlite 满足 deploy.ts bootstrap 契约），避免在 --git 用例里反复重压/重装完整 central 依赖树
        await mkdir(path.join(repository, 'fake-server/dist'), { recursive: true });
        await writeFile(
            path.join(repository, 'fake-server/dist/database.js'),
            `import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
export class CentralDatabase {
    constructor(dataDir) {
        mkdirSync(dataDir, { recursive: true });
        this.sql = new DatabaseSync(path.join(dataDir, 'central.sqlite'));
        this.sql.exec('CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, review_identity TEXT NOT NULL, password TEXT NOT NULL)');
    }
    createUser({ username, reviewIdentity, password }) {
        this.sql.prepare('INSERT INTO users(username, review_identity, password) VALUES (?, ?, ?)').run(username, reviewIdentity, password);
    }
    close() { this.sql.close(); }
}
`,
        );
        const manifest = {
            name: 'deploy-git-fixture',
            version: '1.0.0',
            private: true,
            type: 'module',
            scripts: { 'pack:central': 'node build.mjs' },
        };
        await writeFile(path.join(repository, 'package.json'), JSON.stringify(manifest));
        await writeFile(
            path.join(repository, 'package-lock.json'),
            JSON.stringify({
                name: manifest.name,
                version: manifest.version,
                lockfileVersion: 3,
                packages: { '': { name: manifest.name, version: manifest.version } },
            }),
        );
        await writeFile(
            path.join(repository, 'build.mjs'),
            `import fs from 'node:fs';import {execFileSync} from 'node:child_process';fs.mkdirSync('dist',{recursive:true});const v=JSON.parse(fs.readFileSync('apps/server/package.json','utf8')).version;fs.writeFileSync('fake-server/package.json',JSON.stringify({name:'@dsh-review/server',version:v,type:'module',files:['dist']}));fs.writeFileSync('fake-server/dist/generation.txt',v);execFileSync(process.execPath,[process.env.npm_execpath,'pack','--ignore-scripts','--workspaces=false','--pack-destination','../dist'],{cwd:'fake-server'});`,
        );
        await writeFile(
            path.join(repository, 'apps/server/package.json'),
            JSON.stringify({ name: '@dsh-review/server', version: '0.1.1' }),
        );
        runCommand('git', ['init', '-q', '-b', 'master'], repository);
        runCommand('git', ['add', '.'], repository);
        runCommand('git', ['commit', '-qm', 'first'], repository);
        successful(
            run(deploy, ['--git', '--repository', repository, '--target', target, '--port', '0']),
        );
        const generation = path.join(
            target,
            'app/node_modules/@dsh-review/server/dist/generation.txt',
        );
        assert.equal(await readFile(generation, 'utf8'), '0.1.1');
        assert.match(
            await readFile(path.join(target, 'scripts/start.ts'), 'utf8'),
            /launcherGeneration = '0.1.1'/,
        );
        await writeFile(
            path.join(repository, 'apps/server/package.json'),
            JSON.stringify({ name: '@dsh-review/server', version: '0.1.2' }),
        );
        await writeFile(remoteStart, `${launcher}\nexport const launcherGeneration = '0.1.2';\n`);
        runCommand('git', ['add', '.'], repository);
        runCommand('git', ['commit', '-qm', 'second'], repository);
        const head = runCommand('git', ['rev-parse', 'HEAD'], repository).stdout.trim();
        successful(
            run(deploy, ['--git', '--repository', repository, '--target', target], {
                env: { DSH_REVIEW_PASSWORD: '' },
            }),
        );
        assert.equal(await readFile(generation, 'utf8'), '0.1.2');
        assert.match(
            await readFile(path.join(target, 'scripts/start.ts'), 'utf8'),
            /launcherGeneration = '0.1.2'/,
        );
        assert.equal(
            JSON.parse(await readFile(path.join(target, 'deployment.json'), 'utf8')).sourceRevision,
            head,
        );
    });
});
