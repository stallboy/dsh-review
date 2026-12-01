import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverTestFiles, isDeployTestFile, parseCliArgs } from '../scripts/run-tests.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const RUNNER = path.join(ROOT, 'scripts/run-tests.mjs');

test('parseCliArgs 正确解析 --suite 与 --list，并拒绝未知套件名', () => {
    assert.equal(parseCliArgs([]).suite, 'all');
    assert.equal(parseCliArgs(['--suite', 'fast', '--list']).suite, 'fast');
    assert.equal(parseCliArgs(['--suite', 'fast', '--list']).listOnly, true);
    assert.equal(parseCliArgs(['--suite=deploy']).suite, 'deploy');

    assert.throws(() => parseCliArgs(['--suite']), /缺少 --suite/);
    assert.throws(() => parseCliArgs(['--suite', 'unknown']), /未知测试套件/);
});

test('discoverTestFiles 将 fast 与 deploy 严格划分为全量测试的互斥并集', () => {
    const allFiles = discoverTestFiles([], 'all');
    const fastFiles = discoverTestFiles([], 'fast');
    const deployFiles = discoverTestFiles([], 'deploy');

    assert.ok(allFiles.length > 0);
    assert.ok(fastFiles.length > 0);
    assert.deepEqual(deployFiles.map((file) => path.basename(file)).sort(), [
        'deployment-central-recovery.test.mjs',
        'deployment-central.test.mjs',
        'deployment.test.mjs',
        'package-install.test.mjs',
        'plugin-central-package-downloadable.test.mjs',
        'plugin-central-package.test.mjs',
    ]);

    const fastSet = new Set(fastFiles);
    const deploySet = new Set(deployFiles);
    for (const file of deployFiles) {
        assert.equal(isDeployTestFile(file), true);
        assert.equal(fastSet.has(file), false, `fast 套件不应包含部署测试 ${path.basename(file)}`);
    }
    for (const file of fastFiles) {
        assert.equal(isDeployTestFile(file), false);
        assert.equal(deploySet.has(file), false);
    }
    assert.equal(fastFiles.length + deployFiles.length, allFiles.length);
});

test('CLI --suite deploy --list 与 --suite fast --list 输出与预期一致', () => {
    const deployOut = execFileSync(process.execPath, [RUNNER, '--suite', 'deploy', '--list'], {
        cwd: ROOT,
        encoding: 'utf8',
    })
        .trim()
        .split(/\r?\n/);
    assert.equal(deployOut.length, 6);
    assert.ok(deployOut.includes('tests/deployment.test.mjs'));
    assert.ok(deployOut.includes('tests/package-install.test.mjs'));

    const fastOut = execFileSync(process.execPath, [RUNNER, '--suite', 'fast', '--list'], {
        cwd: ROOT,
        encoding: 'utf8',
    })
        .trim()
        .split(/\r?\n/);
    assert.ok(fastOut.length > 50);
    assert.ok(!fastOut.includes('tests/deployment.test.mjs'));
    assert.ok(fastOut.includes('tests/run-tests-runner.test.mjs'));
});
