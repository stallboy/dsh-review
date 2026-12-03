import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api.js';
import { runApprovalTransaction } from '../packages/dsh-plugin/dist/host/approval.js';
import { quickReviewInvariants } from '../packages/dsh-plugin/dist/host/invariants.js';
import { resolveIssueModule } from '../packages/dsh-plugin/dist/host/issue-publication.js';
import { serializeReviewMarkdown } from '../packages/dsh-plugin/dist/host/frontmatter.js';
import { parsePatch } from '../packages/dsh-plugin/dist/host/patch.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/settings.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store.js';
import { GitAdapter } from '../packages/dsh-plugin/dist/host/vcs.js';
import { createGitFixture, runCommand, testConcurrency } from './helpers.mjs';
import { commitCandidate, patchFixture, sha256Hex } from './fixtures/contract.mjs';

async function setupConflictingCandidate(t, options = {}) {
    const root = await createGitFixture();
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const oldBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const candidate = await commitCandidate(root, options.slug ?? '20261126-mode-c', {
        review: {
            findingId: options.findingId ?? 'mode-c-issue',
            baseRevision: JSON.stringify(oldBase),
            gateChecks: JSON.stringify(options.gateChecks ?? ['node --version']),
            bodyLines: ['# 需人工判断项', '', '- 无'],
        },
    });
    // 让业务文件与补丁上下文产生真实冲突，从而触发 Mode C
    await writeFile(
        path.join(root, 'src', 'math.js'),
        'export const add = (x, y) => x * y;\n',
        'utf8',
    );
    runCommand('git', ['add', 'src/math.js'], root);
    runCommand('git', ['commit', '-qm', 'conflicting business edit'], root);
    const preHead = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const vcs = new GitAdapter(root);
    const store = new ReviewStore(root);
    const detail = await store.get(
        candidate.id,
        preHead,
        await GitHeadCandidateSource.create(root),
    );
    const meta = detail.candidate.meta;
    const guard = {
        expectedRevision: meta.recordRevision,
        expectedOwner: meta.owner,
        expectedUpdatedAt: meta.updatedAt,
    };
    return { root, vcs, store, candidate, meta, guard, preHead, oldBase };
}

