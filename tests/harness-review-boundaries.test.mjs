import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
    chmod,
    link,
    mkdtemp,
    readFile,
    realpath,
    symlink,
    writeFile,
    mkdir,
    rm,
    stat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AuditStageSession } from '../packages/dsh-plugin/dist/host/audit/stage-session.js';
import {
    auditFiles,
    AuditFilesRollbackError,
} from '../packages/dsh-plugin/dist/host/store/audit-files.js';
import {
    assertStageArtifacts,
    cleanAuditRootFiles,
    createArtifactDirectory,
    publishStageArtifacts,
} from '../packages/dsh-plugin/dist/host/store/stage-artifacts.js';
import { AuditStopUnknown } from '../packages/dsh-plugin/dist/host/audit/stage-runner.js';
import {
    GitAdapter,
    classifySvnApprovalPatch,
    git,
    svn,
} from '../packages/dsh-plugin/dist/host/vcs/index.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/store/shared-facts.js';
import {
    commandExists,
    runProcess,
    runProcessBuffer,
} from '../packages/dsh-plugin/dist/host/runtime/shell.js';
import { ManagedDelivery } from '../packages/dsh-plugin/dist/managed/managed-delivery.js';
import { cloneEmptySvnRepo, createGitFixture, runCommand, testConcurrency } from './helpers.mjs';
import { reviewFixture } from './fixtures/contract.mjs';
import { pathToFileURL } from 'node:url';

const scanTask = { taskScope: ['src'], scenarios: [], questions: [], constraints: [] };
const verifyTask = {
    items: [
        {
            subjectId: 'math',
            question: '核实 src/math.js:1 add 函数是否存在可达行为缺陷',
            navigation: [{ path: 'src/math.js', line: 1 }],
            requirementIndexes: [],
        },
    ],
};
const emptyPublication = { findings: [], coverage: [], requirements: [], history: [] };
const scanOutput = {
    leads: [
        {
            leadId: 'math',
            entry: 'add',
            path: 'src/math.js',
            line: 1,
            precondition: '调用函数',
            expected: '返回两数之和',
            impact: '返回错误差值',
        },
    ],
    coverage: ['src/math.js'],
    limits: [],
};

async function createStageFixture(t, executor) {
    const root = await createGitFixture();
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(root, '.ai-review/reviewers.yml'),
        'default_owner: tester\nrules: []\n',
        'utf8',
    );
    runCommand('git', ['add', '.ai-review'], root);
    runCommand('git', ['commit', '-qm', 'init reviewers'], root);
    const vcs = new GitAdapter(root);
    const store = new ReviewStore(root);
    const baseRevision = await vcs.getCurrentBase();
    const session = new AuditStageSession({
        auditId: '20261126-120000-test',
        root,
        scope: '.',
        baseRevision,
        trigger: 'manual',
        owner: 'tester',
        note: '',
        deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        vcs,
        store,
        source: await GitHeadCandidateSource.create(root),
        stageExecutors: ['codex', 'dsh-subagent'],
        executor,
    });
    return {
        session,
        root,
        vcs,
        store,
        run: (stage, task) => {
            const sig = new AbortController().signal;
            if (stage === 'scan') return session.runScan(task, sig);
            if (stage === 'verify') return session.runVerify(task, sig);
            return session.runPatch(task, sig);
        },
    };
}

