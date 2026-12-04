import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    extractFailedGateResults,
    summarizeGateFailureOutput,
} from '../packages/protocol/dist/index.js';
import { renderAuditTemplate } from '../packages/dsh-plugin/dist/host/audit/prompts.js';
import { lintGateCommandsStatic } from '../packages/dsh-plugin/dist/host/domain/gate-command-lint.js';
import { runGateChecks } from '../packages/dsh-plugin/dist/host/domain/validator.js';

async function createMonorepoFixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-gate-lint-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'packages/writer-domain'), { recursive: true });
    await mkdir(path.join(root, 'packages/writer-engine'), { recursive: true });
    await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify(
            {
                name: 'writer-in-dsh',
                private: true,
                workspaces: ['packages/*'],
                scripts: {
                    typecheck: 'npm run build && tsc --noEmit',
                    test: 'npm run build && node --test packages/*/tests/*.test.ts',
                    build: 'npm run build --workspaces --if-present',
                },
            },
            null,
            2,
        ),
        'utf8',
    );
    await writeFile(
        path.join(root, 'packages/writer-domain/package.json'),
        JSON.stringify(
            {
                name: 'dsh-writer-domain',
                scripts: {
                    build: 'tsc -p tsconfig.build.json',
                    prepublishOnly: 'npm run build',
                },
            },
            null,
            2,
        ),
        'utf8',
    );
    await writeFile(
        path.join(root, 'packages/writer-engine/package.json'),
        JSON.stringify(
            {
                name: 'dsh-writer-engine',
                scripts: {
                    build: 'tsc -p tsconfig.build.json',
                },
            },
            null,
            2,
        ),
        'utf8',
    );
    return root;
}

test('lintGateCommandsStatic：精准拦截 monorepo 子包缺失脚本并提示根目录可用脚本', async (t) => {
    const root = await createMonorepoFixture(t);

    const issues = await lintGateCommandsStatic(
        root,
        ['npm test -w packages/writer-domain', 'npm run typecheck -w dsh-writer-domain'],
        ['packages/writer-domain/src/consistency.ts'],
    );
    assert.equal(issues.length, 2);
    assert.match(issues[0].message, /packages\/writer-domain\/package\.json.*未定义脚本 "test"/);
    assert.match(issues[0].message, /根目录 package\.json 已定义 "test"/);
    assert.match(
        issues[1].message,
        /packages\/writer-domain\/package\.json.*未定义脚本 "typecheck"/,
    );
    assert.match(issues[1].message, /根目录 package\.json 已定义 "typecheck"/);

    // 真实存在的根目录脚本、子包脚本、带 --if-present 或直接 node --test 均放行
    const ok = await lintGateCommandsStatic(
        root,
        [
            'npm test',
            'npm run typecheck',
            'npm run build -w packages/writer-domain',
            'npm run build -w dsh-writer-domain',
            'npm test -w packages/writer-domain --if-present',
            'node --test packages/writer-domain/tests/consistency.test.ts',
        ],
        ['packages/writer-domain/src/consistency.ts'],
    );
    assert.deepEqual(ok, []);

    // 不存在的 workspace 被拦截并给出可用列表
    const missingWs = await lintGateCommandsStatic(
        root,
        ['npm run build -w packages/non-existent'],
        ['packages/writer-domain/src/consistency.ts'],
    );
    assert.equal(missingWs.length, 1);
    assert.match(missingWs[0].message, /未找到 workspace "packages\/non-existent"/);
    assert.match(missingWs[0].message, /packages\/writer-domain/);

    // 全部 workspace 均无 test 时，npm test --workspaces 被拦截
    const allWsMissing = await lintGateCommandsStatic(
        root,
        ['npm test --workspaces'],
        ['packages/writer-domain/src/consistency.ts'],
    );
    assert.equal(allWsMissing.length, 1);
    assert.match(allWsMissing[0].message, /所有 workspace 均未定义脚本 "test"/);

    // 补丁本身会修改目标 package.json 时自动放行（零误报）
    const allowedPkgEdit = await lintGateCommandsStatic(
        root,
        ['npm test -w packages/writer-domain'],
        ['packages/writer-domain/package.json', 'packages/writer-domain/src/consistency.ts'],
    );
    assert.deepEqual(allowedPkgEdit, []);
});