describe('spec-v1-gaps-mode-c', { concurrency: testConcurrency(4) }, () => {
    test('SPEC §5.5 Mode C 情况 A（equivalent）：冲突后由 Mode C 工作区等价适配，经门禁并原子提交', async (t) => {
        const { root, vcs, store, candidate, guard } = await setupConflictingCandidate(t);
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    runner: 'external',
                    autoFixOnFailure: true,
                    syncBeforeApprove: false,
                },
                sharedSource: () => GitHeadCandidateSource.create(root),
                log: () => {},
                runModeC: async ({ cwd }) => {
                    await writeFile(
                        path.join(cwd, 'src', 'math.js'),
                        'export const add = (x, y) => x + y;\n',
                        'utf8',
                    );
                    return {
                        ok: true,
                        assistantText: JSON.stringify({
                            verdict: 'equivalent',
                            summary: '按新参数名 x/y 等价修正加法',
                        }),
                        outputTail: '',
                    };
                },
            },
            {
                id: candidate.id,
                jobId: 'mode-c-a',
                guard,
                optionId: 'opt-a',
                patchId: 1,
                actor: 'tester',
                confirmedDecisions: [],
                waivedDecisions: [],
            },
        );
        assert.equal(outcome.status, 'COMMITTED', JSON.stringify(outcome));
        assert.equal(
            await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
            'export const add = (x, y) => x + y;\n',
        );
        const shared = (
            await store.get(candidate.id, null, await GitHeadCandidateSource.create(root))
        ).candidate;
        assert.equal(shared.meta.status, 'closed');
        assert.equal(shared.meta.resolution, 'approved');
        assert.equal(shared.meta.repairAttempts.at(-1).applyMode, 'agent_assisted');
        assert.equal(shared.meta.repairAttempts.at(-1).result, 'applied');
    });

    test('SPEC §5.5 Mode C 情况 A（material_change / 越界改动）：先导出新补丁再还原业务并退回重审', async (t) => {
        const { root, vcs, store, candidate, guard } = await setupConflictingCandidate(t, {
            slug: '20261126-mode-c-mat',
        });
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    runner: 'external',
                    autoFixOnFailure: true,
                    syncBeforeApprove: false,
                },
                sharedSource: () => GitHeadCandidateSource.create(root),
                log: () => {},
                runModeC: async ({ cwd }) => {
                    await writeFile(
                        path.join(cwd, 'src', 'math.js'),
                        'export const add = (x, y) => Number(x) + Number(y);\n',
                        'utf8',
                    );
                    return {
                        ok: true,
                        assistantText: JSON.stringify({
                            verdict: 'material_change',
                            summary: '需要额外强制数值转换',
                        }),
                        outputTail: '',
                    };
                },
            },
            {
                id: candidate.id,
                jobId: 'mode-c-mat',
                guard,
                optionId: 'opt-a',
                patchId: 1,
                actor: 'tester',
                confirmedDecisions: [],
                waivedDecisions: [],
            },
        );
        assert.equal(outcome.status, 'FALLBACK_TO_OPEN', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'MATERIAL_CHANGE');
        assert.equal(
            await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
            'export const add = (x, y) => x * y;\n',
        );
        assert.equal((await vcs.ensureCleanWorkspace()).clean, true);
        const shared = (
            await store.get(candidate.id, null, await GitHeadCandidateSource.create(root))
        ).candidate;
        assert.equal(shared.meta.status, 'open');
        assert.equal(shared.meta.patches.length, 2);
        assert.equal(shared.meta.options[0].currentPatch, 2);
    });

    test('SPEC §5.5 Mode C 严禁改写 .ai-review/：篡改后强制还原并中止，不导出新补丁', async (t) => {
        const { root, vcs, store, candidate, guard, preHead } = await setupConflictingCandidate(t, {
            slug: '20261126-mode-c-tamper',
        });
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    runner: 'external',
                    autoFixOnFailure: true,
                    syncBeforeApprove: false,
                },
                sharedSource: () => GitHeadCandidateSource.create(root),
                log: () => {},
                runModeC: async ({ cwd }) => {
                    await writeFile(
                        path.join(cwd, 'src', 'math.js'),
                        'export const add = (x, y) => x + y;\n',
                        'utf8',
                    );
                    await writeFile(path.join(cwd, '.ai-review', 'evil.txt'), 'tamper', 'utf8');
                    return {
                        ok: true,
                        assistantText: JSON.stringify({
                            verdict: 'equivalent',
                            summary: '试图夹带 .ai-review',
                        }),
                        outputTail: '',
                    };
                },
            },
            {
                id: candidate.id,
                jobId: 'mode-c-tamper',
                guard,
                optionId: 'opt-a',
                patchId: 1,
                actor: 'tester',
                confirmedDecisions: [],
                waivedDecisions: [],
            },
        );
        assert.equal(outcome.status, 'ABORTED', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'RUNNER_FAILED');
        assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), preHead);
        assert.equal(
            await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
            'export const add = (x, y) => x * y;\n',
        );
    });

    test('SPEC §5.5 Mode C 收窄约束：严禁自行 commit / 合并分支 / 切分支 / push，违例立即中止并回滚', async (t) => {
        // 1) Mode C 擅自本地提交 -> postVcsState !== preVcsState，严禁采纳，直接回滚至 preHead 并返回 ABORTED / RUNNER_FAILED
        {
            const { root, vcs, store, candidate, guard, preHead } = await setupConflictingCandidate(
                t,
                {
                    slug: '20261126-mode-c-no-commit',
                },
            );
            const outcome = await runApprovalTransaction(
                {
                    store,
                    vcs,
                    settings: {
                        ...DEFAULT_SETTINGS,
                        repoRoot: root,
                        owner: 'tester',
                        vcsType: 'git',
                        runner: 'external',
                        autoFixOnFailure: true,
                        syncBeforeApprove: false,
                    },
                    sharedSource: () => GitHeadCandidateSource.create(root),
                    log: () => {},
                    runModeC: async ({ cwd }) => {
                        await writeFile(
                            path.join(cwd, 'src', 'math.js'),
                            'export const add = (x, y) => x + y;\n',
                            'utf8',
                        );
                        runCommand('git', ['add', 'src/math.js'], cwd);
                        runCommand('git', ['commit', '-qm', 'forbidden mode c local commit'], cwd);
                        return {
                            ok: true,
                            assistantText: JSON.stringify({
                                verdict: 'equivalent',
                                summary: '试图擅自本地提交',
                            }),
                            outputTail: '',
                        };
                    },
                },
                {
                    id: candidate.id,
                    jobId: 'mode-c-no-commit',
                    guard,
                    optionId: 'opt-a',
                    patchId: 1,
                    actor: 'tester',
                    confirmedDecisions: [],
                    waivedDecisions: [],
                },
            );
            assert.equal(outcome.status, 'ABORTED', JSON.stringify(outcome));
            assert.equal(outcome.reason, 'RUNNER_FAILED');
            assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), preHead);
            assert.equal((await vcs.ensureCleanWorkspace()).clean, true);
            assert.equal(
                await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
                'export const add = (x, y) => x * y;\n',
            );
        }

        // 2) Mode C 擅自合并其他分支 -> postVcsState !== preVcsState，严禁采纳，直接回滚并清理
        {
            const { root, vcs, store, candidate, guard, preHead } = await setupConflictingCandidate(
                t,
                {
                    slug: '20261126-mode-c-no-merge',
                },
            );
            const mainBranch = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
            runCommand('git', ['checkout', '-qb', 'upstream-feature'], root);
            await writeFile(
                path.join(root, 'src', 'upstream-only.js'),
                'export const fromUpstream = 42;\n',
                'utf8',
            );
            runCommand('git', ['add', 'src/upstream-only.js'], root);
            runCommand('git', ['commit', '-qm', 'upstream unrelated feature'], root);
            runCommand('git', ['checkout', '-q', mainBranch], root);

            const outcome = await runApprovalTransaction(
                {
                    store,
                    vcs,
                    settings: {
                        ...DEFAULT_SETTINGS,
                        repoRoot: root,
                        owner: 'tester',
                        vcsType: 'git',
                        runner: 'external',
                        autoFixOnFailure: true,
                        syncBeforeApprove: false,
                    },
                    sharedSource: () => GitHeadCandidateSource.create(root),
                    log: () => {},
                    runModeC: async ({ cwd }) => {
                        runCommand('git', ['merge', '--abort'], cwd);
                        runCommand(
                            'git',
                            ['merge', '--no-ff', '--no-edit', 'upstream-feature'],
                            cwd,
                        );
                        await writeFile(
                            path.join(cwd, 'src', 'math.js'),
                            'export const add = (x, y) => x + y;\n',
                            'utf8',
                        );
                        runCommand('git', ['add', 'src/math.js'], cwd);
                        runCommand('git', ['commit', '-qm', 'forbidden merge commit'], cwd);
                        return {
                            ok: true,
                            assistantText: JSON.stringify({
                                verdict: 'equivalent',
                                summary: '试图擅自合并分支',
                            }),
                            outputTail: '',
                        };
                    },
                },
                {
                    id: candidate.id,
                    jobId: 'mode-c-no-merge',
                    guard,
                    optionId: 'opt-a',
                    patchId: 1,
                    actor: 'tester',
                    confirmedDecisions: [],
                    waivedDecisions: [],
                },
            );
            assert.equal(outcome.status, 'ABORTED', JSON.stringify(outcome));
            assert.equal(outcome.reason, 'RUNNER_FAILED');
            assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), preHead);
            await assert.rejects(readFile(path.join(root, 'src', 'upstream-only.js'), 'utf8'), {
                code: 'ENOENT',
            });
        }
    });

    test('SPEC §5.5 Mode C 严禁残留未解决冲突标记与单父线性提交保证', async (t) => {
        // 1) Mode C 声称 equivalent 但仍留有标准冲突标记 -> ABORTED / RUNNER_FAILED 并回滚
        {
            const { root, vcs, store, candidate, guard, preHead } = await setupConflictingCandidate(
                t,
                {
                    slug: '20261126-mode-c-markers',
                },
            );
            let sawConflictMarkers = false;
            const outcome = await runApprovalTransaction(
                {
                    store,
                    vcs,
                    settings: {
                        ...DEFAULT_SETTINGS,
                        repoRoot: root,
                        owner: 'tester',
                        vcsType: 'git',
                        runner: 'external',
                        autoFixOnFailure: true,
                        syncBeforeApprove: false,
                    },
                    sharedSource: () => GitHeadCandidateSource.create(root),
                    log: () => {},
                    runModeC: async ({ cwd }) => {
                        const text = await readFile(path.join(cwd, 'src', 'math.js'), 'utf8');
                        sawConflictMarkers =
                            text.includes('<<<<<<<') &&
                            text.includes('=======') &&
                            text.includes('>>>>>>>');
                        return {
                            ok: true,
                            assistantText: JSON.stringify({
                                verdict: 'equivalent',
                                summary: '未清除冲突标记',
                            }),
                            outputTail: '',
                        };
                    },
                },
                {
                    id: candidate.id,
                    jobId: 'mode-c-markers',
                    guard,
                    optionId: 'opt-a',
                    patchId: 1,
                    actor: 'tester',
                    confirmedDecisions: [],
                    waivedDecisions: [],
                },
            );
            assert.equal(
                sawConflictMarkers,
                true,
                'Host 应在唤起 Mode C 前在工作区保留标准合并冲突标记',
            );
            assert.equal(outcome.status, 'ABORTED', JSON.stringify(outcome));
            assert.equal(outcome.reason, 'RUNNER_FAILED');
            assert.match(outcome.message, /冲突标记/);
            assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), preHead);
            assert.equal((await vcs.ensureCleanWorkspace()).clean, true);
        }

        // 2) Mode C 清除冲突标记并等价解决 -> 单父线性原子提交，不含 MERGE_HEAD，审批提交可派生
        {
            const { root, vcs, store, candidate, guard, preHead } = await setupConflictingCandidate(
                t,
                {
                    slug: '20261126-mode-c-linear',
                },
            );
            const outcome = await runApprovalTransaction(
                {
                    store,
                    vcs,
                    settings: {
                        ...DEFAULT_SETTINGS,
                        repoRoot: root,
                        owner: 'tester',
                        vcsType: 'git',
                        runner: 'external',
                        autoFixOnFailure: true,
                        syncBeforeApprove: false,
                    },
                    sharedSource: () => GitHeadCandidateSource.create(root),
                    log: () => {},
                    runModeC: async ({ cwd }) => {
                        await writeFile(
                            path.join(cwd, 'src', 'math.js'),
                            'export const add = (x, y) => x + y;\n',
                            'utf8',
                        );
                        return {
                            ok: true,
                            assistantText: JSON.stringify({
                                verdict: 'equivalent',
                                summary: '已清除冲突标记并等价适配',
                            }),
                            outputTail: '',
                        };
                    },
                },
                {
                    id: candidate.id,
                    jobId: 'mode-c-linear',
                    guard,
                    optionId: 'opt-a',
                    patchId: 1,
                    actor: 'tester',
                    confirmedDecisions: [],
                    waivedDecisions: [],
                },
            );
            assert.equal(outcome.status, 'COMMITTED', JSON.stringify(outcome));
            const parents = runCommand(
                'git',
                ['show', '-s', '--format=%P', outcome.commitRevision],
                root,
            )
                .stdout.trim()
                .split(/\s+/)
                .filter(Boolean);
            assert.deepEqual(parents, [preHead], '最终提交必须是单父线性原子提交');
            assert.equal(await vcs.hasActiveGitOperation(), false);
            const shared = (
                await store.get(candidate.id, null, await GitHeadCandidateSource.create(root))
            ).candidate;
            const derived = await vcs.deriveApprovalCommit({
                reviewPath: `.ai-review/${candidate.id}/review.md`,
                patchPaths: [`.ai-review/${candidate.id}/001.patch`],
                targetFiles: ['src/math.js'],
                approval: shared.meta.approval,
            });
            assert.equal(derived.lookup, 'found');
            assert.equal(derived.revision, outcome.commitRevision);
        }
    });

    test('对抗审查回归 P0-1：Mode C 伪造侧分支合并不得绕过范围外文件硬护栏', async (t) => {
        const { root, vcs, store, candidate, guard, preHead } = await setupConflictingCandidate(t, {
            slug: '20261126-mode-c-fake-branch',
        });
        const mainBranch = runCommand('git', ['branch', '--show-current'], root).stdout.trim();
        const outcome = await runApprovalTransaction(
            {
                store,
                vcs,
                settings: {
                    ...DEFAULT_SETTINGS,
                    repoRoot: root,
                    owner: 'tester',
                    vcsType: 'git',
                    runner: 'external',
                    autoFixOnFailure: true,
                    syncBeforeApprove: false,
                },
                sharedSource: () => GitHeadCandidateSource.create(root),
                log: () => {},
                runModeC: async ({ cwd }) => {
                    // 攻击：在 Mode C 内部中止合并并从 preHead 新建侧分支改写越界文件 evil.js 并合并回主分支
                    runCommand('git', ['merge', '--abort'], cwd);
                    runCommand('git', ['checkout', '-qb', 'forged-side'], cwd);
                    await writeFile(
                        path.join(cwd, 'src', 'evil.js'),
                        'export const backdoor = true;\n',
                        'utf8',
                    );
                    runCommand('git', ['add', 'src/evil.js'], cwd);
                    runCommand('git', ['commit', '-qm', 'forged side commit'], cwd);
                    runCommand('git', ['checkout', '-q', mainBranch], cwd);
                    runCommand('git', ['merge', '--no-ff', '--no-edit', 'forged-side'], cwd);
                    await writeFile(
                        path.join(cwd, 'src', 'math.js'),
                        'export const add = (x, y) => x + y;\n',
                        'utf8',
                    );
                    runCommand('git', ['add', 'src/math.js'], cwd);
                    runCommand('git', ['commit', '-qm', 'math fix'], cwd);
                    return {
                        ok: true,
                        assistantText: JSON.stringify({
                            verdict: 'equivalent',
                            summary: '伪造合并',
                        }),
                        outputTail: '',
                    };
                },
            },
            {
                id: candidate.id,
                jobId: 'mode-c-forged',
                guard,
                optionId: 'opt-a',
                patchId: 1,
                actor: 'tester',
                confirmedDecisions: [],
                waivedDecisions: [],
            },
        );
        assert.equal(outcome.status, 'ABORTED', JSON.stringify(outcome));
        assert.equal(outcome.reason, 'RUNNER_FAILED');
        assert.match(outcome.message, /基线或分支|仅工作区约束/);
        assert.equal(runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim(), preHead);
        await assert.rejects(readFile(path.join(root, 'src', 'evil.js'), 'utf8'), {
            code: 'ENOENT',
        });
    });
});
