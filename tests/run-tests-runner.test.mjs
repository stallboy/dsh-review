import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    classifyTestFile,
    discoverTestFiles,
    isDeployTestFile,
    MAX_DEPLOY_CONCURRENCY,
    PRIMARY_SUITES,
    parseCliArgs,
    resolveExecutionPhases,
} from '../scripts/run-tests.ts';

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const RUNNER = path.join(ROOT, 'scripts/run-tests.ts');

test('parseCliArgs 正确解析 --suite（含逗号组合）与 --list，并拒绝未知套件名', () => {
    assert.equal(parseCliArgs([]).suite, 'all');
    assert.deepEqual(parseCliArgs([]).suites, ['all']);
    assert.equal(parseCliArgs(['--suite', 'fast', '--list']).suite, 'fast');
    assert.equal(parseCliArgs(['--suite', 'fast', '--list']).listOnly, true);
    assert.equal(parseCliArgs(['--suite=deploy']).suite, 'deploy');
    assert.deepEqual(parseCliArgs(['--suite', 'unit,central,unit']).suites, ['unit', 'central']);

    assert.throws(() => parseCliArgs(['--suite']), /缺少 --suite/);
    assert.throws(() => parseCliArgs(['--suite', 'unknown']), /未知测试套件/);
    assert.throws(() => parseCliArgs(['--suite=unit,bogus']), /未知测试套件/);
});

test('discoverTestFiles 将主套件严格划分为互斥分区，且 fast 排除 svn/deploy/upgrade', () => {
    const allFiles = discoverTestFiles([], 'all');
    const fastFiles = discoverTestFiles([], 'fast');
    const deployFiles = discoverTestFiles([], 'deploy');
    const svnFiles = discoverTestFiles([], 'svn');
    const upgradeFiles = discoverTestFiles([], 'upgrade');
    const unitFiles = discoverTestFiles([], 'unit');
    const gitFiles = discoverTestFiles([], 'git');
    const auditFiles = discoverTestFiles([], 'audit');
    const centralFiles = discoverTestFiles([], 'central');

    assert.ok(allFiles.length > 0);
    assert.ok(unitFiles.length >= 15);
    assert.ok(gitFiles.length >= 15);
    assert.ok(auditFiles.length >= 8);
    assert.ok(centralFiles.length >= 15);
    assert.ok(svnFiles.length >= 15);
    assert.deepEqual(deployFiles.map((file) => path.basename(file)).sort(), [
        'deployment-central-public.test.mjs',
        'deployment-central-recovery.test.mjs',
        'deployment-central.test.mjs',
        'deployment.test.mjs',
        'package-install.test.mjs',
        'plugin-central-package-downloadable.test.mjs',
        'plugin-central-package.test.mjs',
    ]);
    assert.deepEqual(
        upgradeFiles.map((file) => path.basename(file)),
        ['central-rolling-upgrade.test.mjs'],
    );

    // 主套件两两互斥
    const seen = new Set();
    for (const suite of PRIMARY_SUITES) {
        const files = discoverTestFiles([], suite);
        for (const file of files) {
            assert.equal(classifyTestFile(file), suite);
            assert.equal(seen.has(file), false, `${path.basename(file)} 不应重复出现在多个主套件`);
            seen.add(file);
        }
    }

    // fast = unit + git + audit + central（不含 svn / deploy / upgrade）
    const fastSet = new Set(fastFiles);
    assert.equal(
        fastFiles.length,
        unitFiles.length + gitFiles.length + auditFiles.length + centralFiles.length,
    );
    for (const file of [...svnFiles, ...deployFiles, ...upgradeFiles]) {
        assert.equal(fastSet.has(file), false, `fast 套件不应包含 ${path.basename(file)}`);
    }
    for (const file of deployFiles) {
        assert.equal(isDeployTestFile(file), true);
    }

    // all = fast + svn + deploy（无旧包环境变量时排除 upgrade）
    assert.equal(allFiles.length, fastFiles.length + svnFiles.length + deployFiles.length);
    assert.equal(
        discoverTestFiles([], 'unit,central').length,
        unitFiles.length + centralFiles.length,
    );
});

test('CLI --suite deploy/unit/fast --list 输出与预期一致', () => {
    const deployOut = execFileSync(process.execPath, [RUNNER, '--suite', 'deploy', '--list'], {
        cwd: ROOT,
        encoding: 'utf8',
    })
        .trim()
        .split(/\r?\n/);
    assert.equal(deployOut.length, 7);
    assert.ok(deployOut.includes('tests/deployment.test.mjs'));
    assert.ok(deployOut.includes('tests/package-install.test.mjs'));

    const unitOut = execFileSync(process.execPath, [RUNNER, '--suite', 'unit', '--list'], {
        cwd: ROOT,
        encoding: 'utf8',
    })
        .trim()
        .split(/\r?\n/);
    assert.ok(unitOut.includes('tests/contract-p1.test.mjs'));
    assert.ok(unitOut.includes('tests/run-tests-runner.test.mjs'));
    assert.ok(!unitOut.includes('tests/p1-svn-approval.test.mjs'));

    const fastOut = execFileSync(process.execPath, [RUNNER, '--suite', 'fast', '--list'], {
        cwd: ROOT,
        encoding: 'utf8',
    })
        .trim()
        .split(/\r?\n/);
    assert.ok(fastOut.length > 50);
    assert.ok(!fastOut.includes('tests/deployment.test.mjs'));
    assert.ok(!fastOut.includes('tests/p1-svn-approval.test.mjs'));
    assert.ok(!fastOut.includes('tests/central-rolling-upgrade.test.mjs'));
    assert.ok(fastOut.includes('tests/run-tests-runner.test.mjs'));
});

test('resolveExecutionPhases 为 deploy 套件施加独立并发上限并在混合套件中拆分为两阶段', () => {
    const unitFiles = discoverTestFiles([], 'unit');
    const deployFiles = discoverTestFiles([], 'deploy');
    const allFiles = discoverTestFiles([], 'all');

    const unitPhases = resolveExecutionPhases(unitFiles, 6);
    assert.equal(unitPhases.length, 1);
    assert.equal(unitPhases[0]?.label, 'main');
    assert.equal(unitPhases[0]?.concurrency, 6);

    const deployPhases = resolveExecutionPhases(deployFiles, 6);
    assert.equal(deployPhases.length, 1);
    assert.equal(deployPhases[0]?.label, 'deploy');
    assert.equal(deployPhases[0]?.concurrency, MAX_DEPLOY_CONCURRENCY);

    const explicitDeployPhases = resolveExecutionPhases(deployFiles, 4, {
        explicitConcurrency: true,
    });
    assert.equal(explicitDeployPhases.length, 1);
    assert.equal(explicitDeployPhases[0]?.concurrency, 4);

    const allPhases = resolveExecutionPhases(allFiles, 6);
    assert.equal(allPhases.length, 2);
    assert.equal(allPhases[0]?.label, 'main');
    assert.equal(allPhases[0]?.concurrency, 6);
    assert.equal(allPhases[1]?.label, 'deploy');
    assert.equal(allPhases[1]?.concurrency, MAX_DEPLOY_CONCURRENCY);
    assert.equal(allPhases[0].files.length + allPhases[1].files.length, allFiles.length);
    assert.equal(
        allPhases[0].files.some((file) => isDeployTestFile(file)),
        false,
    );
    assert.equal(
        allPhases[1].files.every((file) => isDeployTestFile(file)),
        true,
    );
});