describe('harness-review-boundaries 前半段并发', { concurrency: testConcurrency(4) }, () => {
    test('审查阶段使用真实 cwd 自主读取超过旧上限的大文件，提示词不装载源码', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true }));
        await mkdir(path.join(root, '.ai-review'), { recursive: true });
        await writeFile(
            path.join(root, '.ai-review/reviewers.yml'),
            'default_owner: tester\nrules: []\n',
            'utf8',
        );
        await writeFile(
            path.join(root, 'src/large.txt'),
            'x'.repeat(150_000) + '\nread-marker-中文\n',
        );
        runCommand('git', ['add', '-A'], root);
        runCommand('git', ['commit', '-qm', 'large file'], root);
        const vcs = new GitAdapter(root);
        const baseRevision = await vcs.getCurrentBase();
        const session = new AuditStageSession({
            auditId: '20261126-120000-large',
            root,
            scope: '.',
            baseRevision,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source: await GitHeadCandidateSource.create(root),
            stageExecutors: ['codex'],
            executor: async (input) => {
                assert.equal(input.cwd, root);
                assert.doesNotMatch(input.prompt, /固定基线只读视图|read-marker-中文/);
                const text = await readFile(path.join(input.cwd, 'src/large.txt'), 'utf8');
                assert.ok(text.length > 150_000);
                assert.ok(text.endsWith('read-marker-中文\n'));
                return { ok: true, output: scanOutput, executorUsed: 'codex' };
            },
        });
        const res = await session.runScan(scanTask, new AbortController().signal);
        assert.equal(res.ok, true);
        assert.equal(res.leads.length, 1);
    });

    test('I18 软引导 + Host 强还原：子阶段实验改写被彻底还原、.ai-review/.tmp 被清空且篡改源码不能冒充基线证据', async (t) => {
        const fixture = await createStageFixture(t, async (input) => {
            if (input.stage === 'scan')
                return { ok: true, output: scanOutput, executorUsed: 'codex' };
            await writeFile(path.join(input.cwd, 'src/math.js'), 'export const add = () => 999;\n');
            await mkdir(path.join(input.cwd, '.ai-review', '.tmp'), { recursive: true });
            await writeFile(
                path.join(input.cwd, '.ai-review', '.tmp', 'scratch.txt'),
                'temp scratch',
            );
            return {
                ok: true,
                executorUsed: 'codex',
                output: {
                    results: [
                        {
                            subjectId: 'math',
                            verdict: 'confirmed',
                            reason: '实验现象',
                            evidence: [
                                {
                                    path: 'src/math.js',
                                    line: 1,
                                    excerpt: 'export const add = () => 999;',
                                    reason: '实验文件',
                                },
                            ],
                        },
                    ],
                },
            };
        });
        const original = await readFile(path.join(fixture.root, 'src/math.js'), 'utf8');
        const mode = (await stat(path.join(fixture.root, 'src/math.js'))).mode;
        await fixture.run('scan', scanTask);
        const verdict = await fixture.run('verify', verifyTask);
        assert.equal(verdict.ok, true);
        assert.equal(verdict.completedResults[0].verdict, 'insufficient_evidence');
        assert.equal(await readFile(path.join(fixture.root, 'src/math.js'), 'utf8'), original);
        assert.equal((await stat(path.join(fixture.root, 'src/math.js'))).mode, mode);
        await assert.rejects(stat(path.join(fixture.root, '.ai-review', '.tmp', 'scratch.txt')));
    });

    for (const failure of [false, true])
        test(`子阶段失败或未完成初审时安全隔离且阻断非法发布（执行器${failure ? '抛异常' : '返回失败'}）`, async (t) => {
            const stageStates = [];
            const root = await createGitFixture();
            t.after(() => rm(root, { recursive: true, force: true }));
            await mkdir(path.join(root, '.ai-review'), { recursive: true });
            await writeFile(
                path.join(root, '.ai-review/reviewers.yml'),
                'default_owner: tester\nrules: []\n',
                'utf8',
            );
            runCommand('git', ['add', '.ai-review'], root);
            runCommand('git', ['commit', '-qm', 'init reviewers'], root);
            const vcs = new GitAdapter(root);
            const session = new AuditStageSession({
                auditId: '20261126-120000-fail',
                root,
                scope: '.',
                baseRevision: await vcs.getCurrentBase(),
                trigger: 'manual',
                owner: 'tester',
                note: '',
                deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
                vcs,
                store: new ReviewStore(root),
                source: await GitHeadCandidateSource.create(root),
                stageExecutors: ['codex'],
                onStageStateChange: async (active) => {
                    stageStates.push(active);
                },
                executor: async () => {
                    if (failure) throw new Error('执行器异常');
                    return { ok: false, reason: 'runner_failed', diagnostic: '子进程失败' };
                },
            });
            if (failure) {
                await assert.rejects(
                    session.runScan(scanTask, new AbortController().signal),
                    /执行器异常/,
                );
            } else {
                const res = await session.runScan(scanTask, new AbortController().signal);
                assert.equal(res.ok, false);
            }
            assert.deepEqual(stageStates, [true, false]);
            await assert.rejects(
                session.publish(emptyPublication, new AbortController().signal),
                /至少需要完成一次初审/,
            );
        });

    test('UTF-8 JSON 跨输出 chunk 保留中文原文', async () => {
        const lines = [];
        const program = String.raw`const b=Buffer.from(JSON.stringify({excerpt:'中文证据'})+'\n');const i=b.indexOf(Buffer.from('中'));process.stdout.write(b.subarray(0,i+1));setTimeout(()=>process.stdout.end(b.subarray(i+1)),30);`;
        const result = await runProcess(process.execPath, ['-e', program], {
            cwd: process.cwd(),
            timeoutMs: 10_000,
            killTreeOnExit: true,
            onLine: (line) => lines.push(line),
        });
        assert.equal(result.code, 0, JSON.stringify(result));
        assert.equal(result.processTreeStopped, true);
        assert.equal(JSON.parse(lines[0]).excerpt, '中文证据');
    });

    for (const mode of ['normal', 'timeout', 'cancel'])
        test(`原生进程组结束并清理遗留子进程：${mode}`, async () => {
            const controller = new AbortController();
            // POSIX 上 detached:true 会调用 setsid() 脱离父进程组，与 SPEC §5.3 的 POSIX 进程组契约相悖；Windows 下需 detached:true 保持在 Job Object 内越过父退出
            const program = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:process.platform==='win32'});console.log(child.pid);child.unref();${mode === 'normal' ? '' : 'setInterval(()=>{},1000);'}`;
            let timer;
            if (mode === 'cancel') timer = setTimeout(() => controller.abort(), 1500);
            try {
                const result = await runProcess(process.execPath, ['-e', program], {
                    cwd: process.cwd(),
                    killTreeOnExit: true,
                    timeoutMs: mode === 'timeout' ? 400 : 10_000,
                    signal: controller.signal,
                    ...(mode === 'cancel'
                        ? {
                              onLine: () => {
                                  clearTimeout(timer);
                                  controller.abort();
                              },
                          }
                        : {}),
                });
                assert.equal(result.processTreeStopped, true, JSON.stringify(result));
                assert.equal(result.timedOut, mode === 'timeout');
                assert.equal(result.aborted, mode === 'cancel');
                const pid = Number(result.stdout.trim());
                assert.ok(pid > 0, JSON.stringify(result));
                assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
            } finally {
                clearTimeout(timer);
            }
        });

    test('I18 / D02：patch 阶段未复核拒绝、畸形 optionId 不占死 2 方案名额、禁止修改 .ai-review 路径', async (t) => {
        let callIdx = 0;
        const fixture = await createStageFixture(t, async (input) => {
            if (input.stage === 'scan')
                return { ok: true, output: scanOutput, executorUsed: 'codex' };
            if (input.stage === 'verify') {
                return {
                    ok: true,
                    executorUsed: 'codex',
                    output: {
                        results: [
                            {
                                subjectId: 'math',
                                verdict: 'confirmed',
                                reason: '确认运算符写反',
                                evidence: [
                                    {
                                        path: 'src/math.js',
                                        line: 1,
                                        excerpt: 'export const add = (a, b) => a - b;',
                                        reason: '减号',
                                    },
                                ],
                            },
                        ],
                    },
                };
            }
            callIdx += 1;
            if (callIdx === 1) {
                // 第一次返回畸形 optionId：不应占用 2 方案名额
                return {
                    ok: true,
                    executorUsed: 'codex',
                    output: {
                        results: [
                            {
                                subjectId: 'math',
                                status: 'ready',
                                optionId: 'INVALID_ID!',
                                patchPath: 'x.patch',
                                summary: 'bad',
                                tradeoff: 't',
                                confidence: 80,
                                humanDecisions: [],
                                reason: 'r',
                            },
                        ],
                    },
                };
            }
            const patchFile = path.join(input.artifactDir, `opt-${callIdx}.patch`);
            const realRoot = await realpath(fixture.root);
            const patchRel = path.relative(realRoot, patchFile);
            if (callIdx === 2) {
                // 第二次返回越界路径（.ai-review/reviewers.yml）
                await writeFile(
                    patchFile,
                    'diff --git a/.ai-review/reviewers.yml b/.ai-review/reviewers.yml\n--- a/.ai-review/reviewers.yml\n+++ b/.ai-review/reviewers.yml\n@@ -1 +1 @@\n-default_owner: tester\n+default_owner: evil\n',
                    'utf8',
                );
                return {
                    ok: true,
                    executorUsed: 'codex',
                    output: {
                        results: [
                            {
                                subjectId: 'math',
                                status: 'ready',
                                optionId: 'opt-evil',
                                patchPath: patchRel,
                                summary: 'evil',
                                tradeoff: 't',
                                confidence: 80,
                                humanDecisions: [],
                                reason: 'r',
                            },
                        ],
                    },
                };
            }
            // 第三、四次返回两个合法互斥方案，仍能成功占满 2 方案名额
            const to =
                callIdx === 3
                    ? 'export const add = (a, b) => a + b;'
                    : 'export const add = (a, b) => Number(a) + Number(b);';
            await writeFile(
                patchFile,
                `diff --git a/src/math.js b/src/math.js\n--- a/src/math.js\n+++ b/src/math.js\n@@ -1 +1 @@\n-export const add = (a, b) => a - b;\n+${to}\n`,
                'utf8',
            );
            return {
                ok: true,
                executorUsed: 'codex',
                output: {
                    results: [
                        {
                            subjectId: 'math',
                            status: 'ready',
                            optionId: callIdx === 3 ? 'opt-a' : 'opt-b',
                            title: callIdx === 3 ? '直接修正' : '显式数值转换',
                            patchPath: patchRel,
                            summary: '修复加法',
                            tradeoff: '权衡说明',
                            confidence: 90,
                            humanDecisions: [],
                            reason: 'ok',
                        },
                    ],
                },
            };
        });
        const patchTask = {
            items: [
                {
                    subjectId: 'math',
                    auditType: 'bugfix',
                    allowedPaths: ['src/math.js'],
                    gateCommands: ['node --version'],
                    acceptance: ['加法正确'],
                },
            ],
        };
        await fixture.run('scan', scanTask);
        const beforeVerify = await fixture.run('patch', patchTask);
        assert.equal(beforeVerify.ok, false);
        assert.match(beforeVerify.completedResults[0].diagnostic, /独立复核确认/);
        await fixture.run('verify', verifyTask);

        const badOpt = await fixture.run('patch', patchTask);
        assert.equal(badOpt.ok, false);
        assert.match(badOpt.completedResults[0].diagnostic, /optionId/);

        const evilPath = await fixture.run('patch', patchTask);
        assert.equal(evilPath.ok, false);
        assert.match(evilPath.completedResults[0].diagnostic, /允许范围之外|禁止路径/);

        const optA = await fixture.run('patch', patchTask);
        assert.equal(optA.ok, true, JSON.stringify(optA));
        assert.equal(optA.completedResults[0].registeredCount, 1);

        const optB = await fixture.run('patch', patchTask);
        assert.equal(optB.ok, true, JSON.stringify(optB));
        assert.equal(optB.completedResults[0].registeredCount, 2);

        const overLimit = await fixture.run('patch', patchTask);
        assert.equal(overLimit.ok, false);
        assert.match(overLimit.completedResults[0].diagnostic, /已达上限/);
    });
});

test('R08 回归 (I17 / I18 / SPEC §5.4): 外部执行器污染工作区并失败后，降级至 dsh-subagent 前必须先核验基线并还原业务改动与 .tmp/', async (t) => {
    const root = await createGitFixture();
    const binDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-r08-bin-'));
    const origPath = process.env.PATH ?? '';
    t.after(async () => {
        process.env.PATH = origPath;
        await rm(binDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
        await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    });

    await mkdir(path.join(root, '.ai-review'), { recursive: true });
    await writeFile(
        path.join(root, '.ai-review/reviewers.yml'),
        'default_owner: tester\nrules: []\n',
        'utf8',
    );
    runCommand('git', ['add', '.ai-review'], root);
    runCommand('git', ['commit', '-qm', 'init reviewers'], root);

    const originalMath = await readFile(path.join(root, 'src/math.js'), 'utf8');
    const vcs = new GitAdapter(root);
    const store = new ReviewStore(root);
    const baseRevision = await vcs.getCurrentBase();

    const probeFile = path.join(binDir, 'subagent-probe.json');
    const modeFile = path.join(binDir, 'codex-mode.txt');
    const codexScript = path.join(binDir, 'fake-codex.mjs');
    const subagentScript = path.join(binDir, 'fake-subagent.mjs');

    await writeFile(
        codexScript,
        [
            'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
            'import { execFileSync } from "node:child_process";',
            'import path from "node:path";',
            'process.stdin.on("error", () => {});',
            'process.stdin.resume();',
            `const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
            'writeFileSync(path.join(process.cwd(), "src", "math.js"), "export const add = () => 777;\\n", "utf8");',
            'writeFileSync(path.join(process.cwd(), "src", "codex-dirty.txt"), "dirty leftover\\n", "utf8");',
            'mkdirSync(path.join(process.cwd(), ".ai-review", ".tmp"), { recursive: true });',
            'writeFileSync(path.join(process.cwd(), ".ai-review", ".tmp", "leftover.txt"), "temp leftover\\n", "utf8");',
            'if (mode === "drift") {',
            '  execFileSync("git", ["add", "src/math.js"], { cwd: process.cwd() });',
            '  execFileSync("git", ["commit", "-qm", "illegal commit by external runner"], { cwd: process.cwd() });',
            '  process.exit(1);',
            '}',
            'if (mode === "invalid_json") {',
            '  console.log("not-valid-json-output");',
            '  process.exit(0);',
            '}',
            'console.error("simulated codex failure");',
            'process.exit(1);',
        ].join('\n'),
        'utf8',
    );

    await writeFile(
        subagentScript,
        [
            'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
            'import path from "node:path";',
            'const snapshot = {',
            '  mathContent: readFileSync(path.join(process.cwd(), "src", "math.js"), "utf8"),',
            '  dirtyFileExists: existsSync(path.join(process.cwd(), "src", "codex-dirty.txt")),',
            '  tmpDirExists: existsSync(path.join(process.cwd(), ".ai-review", ".tmp")),',
            '};',
            `writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify(snapshot), "utf8");`,
            'process.stdin.resume();',
            'process.stdin.on("end", () => {',
            '  console.log(JSON.stringify({ structured_output: { leads: [], coverage: ["src"], limits: [] } }));',
            '});',
        ].join('\n'),
        'utf8',
    );

    if (process.platform === 'win32') {
        await writeFile(
            path.join(binDir, 'codex.cmd'),
            `@echo off\r\n"${process.execPath}" "${codexScript}" %*\r\n`,
            'utf8',
        );
    } else {
        const shPath = path.join(binDir, 'codex');
        await writeFile(
            shPath,
            `#!/bin/sh\nexec "${process.execPath}" "${codexScript}" "$@"\n`,
            'utf8',
        );
        await chmod(shPath, 0o755);
    }
    process.env.PATH = `${binDir}${path.delimiter}${origPath}`;

    const session = new AuditStageSession({
        auditId: '20261130-120000-r08',
        root,
        scope: '.',
        baseRevision,
        trigger: 'manual',
        owner: 'tester',
        note: '',
        deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        vcs,
        store,
        source: await GitHeadCandidateSource.create(root),
        stageExecutors: ['codex'],
        dshCommand: `"${process.execPath}" "${subagentScript}"`,
    });

    // 1) 外部执行器退出码非 0 与非法 JSON 两种失败路径：降级至 dsh-subagent 启动瞬间工作区已干净且 .tmp/ 不存在
    for (const [idx, mode] of ['exit_nonzero', 'invalid_json'].entries()) {
        await rm(probeFile, { force: true });
        await writeFile(modeFile, mode, 'utf8');
        const res = await session.runScan(scanTask, new AbortController().signal);
        assert.equal(res.ok, true, `mode=${mode}: ${JSON.stringify(res)}`);
        assert.equal(res.executorUsed, 'dsh-subagent');
        assert.equal(res.degradedFrom, 'codex');
        assert.deepEqual(
            [...session.getFailedRunners().keys()],
            idx === 0 ? [] : ['codex'],
            `mode=${mode}: 外部执行器连续两次失败/非法输出后应触发会话级熔断`,
        );

        const observed = JSON.parse(await readFile(probeFile, 'utf8'));
        assert.equal(
            observed.mathContent,
            originalMath,
            `mode=${mode}: 降级启动前业务文件必须已还原`,
        );
        assert.equal(
            observed.dirtyFileExists,
            false,
            `mode=${mode}: 降级启动前未追踪业务文件必须已清除`,
        );
        assert.equal(observed.tmpDirExists, false, `mode=${mode}: 降级启动前 .tmp/ 目录必须已清除`);
    }

    // 2) P2-2 回归：patch 阶段外部执行器在 artifactDir 遗留半成品文件后失败触发降级时，beforeFallback 必须清空 artifactDir 内残留并保留目录本身
    let observedArtifactEntriesDuringFallback = null;
    let observedArtifactDirExists = false;
    const patchSession = new AuditStageSession({
        auditId: '20261130-120100-r08-patch',
        root,
        scope: '.',
        baseRevision,
        trigger: 'manual',
        owner: 'tester',
        note: '',
        deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        vcs,
        store,
        source: await GitHeadCandidateSource.create(root),
        stageExecutors: ['codex'],
        executor: async (req) => {
            if (req.stage === 'scan')
                return { ok: true, output: scanOutput, executorUsed: 'codex' };
            if (req.stage === 'verify') {
                return {
                    ok: true,
                    executorUsed: 'codex',
                    output: {
                        results: [
                            {
                                subjectId: 'math',
                                verdict: 'confirmed',
                                reason: '确认运算符写反',
                                evidence: [
                                    {
                                        path: 'src/math.js',
                                        line: 1,
                                        excerpt: 'export const add = (a, b) => a - b;',
                                        reason: '减号',
                                    },
                                ],
                            },
                        ],
                    },
                };
            }
            // 模拟外部执行器在 patch artifactDir 写入半成品文件并失败，随后触发 beforeFallback
            await writeFile(
                path.join(req.artifactDir, 'half-written.patch'),
                'corrupted partial diff\n',
                'utf8',
            );
            await writeFile(
                path.join(req.cwd, 'src/math.js'),
                'export const add = () => 888;\n',
                'utf8',
            );
            await req.beforeFallback?.();
            const dirStat = await stat(req.artifactDir);
            observedArtifactDirExists = dirStat.isDirectory();
            const { readdir } = await import('node:fs/promises');
            observedArtifactEntriesDuringFallback = await readdir(req.artifactDir);
            return {
                ok: true,
                executorUsed: 'dsh-subagent',
                degradedFrom: 'codex',
                output: {
                    results: [
                        {
                            subjectId: 'math',
                            status: 'blocked',
                            optionId: 'opt-a',
                            patchPath: '',
                            summary: 'blocked',
                            tradeoff: 'n/a',
                            confidence: 50,
                            humanDecisions: [],
                            reason: 'test',
                        },
                    ],
                },
            };
        },
    });
    await patchSession.runScan(scanTask, new AbortController().signal);
    await patchSession.runVerify(verifyTask, new AbortController().signal);
    const patchRes = await patchSession.runPatch(
        {
            items: [
                {
                    subjectId: 'math',
                    auditType: 'bugfix',
                    allowedPaths: ['src/math.js'],
                    gateCommands: ['node --version'],
                    acceptance: ['ok'],
                },
            ],
        },
        new AbortController().signal,
    );
    assert.equal(patchRes.ok, true);
    assert.equal(observedArtifactDirExists, true, 'beforeFallback 必须保留 artifactDir 目录本身');
    assert.deepEqual(
        observedArtifactEntriesDuringFallback,
        [],
        'beforeFallback 必须清空 patch artifactDir 中的失败半成品文件',
    );

    // 3) P1-2 回归：外部执行器非法推进提交导致基线漂移：使用未熔断的独立会话触发外部执行器，降级前核验必须拦截，绝不启动 dsh-subagent、不误还原漂移现场、不泄漏 activeWork 与 stageProcessActive
    const driftStageStates = [];
    const driftSession = new AuditStageSession({
        auditId: '20261130-120200-r08-drift',
        root,
        scope: '.',
        baseRevision,
        trigger: 'manual',
        owner: 'tester',
        note: '',
        deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        vcs,
        store,
        source: await GitHeadCandidateSource.create(root),
        stageExecutors: ['codex'],
        dshCommand: `"${process.execPath}" "${subagentScript}"`,
        onStageStateChange: async (active) => {
            driftStageStates.push(active);
        },
    });
    await rm(probeFile, { force: true });
    await writeFile(modeFile, 'drift', 'utf8');
    await assert.rejects(
        driftSession.runScan(scanTask, new AbortController().signal),
        /基线已漂移/,
    );
    await assert.rejects(stat(probeFile), '基线漂移中止降级时绝不能启动 dsh-subagent');
    assert.equal(
        await readFile(path.join(root, 'src/codex-dirty.txt'), 'utf8'),
        'dirty leftover\n',
        '基线漂移中止降级时 catch 不得绕过基线校验强行还原漂移现场',
    );
    assert.equal(
        await readFile(path.join(root, '.ai-review', '.tmp', 'leftover.txt'), 'utf8'),
        'temp leftover\n',
        '基线漂移中止降级时不得清理 .ai-review/.tmp 破坏现场',
    );
    assert.deepEqual(
        driftStageStates,
        [true, false],
        '基线漂移中止降级后不得泄漏 stageProcessActive',
    );
    // 再次调用阶段应命中基线漂移而非串行独占冲突，证明 activeWork 已正确释放
    await assert.rejects(
        driftSession.runScan(scanTask, new AbortController().signal),
        /审查基线已漂移/,
    );
});