test('lintGateCommandsStatic：非白名单原则——未知工具、shell 表达式、cd 子目录与复杂 pnpm filter 一律放行', async (t) => {
    const root = await createMonorepoFixture(t);

    const passThrough = await lintGateCommandsStatic(root, [
        'pytest tests/test_core.py',
        'cargo test --workspace',
        'go test ./...',
        'cd packages/writer-domain && npm test',
        'NODE_ENV=test node --version',
        'npm run "$SCRIPT_NAME"',
        'pnpm --filter ...dsh-writer-domain test',
    ]);
    assert.deepEqual(passThrough, []);

    // 明确的 pnpm / yarn 缺失脚本同样能拦截
    const pnpmYarnIssues = await lintGateCommandsStatic(root, [
        'pnpm --filter dsh-writer-domain test',
        'yarn workspace dsh-writer-domain run typecheck',
    ]);
    assert.equal(pnpmYarnIssues.length, 2);
    assert.match(pnpmYarnIssues[0].message, /未定义脚本 "test"/);
    assert.match(pnpmYarnIssues[1].message, /未定义脚本 "typecheck"/);
});

test('summarizeGateFailureOutput 与 extractFailedGateResults：精准提炼失败原因并忽略通过项', () => {
    const npmMissingScriptTail = [
        'npm error Lifecycle script `test` failed with error:',
        'npm error workspace dsh-writer-domain@0.1.0',
        'npm error location F:\\workspace_2\\writer-in-dsh\\packages\\writer-domain',
        'npm error Missing script: "test"',
        'npm error',
        'npm error To see a list of scripts, run:',
        'npm error   npm run --workspace=dsh-writer-domain@0.1.0',
    ].join('\n');

    assert.equal(
        summarizeGateFailureOutput(npmMissingScriptTail),
        'npm error Missing script: "test"',
    );

    const tsFailureTail = [
        '> tsc --noEmit',
        'packages/writer-domain/src/consistency.ts(57,10): error TS2322: Type string is not assignable to number.',
    ].join('\n');
    assert.match(summarizeGateFailureOutput(tsFailureTail), /error TS2322/);

    const failed = extractFailedGateResults({
        status: 'REPAIR_FAILED',
        gateResults: [
            {
                command: 'npm run build',
                exitCode: 0,
                passed: true,
                timedOut: false,
                durationMs: 90,
            },
            {
                command: 'npm test -w packages/writer-domain',
                exitCode: 1,
                passed: false,
                timedOut: false,
                durationMs: 1474,
                outputTail: npmMissingScriptTail,
            },
        ],
    });
    assert.equal(failed.length, 1);
    assert.equal(failed[0].command, 'npm test -w packages/writer-domain');
    assert.equal(failed[0].exitCode, 1);
    assert.match(failed[0].outputTail ?? '', /Missing script: "test"/);
});

test('runGateChecks：门禁失败时将精简输出尾部写入日志，通过时保持简洁不刷屏', async () => {
    const logs = [];
    const results = await runGateChecks(['ok-cmd', 'fail-cmd'], {
        cwd: process.cwd(),
        timeoutMs: 5000,
        log: (line) => logs.push(line),
        run: async (command, opts) => {
            if (command === 'ok-cmd') {
                opts.onLine?.('all 120 tests passed', 'stdout');
                return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
            }
            for (let i = 1; i <= 35; i++) {
                opts.onLine?.(`failure detail line ${String(i)}`, 'stderr');
            }
            return { code: 1, stdout: '', stderr: '', timedOut: false, aborted: false };
        },
    });
    assert.equal(results.length, 2);
    assert.equal(results[0].passed, true);
    assert.equal(results[1].passed, false);
    assert.ok(!logs.some((line) => line.includes('all 120 tests passed')));
    assert.ok(logs.some((line) => line.includes('失败输出末尾（显示最后 30 / 35 行）')));
    assert.ok(!logs.some((line) => line.includes('failure detail line 5')));
    assert.ok(logs.some((line) => line.includes('  | failure detail line 6')));
    assert.ok(logs.some((line) => line.includes('  | failure detail line 35')));
});

test('orchestrator 提示词包含门禁命令核实纪律', async () => {
    const prompt = await renderAuditTemplate('orchestrator', {
        auditId: '20261203-120000-repo',
        baseRevision: 'b'.repeat(40),
        scope: '.',
        vcsType: 'git',
        trigger: 'manual',
        auditMode: 'economy',
        deadlineAt: '2026-12-03T13:00:00Z',
        reportPath: '.ai-review/audits/20261203-120000-repo/audit.md',
        executionMode: 'session',
        availableRunners: ['codex', 'dsh-subagent'],
        stageFallbackPolicy: 'on_failure',
        ownerRouting: { defaultOwner: 'tester' },
        history: { counts: { open: 0 } },
        focus: [],
        extraRequirements: [],
    });
    assert.match(prompt, /门禁命令核实纪律/);
    assert.match(prompt, /只读静态预检/);
});