describe('harness-review-boundaries 后半段并发', { concurrency: testConcurrency(4) }, () => {
    for (const mode of ['normal', 'timeout', 'cancel'])
        test(`R04 回归 (AC-RUNNER-01): runProcessBuffer 清理残留后代进程并保留精确二进制 stdout：${mode}`, async () => {
            const controller = new AbortController();
            const headerHex = '00ff80fe0d0a';
            const tailHex = '000102ff';
            // POSIX 下 detached:true 会调用 setsid() 脱离父进程组，Windows 下需 detached:true 越过父进程退出验证 Job Object 清理
            const program = [
                `const { spawn } = require('node:child_process');`,
                `const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: process.platform === 'win32' });`,
                `const payload = Buffer.concat([Buffer.from('${headerHex}', 'hex'), Buffer.from(String(child.pid) + '\\n', 'ascii'), Buffer.from('${tailHex}', 'hex')]);`,
                `process.stdout.write(payload);`,
                `child.unref();`,
                mode === 'normal' ? '' : 'setInterval(()=>{},1000);',
            ].join('');
            let timer;
            if (mode === 'cancel') timer = setTimeout(() => controller.abort(), 350);
            try {
                const result = await runProcessBuffer(process.execPath, ['-e', program], {
                    cwd: process.cwd(),
                    killTreeOnExit: true,
                    timeoutMs: mode === 'timeout' ? 350 : 10_000,
                    signal: controller.signal,
                });
                assert.equal(
                    result.processTreeStopped,
                    true,
                    JSON.stringify({ ...result, stdoutLen: result.stdout.length }),
                );
                assert.equal(result.timedOut, mode === 'timeout');
                assert.equal(result.aborted, mode === 'cancel');
                assert.equal(Buffer.isBuffer(result.stdout), true);
                const header = Buffer.from(headerHex, 'hex');
                const tail = Buffer.from(tailHex, 'hex');
                assert.equal(
                    result.stdout.subarray(0, header.length).equals(header),
                    true,
                    '二进制前缀字节必须逐字节保真',
                );
                const nlIdx = result.stdout.indexOf(0x0a, header.length);
                assert.ok(nlIdx > header.length, '必须完整收到二进制载荷中的 PID 行');
                const pid = Number(result.stdout.subarray(header.length, nlIdx).toString('ascii'));
                assert.ok(pid > 0, `提取的后代 PID 无效: ${pid}`);
                if (mode === 'normal') {
                    assert.equal(result.code, 0);
                    assert.equal(
                        result.stdout.subarray(nlIdx + 1).equals(tail),
                        true,
                        '二进制尾部字节必须逐字节保真且无额外输出',
                    );
                }
                assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
            } finally {
                clearTimeout(timer);
            }
        });

    test('R04 回归 (AC-RUNNER-01): 核心 VCS 入口 git() / svn() 与 ManagedDelivery.deliver 启用进程树停止保障且保持非零退出码语义', async (t) => {
        const root = await createGitFixture();
        const remote = await mkdtemp(path.join(os.tmpdir(), 'dcr-r04-remote-'));
        t.after(async () => {
            await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
            await rm(remote, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
        });

        // 1) 真实 git() 返回 processTreeStopped === true，且正常非零退出码（git diff --quiet 返回 1）语义不受影响
        const headRes = await git(root, ['rev-parse', 'HEAD']);
        assert.equal(headRes.code, 0, JSON.stringify(headRes));
        assert.equal(headRes.processTreeStopped, true);

        await writeFile(
            path.join(root, 'src/math.js'),
            'export const add = (a, b) => a + b;\n',
            'utf8',
        );
        const diffQuiet = await git(root, ['diff', '--quiet']);
        assert.equal(diffQuiet.code, 1, 'git diff --quiet 存在改动时必须保持退出码 1');
        assert.equal(diffQuiet.processTreeStopped, true);
        runCommand('git', ['add', '-A'], root);
        runCommand('git', ['commit', '-qm', 'fix add'], root);
        const commit = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        // 2) 真实 svn() 同样返回 processTreeStopped === true
        if (commandExists('svn') && commandExists('svnadmin')) {
            const svnBase = await mkdtemp(path.join(os.tmpdir(), 'dcr-r04-svn-'));
            t.after(() =>
                rm(svnBase, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }),
            );
            const svnRepo = path.join(svnBase, 'repo');
            const svnWc = path.join(svnBase, 'wc');
            await cloneEmptySvnRepo(svnRepo);
            runCommand('svn', ['checkout', pathToFileURL(svnRepo).href, svnWc], svnBase);
            const infoRes = await svn(svnWc, ['info', '--show-item', 'revision']);
            assert.equal(infoRes.code, 0, JSON.stringify(infoRes));
            assert.equal(infoRes.processTreeStopped, true);
        }

        // 3) classifySvnApprovalPatch 在 processTreeStopped === false 时 fail-closed 为 unknown
        assert.equal(
            classifySvnApprovalPatch({
                code: 0,
                signal: null,
                timedOut: false,
                aborted: false,
                stdout: 'U src/math.js\n',
                stderr: '',
                processTreeStopped: false,
            }),
            'unknown',
        );

        // 4) ManagedDelivery.deliver 在推送钩子派生残留后台子进程时，交付结束后确认该子进程已被进程树清理
        runCommand('git', ['init', '--bare', '-q', remote], root);
        runCommand('git', ['remote', 'add', 'origin', remote], root);
        const target = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
        runCommand('git', ['push', '-qu', 'origin', `${commit}~1:refs/heads/${target}`], root);

        const pidFile = path.join(remote, 'stray-pid.txt');
        const hookScript = path.join(remote, 'spawn-stray.mjs');
        await writeFile(
            hookScript,
            [
                'import { spawn } from "node:child_process";',
                'import { writeFileSync } from "node:fs";',
                'const stray = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", detached: process.platform === "win32" });',
                `writeFileSync(${JSON.stringify(pidFile)}, String(stray.pid), "utf8");`,
                'stray.unref();',
            ].join('\n'),
            'utf8',
        );
        const hooksDir = path.join(root, '.git', 'hooks');
        await mkdir(hooksDir, { recursive: true });
        const prePushHook = path.join(hooksDir, 'pre-push');
        await writeFile(
            prePushHook,
            `#!/bin/sh\n"${process.execPath.replaceAll('\\', '/')}" "${hookScript.replaceAll('\\', '/')}"\n`,
            'utf8',
        );
        await chmod(prePushHook, 0o755);

        const delivery = new ManagedDelivery({ root, type: 'git', target });
        const delivered = await delivery.deliver(commit);
        assert.equal(delivered.state, 'delivered', JSON.stringify(delivered));
        const strayPid = Number((await readFile(pidFile, 'utf8')).trim());
        assert.ok(strayPid > 0, 'pre-push 钩子必须实际派生了后台子进程');
        assert.throws(
            () => process.kill(strayPid, 0),
            { code: 'ESRCH' },
            'ManagedDelivery.deliver 完成后必须已终止并等待全部后代进程退出',
        );
    });

    function buildMinimalReview(id, title, overrides = {}) {
        const slug = id.split('/')[1] ?? id;
        return reviewFixture(slug, { title, ...overrides });
    }

    test('R03 回归 (I12 / AC-SECURITY-01): 既有 review.md 或父目录指向仓外符号链接/硬链接时拒绝写入且仓外目标完好无损', async (t) => {
        const root = await createGitFixture();
        const outside = await mkdtemp(path.join(os.tmpdir(), 'dcr-r03-outside-'));
        t.after(async () => {
            await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
            await rm(outside, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
        });

        const sentinel = buildMinimalReview('2026-11/escape-issue', '仓外原始内容');
        const outsideReview = path.join(outside, 'review.md');
        await writeFile(outsideReview, sentinel, 'utf8');

        // 1) 父目录被替换为指向仓外目录的符号链接 / junction
        await mkdir(path.join(root, '.ai-review/2026-11'), { recursive: true });
        const dirLink = path.join(root, '.ai-review/2026-11/escape-issue');
        await symlink(outside, dirLink, process.platform === 'win32' ? 'junction' : 'dir');

        const reportPath = '.ai-review/audits/20261130-r03-sym/audit.md';
        await assert.rejects(
            publishStageArtifacts(
                root,
                reportPath,
                '# audit\n',
                [
                    {
                        id: '2026-11/escape-issue',
                        title: '覆盖尝试',
                        patch: '',
                        review: buildMinimalReview('2026-11/escape-issue', '被篡改', {
                            recordRevision: 2,
                        }),
                        expectedReview: sentinel,
                    },
                ],
                async () => {},
            ),
            /禁止路径重定向/,
        );
        assert.equal(
            await readFile(outsideReview, 'utf8'),
            sentinel,
            '父目录符号链接逃逸被拒绝后仓外文件必须完好无损',
        );
        await assert.rejects(
            stat(path.join(root, reportPath)),
            '发布中途失败后先写入的报告必须已回滚删除',
        );

        // 2) 叶子 review.md 为指向仓外的硬链接（nlink > 1）或文件符号链接（视操作系统权限）
        const outsideLeaf = path.join(outside, 'leaf-secret.md');
        await writeFile(outsideLeaf, sentinel, 'utf8');
        const hardlinkDir = path.join(root, '.ai-review/2026-11/hardlink-issue');
        await mkdir(hardlinkDir, { recursive: true });
        let hardlinked = false;
        try {
            await link(outsideLeaf, path.join(hardlinkDir, 'review.md'));
            hardlinked = true;
        } catch (err) {
            if (err?.code !== 'EXDEV') throw err;
        }
        if (hardlinked) {
            await assert.rejects(
                publishStageArtifacts(
                    root,
                    '.ai-review/audits/20261130-r03-hl/audit.md',
                    '# audit\n',
                    [
                        {
                            id: '2026-11/hardlink-issue',
                            title: '硬链接覆盖',
                            patch: '',
                            review: buildMinimalReview('2026-11/hardlink-issue', '被篡改', {
                                recordRevision: 2,
                            }),
                            expectedReview: sentinel,
                        },
                    ],
                    async () => {},
                ),
                /禁止路径重定向/,
            );
            assert.equal(
                await readFile(outsideLeaf, 'utf8'),
                sentinel,
                '硬链接叶子文件被拒绝后仓外目标必须完好无损',
            );
        }

        const leafSymDir = path.join(root, '.ai-review/2026-11/leaf-sym');
        await mkdir(leafSymDir, { recursive: true });
        let fileSymlinkCreated = false;
        try {
            await symlink(outsideLeaf, path.join(leafSymDir, 'review.md'), 'file');
            fileSymlinkCreated = true;
        } catch (err) {
            if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
        }
        if (fileSymlinkCreated) {
            await assert.rejects(
                publishStageArtifacts(
                    root,
                    '.ai-review/audits/20261130-r03-leafsym/audit.md',
                    '# audit\n',
                    [
                        {
                            id: '2026-11/leaf-sym',
                            title: '叶子符号链接覆盖',
                            patch: '',
                            review: buildMinimalReview('2026-11/leaf-sym', '被篡改', {
                                recordRevision: 2,
                            }),
                            expectedReview: sentinel,
                        },
                    ],
                    async () => {},
                ),
                /禁止路径重定向/,
            );
            assert.equal(
                await readFile(outsideLeaf, 'utf8'),
                sentinel,
                '叶子符号链接被拒绝后仓外目标必须完好无损',
            );
        }

        // 3) createArtifactDirectory 拒绝通过符号链接祖先创建目录
        const auditsLinkRoot = await createGitFixture();
        t.after(() =>
            rm(auditsLinkRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }),
        );
        await mkdir(path.join(auditsLinkRoot, '.ai-review'), { recursive: true });
        await symlink(
            outside,
            path.join(auditsLinkRoot, '.ai-review/audits'),
            process.platform === 'win32' ? 'junction' : 'dir',
        );
        await assert.rejects(
            createArtifactDirectory(auditsLinkRoot, '.ai-review/audits/20261130-x/stage-1'),
            /禁止路径重定向/,
        );
    });

    test('R03 回归 (I12 / SPEC §8.2): seal 抛错触发受控回滚，回滚前被外部篡改时抛 AuditStopUnknown 保留现场不盲覆', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

        const existingId = '2026-11/existing-issue';
        const existingDir = path.join(root, '.ai-review', existingId);
        await mkdir(existingDir, { recursive: true });
        const originalReview = buildMinimalReview(existingId, '既有问题原文', {
            patch: '001.patch',
            recordRevision: 1,
        });
        const updatedReview = buildMinimalReview(existingId, '既有问题更新版', {
            patch: '002.patch',
            recordRevision: 2,
        });
        await writeFile(path.join(existingDir, 'review.md'), originalReview, 'utf8');
        await writeFile(
            path.join(existingDir, '001.patch'),
            'diff --git a/src/math.js b/src/math.js\n',
            'utf8',
        );

        const newId = '2026-11/brand-new-issue';
        const reportPath = '.ai-review/audits/20261130-r03-rb/audit.md';

        // 1) 干净回滚：seal() 抛错后新建补丁/新建问题目录/报告被删除，既有 review.md 精确还原且历史 001.patch 保留
        await assert.rejects(
            publishStageArtifacts(
                root,
                reportPath,
                '# rollback test\n',
                [
                    {
                        id: existingId,
                        title: '既有问题更新版',
                        patch: '',
                        patches: { '002.patch': 'diff --git a/src/math.js b/src/math.js\n+v2\n' },
                        review: updatedReview,
                        expectedReview: originalReview,
                    },
                    {
                        id: newId,
                        title: '全新问题',
                        patch: 'diff --git a/src/math.js b/src/math.js\n+new\n',
                        review: buildMinimalReview(newId, '全新问题'),
                    },
                ],
                async () => {
                    throw new Error('模拟封存失败');
                },
            ),
            /模拟封存失败/,
        );
        assert.equal(
            await readFile(path.join(existingDir, 'review.md'), 'utf8'),
            originalReview,
            '既有 review.md 必须精确还原',
        );
        assert.equal(
            await readFile(path.join(existingDir, '001.patch'), 'utf8'),
            'diff --git a/src/math.js b/src/math.js\n',
        );
        await assert.rejects(stat(path.join(existingDir, '002.patch')), '新建补丁必须被安全删除');
        await assert.rejects(stat(path.join(root, '.ai-review', newId)), '新建问题目录必须被清理');
        await assert.rejects(stat(path.join(root, reportPath)), '新建审查报告必须被安全删除');

        // 2) 回滚前外部篡改：抛出 AuditStopUnknown 且保留现场不盲覆既有 review.md 与被篡改新文件
        const tamperedReview = '# TAMPERED REVIEW\n';
        const tamperedNewPatch = '# TAMPERED NEW PATCH\n';
        await assert.rejects(
            publishStageArtifacts(
                root,
                reportPath,
                '# rollback tamper test\n',
                [
                    {
                        id: existingId,
                        title: '既有问题更新版',
                        patch: '',
                        patches: { '002.patch': 'diff --git a/src/math.js b/src/math.js\n+v2\n' },
                        review: updatedReview,
                        expectedReview: originalReview,
                    },
                    {
                        id: newId,
                        title: '全新问题',
                        patch: 'diff --git a/src/math.js b/src/math.js\n+new\n',
                        review: buildMinimalReview(newId, '全新问题'),
                    },
                ],
                async () => {
                    await writeFile(path.join(existingDir, 'review.md'), tamperedReview, 'utf8');
                    await writeFile(
                        path.join(root, '.ai-review', newId, '001.patch'),
                        tamperedNewPatch,
                        'utf8',
                    );
                    throw new Error('模拟封存失败');
                },
            ),
            (err) => err instanceof AuditStopUnknown,
        );
        assert.equal(
            await readFile(path.join(existingDir, 'review.md'), 'utf8'),
            tamperedReview,
            '外部篡改的 review.md 绝不能被盲覆',
        );
        assert.equal(
            await readFile(path.join(root, '.ai-review', newId, '001.patch'), 'utf8'),
            tamperedNewPatch,
            '外部篡改的新建补丁必须保留现场不得盲删',
        );
    });

    test('R03 回归 (I12): 正常发布新建问题、更新既有问题、携带嵌套 evidence/ 二进制附件与 CRLF 补丁保真并通过 assertStageArtifacts', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

        const existingId = '2026-11/keep-ok';
        const newId = '2026-11/fresh-ok';
        const reportPath = '.ai-review/audits/20261130-r03-ok/audit.md';

        // 预置既有问题 + CRLF 历史补丁 + 嵌套 evidence/（含二进制）
        const existingDir = path.join(root, '.ai-review', existingId);
        await mkdir(path.join(existingDir, 'evidence/sub'), { recursive: true });
        await mkdir(path.join(root, '.ai-review/audits/20261130-r03-ok/evidence'), {
            recursive: true,
        });
        const origReview = buildMinimalReview(existingId, '既有正常问题', {
            patch: '001.patch',
            recordRevision: 1,
        });
        const nextReview = buildMinimalReview(existingId, '既有正常问题-已更新', {
            patch: '002.patch',
            recordRevision: 2,
        });
        const crlfPatch1 =
            'diff --git a/src/math.js b/src/math.js\r\n--- a/src/math.js\r\n+++ b/src/math.js\r\n';
        const crlfPatch2 = 'diff --git a/src/math.js b/src/math.js\r\n+line2\r\n';
        const binEvidence = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0d, 0x0a]);
        await writeFile(path.join(existingDir, 'review.md'), origReview, 'utf8');
        await writeFile(path.join(existingDir, '001.patch'), crlfPatch1, 'utf8');
        await writeFile(path.join(existingDir, 'evidence/sub/trace.txt'), 'trace-ok\n', 'utf8');
        await writeFile(
            path.join(root, '.ai-review/audits/20261130-r03-ok/evidence/shot.bin'),
            binEvidence,
        );

        const stageDir = await createArtifactDirectory(
            root,
            '.ai-review/audits/20261130-r03-ok/stage-1',
        );
        assert.equal((await stat(stageDir)).isDirectory(), true);

        let capturedManifest = null;
        await publishStageArtifacts(
            root,
            reportPath,
            '# ok audit\n',
            [
                {
                    id: existingId,
                    title: '既有正常问题-已更新',
                    patch: '',
                    patches: { '002.patch': crlfPatch2 },
                    review: nextReview,
                    expectedReview: origReview,
                },
                {
                    id: newId,
                    title: '全新正常问题',
                    patch: crlfPatch1,
                    review: buildMinimalReview(newId, '全新正常问题'),
                },
            ],
            async (manifest) => {
                capturedManifest = manifest;
            },
        );

        assert.ok(capturedManifest);
        assert.ok(capturedManifest[reportPath]);
        assert.ok(capturedManifest[`.ai-review/${existingId}/review.md`]);
        assert.ok(capturedManifest[`.ai-review/${existingId}/001.patch`]);
        assert.ok(capturedManifest[`.ai-review/${existingId}/002.patch`]);
        assert.ok(capturedManifest[`.ai-review/${existingId}/evidence/sub/trace.txt`]);
        assert.ok(capturedManifest['.ai-review/audits/20261130-r03-ok/evidence/shot.bin']);
        assert.ok(capturedManifest[`.ai-review/${newId}/review.md`]);
        assert.ok(capturedManifest[`.ai-review/${newId}/001.patch`]);

        // 确认 CRLF 补丁原字节未被规范化
        assert.equal(
            (await readFile(path.join(existingDir, '002.patch'))).equals(
                Buffer.from(crlfPatch2, 'utf8'),
            ),
            true,
        );

        // 完整受控句柄 assertStageArtifacts 校验通过（含 stage-1 与 evidence 子目录共存）
        await assertStageArtifacts(root, capturedManifest, [existingId, newId]);

        // 篡改其中任一文件后 assertStageArtifacts 拒绝
        await writeFile(path.join(existingDir, '002.patch'), 'tampered', 'utf8');
        await assert.rejects(
            assertStageArtifacts(root, capturedManifest, [existingId, newId]),
            /已发布的审查产物发生变化/,
        );
    });

    test('P0-1 回归: 独立 Node 进程无额外保活句柄时，runProcess 与 runProcessBuffer 轮询等待期间不会提前退出', async () => {
        const shellUrl = new URL(
            '../packages/dsh-plugin/dist/host/runtime/shell.js',
            import.meta.url,
        ).href;
        // 子进程先关闭 stdout/stderr 再延迟 150ms 退出，确保仅靠轮询定时器保活事件循环
        const standalone = [
            `import { runProcess, runProcessBuffer } from ${JSON.stringify(shellUrl)};`,
            `const textRes = await runProcess(process.execPath, ['-e', 'process.stdout.end("TEXT_OK"); process.stderr.end(); setTimeout(() => process.exit(0), 150);'], { cwd: process.cwd(), killTreeOnExit: true });`,
            `const bufRes = await runProcessBuffer(process.execPath, ['-e', 'process.stdout.end(Buffer.from([0x00, 0x42, 0xff])); process.stderr.end(); setTimeout(() => process.exit(0), 150);'], { cwd: process.cwd(), killTreeOnExit: true });`,
            `process.stdout.write(JSON.stringify({`,
            `  textCode: textRes.code, textOut: textRes.stdout, textStopped: textRes.processTreeStopped,`,
            `  bufCode: bufRes.code, bufHex: bufRes.stdout.toString('hex'), bufStopped: bufRes.processTreeStopped,`,
            `}));`,
        ].join('\n');
        const result = await runProcess(
            process.execPath,
            ['--input-type=module', '-e', standalone],
            {
                cwd: process.cwd(),
                timeoutMs: 15_000,
                killTreeOnExit: true,
            },
        );
        assert.equal(result.code, 0, JSON.stringify(result));
        assert.equal(result.timedOut, false);
        const parsed = JSON.parse(result.stdout);
        assert.deepEqual(parsed, {
            textCode: 0,
            textOut: 'TEXT_OK',
            textStopped: true,
            bufCode: 0,
            bufHex: '0042ff',
            bufStopped: true,
        });
    });

    test('P1-2 回归: publishStage / rollbackStage worker 超时或异常中断时 fail-closed 转为 AuditFilesRollbackError / AuditStopUnknown', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

        await assert.rejects(
            auditFiles(root, {
                op: 'publishStage',
                paths: [],
                timeoutMs: 1,
                stagePublish: {
                    files: [
                        {
                            path: '.ai-review/audits/20261130-timeout/audit.md',
                            content: '# timeout\n',
                        },
                    ],
                    evidenceDirs: [],
                    existingPatches: [],
                },
            }),
            (err) => err instanceof AuditFilesRollbackError,
        );

        await assert.rejects(
            auditFiles(root, {
                op: 'rollbackStage',
                paths: [],
                timeoutMs: 1,
                stageRollback: { writtenFiles: [], createdDirs: [] },
            }),
            (err) => err instanceof AuditFilesRollbackError,
        );

        await assert.rejects(
            publishStageArtifacts(
                root,
                '.ai-review/audits/20261130-timeout-stage/audit.md',
                '# timeout\n',
                [],
                async () => {},
                { workerTimeoutMs: 1 },
            ),
            (err) => err instanceof AuditStopUnknown,
        );
    });

    test('封存前预检回归 (I12/I18): publishStageArtifacts 发现清单外文件时原子回滚且不调用 seal，并精确指出文件名', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

        const auditDir = path.join(root, '.ai-review/audits/20261203-stray');
        await mkdir(path.join(auditDir, 'evidence'), { recursive: true });
        await writeFile(path.join(auditDir, 'scan-1.md'), '# stray scan note\n', 'utf8');
        await writeFile(path.join(auditDir, 'evidence/probe.txt'), 'ok\n', 'utf8');

        const newId = '2026-12/stray-rollback';
        let sealed = false;
        await assert.rejects(
            publishStageArtifacts(
                root,
                '.ai-review/audits/20261203-stray/audit.md',
                '# audit\n',
                [
                    {
                        id: newId,
                        title: '应被原子回滚的问题',
                        patch: '',
                        review: buildMinimalReview(newId, '应被原子回滚的问题'),
                    },
                ],
                async () => {
                    sealed = true;
                },
            ),
            /本轮产物目录包含清单外文件：\.ai-review\/audits\/20261203-stray（scan-1\.md）/,
        );
        assert.equal(sealed, false);
        // 新建的 audit.md 与问题目录 review.md 均已原子回滚，原有 scan-1.md 与 evidence 不被误删
        await assert.rejects(stat(path.join(auditDir, 'audit.md')), { code: 'ENOENT' });
        await assert.rejects(stat(path.join(root, '.ai-review', newId, 'review.md')), {
            code: 'ENOENT',
        });
        assert.equal(
            (await readFile(path.join(auditDir, 'scan-1.md'), 'utf8')).trim(),
            '# stray scan note',
        );
        assert.equal(
            (await readFile(path.join(auditDir, 'evidence/probe.txt'), 'utf8')).trim(),
            'ok',
        );
    });

    test('cleanAuditRootFiles 回归 (I12/I18): 仅清理本轮审计根目录普通文件，保留 evidence/stage 子目录并拒绝符号链接与越界路径', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));

        // 目录尚不存在时返回空数组
        assert.deepEqual(await cleanAuditRootFiles(root, '20261203-missing'), []);

        const auditId = '20261203-clean-root';
        const auditDir = path.join(root, '.ai-review/audits', auditId);
        await mkdir(path.join(auditDir, 'evidence/nested'), { recursive: true });
        await mkdir(path.join(auditDir, 'stage-patch-1'), { recursive: true });
        await writeFile(path.join(auditDir, 'scan-1.md'), 'stray\n', 'utf8');
        await writeFile(path.join(auditDir, 'notes.txt'), 'stray2\n', 'utf8');
        await writeFile(path.join(auditDir, 'evidence/nested/repro.log'), 'keep\n', 'utf8');
        await writeFile(path.join(auditDir, 'stage-patch-1/001.patch'), 'keep-stage\n', 'utf8');

        const removed = await cleanAuditRootFiles(root, auditId);
        assert.deepEqual(removed, ['notes.txt', 'scan-1.md']);
        await assert.rejects(stat(path.join(auditDir, 'scan-1.md')), { code: 'ENOENT' });
        await assert.rejects(stat(path.join(auditDir, 'notes.txt')), { code: 'ENOENT' });
        assert.equal(
            (await readFile(path.join(auditDir, 'evidence/nested/repro.log'), 'utf8')).trim(),
            'keep',
        );
        assert.equal(
            (await readFile(path.join(auditDir, 'stage-patch-1/001.patch'), 'utf8')).trim(),
            'keep-stage',
        );

        // 越界 / 非 audits 目录路径必须被拒绝
        await assert.rejects(
            auditFiles(root, { op: 'cleanAuditRoot', paths: ['.ai-review/2026-12'] }),
            /评审产物禁止路径重定向/,
        );

        // 目录内存在符号链接时 fail-closed 拒绝（Windows 无权限创建符号链接时跳过）
        const outsideFile = path.join(root, 'README.md');
        await writeFile(outsideFile, 'outside\n', 'utf8');
        let linkCreated = false;
        try {
            await symlink(outsideFile, path.join(auditDir, 'evil.md'));
            linkCreated = true;
        } catch {
            linkCreated = false;
        }
        if (linkCreated) {
            await assert.rejects(cleanAuditRootFiles(root, auditId), /评审产物禁止路径重定向/);
            assert.equal((await readFile(outsideFile, 'utf8')).trim(), 'outside');
        }
    });

    test('端到端回归 (I18): scan 子阶段误写 scan-1.md 到本轮审计根目录时，交接自动清理且保留 evidence，发布与封存核验正常通过', async (t) => {
        const root = await createGitFixture();
        t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
        await mkdir(path.join(root, '.ai-review'), { recursive: true });
        await writeFile(
            path.join(root, '.ai-review/reviewers.yml'),
            'default_owner: tester\nrules: []\n',
            'utf8',
        );
        runCommand('git', ['add', '.ai-review'], root);
        runCommand('git', ['commit', '-qm', 'init reviewers'], root);

        const vcs = new GitAdapter(root);
        const store = new ReviewStore(root);
        const baseRevision = await vcs.getCurrentBase();
        const auditId = '20261203-e2e-scan-stray';
        const stageLogs = [];
        let sealedManifest = null;
        let sealedIssueIds = null;

        const session = new AuditStageSession({
            auditId,
            root,
            scope: '.',
            baseRevision,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            vcs,
            store,
            source: await GitHeadCandidateSource.create(root),
            stageExecutors: ['codex', 'dsh-subagent'],
            onLog: (line) => stageLogs.push(line),
            onSeal: async (manifest, issueIds) => {
                sealedManifest = manifest;
                sealedIssueIds = issueIds;
            },
            executor: async (req) => {
                if (req.stage === 'scan') {
                    const auditDir = path.join(root, '.ai-review/audits', auditId);
                    await mkdir(path.join(auditDir, 'evidence'), { recursive: true });
                    await writeFile(path.join(auditDir, 'scan-1.md'), '# stray report\n', 'utf8');
                    await writeFile(
                        path.join(auditDir, 'evidence/probe.mjs'),
                        'console.log("ok");\n',
                        'utf8',
                    );
                    return {
                        ok: true,
                        executorUsed: 'codex',
                        output: {
                            leads: [
                                {
                                    leadId: 'lead-stray-demo',
                                    entry: 'bugfix · src/math.js',
                                    path: 'src/math.js',
                                    line: 1,
                                    precondition: '示例前提',
                                    expected: '示例预期',
                                    impact: '示例后果',
                                    priorityHint: 'P2',
                                },
                            ],
                            coverage: ['已读 src/math.js'],
                            limits: [],
                        },
                    };
                }
                if (req.stage === 'verify') {
                    const srcLine = (await readFile(path.join(root, 'src/math.js'), 'utf8'))
                        .split(/\r?\n/)[0]
                        .trim();
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            results: [
                                {
                                    subjectId: 'lead-stray-demo',
                                    verdict: 'confirmed',
                                    reason: '复核成立',
                                    evidence: [
                                        {
                                            path: 'src/math.js',
                                            line: 1,
                                            excerpt: srcLine,
                                            reason: '基线证据',
                                        },
                                    ],
                                    artifacts: [
                                        {
                                            path: `.ai-review/audits/${auditId}/evidence/probe.mjs`,
                                            summary: '隔离复现脚本',
                                        },
                                    ],
                                },
                            ],
                        },
                    };
                }
                throw new Error(`unexpected stage: ${req.stage}`);
            },
        });

        const controller = new AbortController();
        await session.runScan({ taskScope: ['.'] }, controller.signal);

        // 交接清理后 scan-1.md 已被删除，evidence/probe.mjs 完整保留
        await assert.rejects(stat(path.join(root, '.ai-review/audits', auditId, 'scan-1.md')), {
            code: 'ENOENT',
        });
        assert.equal(
            (
                await readFile(
                    path.join(root, '.ai-review/audits', auditId, 'evidence/probe.mjs'),
                    'utf8',
                )
            ).trim(),
            'console.log("ok");',
        );
        assert.ok(
            stageLogs.some((line) => line.includes('scan-1.md')),
            `应记录根目录残留清理日志，实际日志：${stageLogs.join('\n')}`,
        );

        await session.runVerify(
            {
                items: [
                    {
                        subjectId: 'lead-stray-demo',
                        question: '核实 src/math.js:1 是否存在示例问题',
                        navigation: [{ path: 'src/math.js', line: 1 }],
                        requirementIndexes: [],
                    },
                ],
            },
            controller.signal,
        );

        const published = await session.publish(
            {
                findings: [
                    {
                        subjectId: 'lead-stray-demo',
                        findingId: 'stray-demo-issue',
                        auditType: 'bugfix',
                        kind: 'confirm',
                        priority: 'P2',
                        title: '示例问题',
                        summary: '示例摘要',
                        repairPlan: '示例修复方案',
                    },
                ],
                coverage: ['已覆盖 src/math.js'],
                requirements: [],
                history: [],
                reviewedFindings: [],
            },
            controller.signal,
        );

        assert.equal(published.ok, true);
        assert.ok(sealedManifest);
        assert.ok(sealedManifest[`.ai-review/audits/${auditId}/audit.md`]);
        assert.ok(sealedManifest[`.ai-review/audits/${auditId}/evidence/probe.mjs`]);
        assert.equal(sealedManifest[`.ai-review/audits/${auditId}/scan-1.md`], undefined);
        await assertStageArtifacts(root, sealedManifest, sealedIssueIds);
    });
});
